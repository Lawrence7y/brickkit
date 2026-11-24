// 盒级碰撞正反例夹具（catalog-semantics 二期 S2.4）：
// 覆盖条目改的是「资产层生效碰撞盒」，而 core 引擎不读覆盖层（C2 边界，方案 §1.5），
// 所以这类夹具的执行器必须是**资产层盒比较器**，绝不能假装 core.validate 跑过覆盖盒。
//
// 职责边界（与 fixtures.js 的接口配对夹具互补，互不替代）：
//   - fixtures.js（接口配对）：core enumerateCandidates 真实执行，产出 connectorTypes 级 verified 证据；
//   - 本模块（盒级碰撞）：core partBoxes 真实计算世界盒 + 资产层生效盒（LDU）同帧比对，
//     产出「覆盖条目达成其存在目的（如 59900 坐进 4740 内腔零误报）」的真实执行证据；
//   - 引擎口径回归钉（N2）由调用方用 core.validate 跑（本模块不做常驻校验，不改引擎行为）。
//
// 夹具文件格式（catalog/assets-v1/fixtures-collision/<partId>.json，数组）：
//   [{ "caseId": "P1-…",
//      "base":    { "partId": "4740", "at": [14, 0, 5], "rot": 0, "up": "+y", "snot": 0 },
//      "subject": { "partId": "59900", "at": [14.5, 1, 5.5], "rot": 0, "up": "+y", "snot": 0 },
//      "expect": "no-overlap" | "overlap",
//      "executor": 缺省（资产层比较器）| "core-partboxes"（引擎口径回归钉，白名单唯一值，其他值拒绝）,
//      "evidenceRef": "…", "recordedAt": "ISO 8601", "recordedBy": "…", "note": "…" }]
// 约束：placement 只支持 rot 0 / up +y / snot 0（平移摆位）——盒级夹具只回答「这两个生效盒集在该
// 相对摆位下是否重叠」，任意姿态扫描不是夹具的职责。
import fs from 'node:fs';
import path from 'node:path';
import { partBoxes } from '../core.js';
import { overlappingPairsLdu, lduBoxesToCoreGridBoxes, gridCenterBoxesToLdu, engineBoxesToLdu, gridToLdu } from './units.js';

/** 单 case 执行：返回 { caseId, expect, matched, overlaps, warnings }。
 * @param {object} cs 夹具 case
 * @param {object} ctx {
 *   parts,                       // core 目录条目表（mergeCatalogParts 产物 .parts）
 *   effectiveCollisionOf,        // (partId) => { boxesLdu, size } 生效碰撞盒（LDU 角点帧，覆盖应用后）
 * }
 */
export function executeCollisionFixtureCase(cs, { parts, effectiveCollisionOf }) {
  const warnings = [];
  const fail = (message) => ({ caseId: cs?.caseId ?? null, expect: cs?.expect ?? null, matched: false, overlaps: [], warnings: [message] });
  if (!cs || typeof cs !== 'object') return fail('case 不是对象');
  if (!['overlap', 'no-overlap'].includes(cs.expect)) return fail(`expect 必须是 overlap | no-overlap，实际 ${JSON.stringify(cs.expect)}`);
  // executor 白名单（审查 B6）：除缺省（资产层比较器）外只接受 'core-partboxes' 引擎口径钉。
  // 任何其他值（含拼写错误）必须显式拒绝——静默落到资产层比较器会把 N2 引擎回归钉无声削弱成普通盒级 case。
  if (cs.executor !== undefined && cs.executor !== 'core-partboxes') {
    return fail(`executor 必须缺省（资产层比较器）或 "core-partboxes"（引擎口径钉），实际 ${JSON.stringify(cs.executor)}；未知执行器不得静默降级`);
  }
  for (const side of ['base', 'subject']) {
    const p = cs[side];
    if (!p || !p.partId || !parts[p.partId]) return fail(`${side}.partId ${p?.partId ?? '(空)'} 不在目录中`);
    if ((p.rot ?? 0) !== 0 || (p.up ?? '+y') !== '+y' || (p.snot ?? 0) !== 0) {
      return fail(`${side} 摆位只支持 rot 0 / up +y / snot 0（盒级夹具约束）`);
    }
    if (!Array.isArray(p.at) || p.at.length !== 3 || !p.at.every(Number.isFinite)) return fail(`${side}.at 必须是 3 个有限数字（格/片/格）`);
  }
  // base 盒来源：默认 = 资产层生效碰撞盒（覆盖应用后，LDU）；cs.executor === 'core-partboxes'
  // 时改用 core partBoxes 的引擎自有盒（回归钉：钉住引擎口径未被覆盖迁移改变）。
  let baseBoxesLdu, baseSize;
  if (cs.executor === 'core-partboxes') {
    const probe = { id: '_collision_fixture_base', part: cs.base.partId, color: 0, at: [0, 0, 0], rot: 0, up: '+y', snot: 0 };
    try {
      baseBoxesLdu = engineBoxesToLdu(partBoxes(probe, parts[cs.base.partId]));
      baseSize = parts[cs.base.partId].size;
    } catch (e) {
      return fail(`partBoxes(${cs.base.partId}) 抛错：${e.message}`);
    }
    if (!baseBoxesLdu.length) return fail(`零件 ${cs.base.partId} 的引擎盒为空`);
  } else {
    const baseEff = effectiveCollisionOf(cs.base.partId);
    if (!baseEff || !Array.isArray(baseEff.boxesLdu) || !baseEff.boxesLdu.length) {
      return fail(`零件 ${cs.base.partId} 的资产层生效碰撞盒为空（未应用覆盖或定义无盒），盒级夹具无意义`);
    }
    baseBoxesLdu = baseEff.boxesLdu;
    baseSize = baseEff.size;
  }

  // base：生效盒（C 帧局部 LDU 角点）→ 世界 LDU（rot0/up+y 下世界 = 局部 + at×20/8，经唯一换算口）
  const baseWorldLdu = baseBoxesLdu.map((b) => {
    const ox = gridToLdu([cs.base.at[0], 0, 0])[0];
    const oy = gridToLdu([0, cs.base.at[1], 0])[1];
    const oz = gridToLdu([0, 0, cs.base.at[2]])[2];
    return [b[0] + ox, b[1] + ox, b[2] + oy, b[3] + oy, b[4] + oz, b[5] + oz];
  });
  // subject：core partBoxes 真实世界盒（B 帧）→ C 帧（同一世界 LDU 帧）
  const subjectProbe = { id: '_collision_fixture', part: cs.subject.partId, color: 0, at: cs.subject.at, rot: 0, up: '+y', snot: 0 };
  let subjectWorldLdu;
  try {
    subjectWorldLdu = engineBoxesToLdu(partBoxes(subjectProbe, parts[cs.subject.partId]));
  } catch (e) {
    return fail(`partBoxes(${cs.subject.partId}) 抛错：${e.message}`);
  }
  const pairs = overlappingPairsLdu(baseWorldLdu, subjectWorldLdu);
  const overlapped = pairs.length > 0;
  const matched = cs.expect === 'overlap' ? overlapped : !overlapped;
  return { caseId: cs.caseId, expect: cs.expect, matched, overlapped, overlaps: pairs.slice(0, 8), warnings };
}

/**
 * 执行一个盒级夹具文件的全部 case。
 * @returns {{ results: Array, warnings: string[], files: number, cases: number, counted: number }}
 */
export function runCollisionFixtures(dir, ctx) {
  const out = { results: [], warnings: [], files: 0, cases: 0, counted: 0 };
  if (!fs.existsSync(dir)) {
    out.warnings.push(`盒级夹具目录不存在：${dir}`);
    return out;
  }
  for (const name of fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort()) {
    out.files += 1;
    let list;
    try {
      list = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
    } catch (e) {
      out.warnings.push(`夹具文件 ${name} 解析失败：${e.message}`);
      continue;
    }
    if (!Array.isArray(list)) { out.warnings.push(`夹具文件 ${name} 必须是数组`); continue; }
    for (let i = 0; i < list.length; i += 1) {
      out.cases += 1;
      const r = executeCollisionFixtureCase(list[i], ctx);
      out.results.push({ file: name, index: i, ...r });
      for (const w of r.warnings) out.warnings.push(`${name}#${i} (${r.caseId}): ${w}`);
      if (r.matched) out.counted += 1;
    }
  }
  return out;
}

// 供工具/测试直接复用的换算再导出（避免多处 import 路径漂移）
export { gridCenterBoxesToLdu, lduBoxesToCoreGridBoxes, engineBoxesToLdu };
