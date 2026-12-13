/**
 * Phase 18-F1 离线事后核对。只读已重放的局部替换，不介入拟合、选机位、评分排序或物理验收。
 * 精确指同件号、同姿态、同名义实体落位（partBoxes 六位小数，x/z 格、y 片）。
 * 无实体件不计命中。无法由此辨别印刷、同号模具差异、扣合质量或照片中被遮挡的细节。
 * 同件号同落位的重复实例按输入顺序配对，实例身份不可辨，颜色只在配对后核对。
 */
import { isDeepStrictEqual } from 'node:util';
import { partBoxes, unionBox } from '../src/core/collision/boxes.js';
import { partCenter, rotatedSize, ROTS, UPS } from '../src/core/geom/transforms.js';
import { normalizePose } from '../src/core/part-pose.js';

const ZERO = [0, 0, 0];
const SCALE = 1e6; // 与 localToWorld 的 r6 同精度，整数相减，避免小数原点引入尾差。
function units(v) {
  const n = Math.round(v * SCALE);
  if (!Number.isSafeInteger(n)) throw new RangeError(`坐标超出有效精度：${v}`);
  return n;
}

function indexById(items, label) {
  if (!Array.isArray(items)) throw new TypeError(`${label} 必须是数组`);
  const byId = new Map();
  for (const item of items) {
    const id = item?.id;
    if (typeof id !== 'string' || !id.trim() || byId.has(id)) throw new Error(`${label} id 为空或重复：${id}`);
    byId.set(id, item);
  }
  return byId;
}

function checkDelta(ids, before, after, label) {
  const expected = new Set([...before.keys()].filter((id) => !after.has(id)));
  if (!Array.isArray(ids) || ids.length !== expected.size || !isDeepStrictEqual(new Set(ids), expected)) {
    throw new Error(`${label} 重复、不完整或与实际模型差集不符`);
  }
}

function geometry(p, catalog) {
  const def = catalog.parts[p.part];
  if (typeof p.part !== 'string' || !Object.hasOwn(catalog.parts, p.part) || !def) {
    throw new Error(`${p.id} 的件号 ${p.part} 不在目录内`);
  }
  const { snot = 0, rot = 0, up = '+y' } = p;
  if (!Array.isArray(p.at) || p.at.length !== 3 || ![...p.at, snot].every(Number.isFinite)
    || !ROTS.includes(rot) || !UPS.includes(up) || !Number.isSafeInteger(p.color)) {
    throw new TypeError(`${p.id} 的 at、snot、rot、up 或 color 无效`);
  }
  if (def.occupies === false) return { p, boxes: [] };
  if (!Array.isArray(def.size) || def.size.length !== 2 || ![...def.size, def.h].every((v) => Number.isFinite(v) && v > 0)) {
    throw new Error(`${p.part} 的目录尺寸无效`);
  }
  const boxes = partBoxes(p, def);
  if (!boxes.length || boxes.some((b) => !(b.x1 > b.x0 && b.y1 > b.y0 && b.z1 > b.z0))) {
    throw new Error(`${p.id} 没有有效实体盒`);
  }
  return { p, def, boxes };
}

function truthOrigin(solids, dims) {
  const dimensions = [dims?.xStuds, dims?.yPlates, dims?.zStuds];
  if (!dimensions.every((n) => Number.isSafeInteger(n) && n > 0)) throw new TypeError('dims 的三轴尺寸必须为正整数');
  const b = unionBox(solids.flatMap((s) => s.boxes));
  if (!b) throw new Error('truth 没有实体，无法确定网格原点');
  const min = [b.x0, b.y0, b.z0].map(units);
  const span = [b.x1, b.y1, b.z1].map((v, i) => (units(v) - min[i]) / SCALE);
  if (span.some((v, i) => v !== dimensions[i])) {
    throw new Error(`truth 实体尺寸 [${span}] 与 dims [${dimensions}] 不符（x 格、y 片、z 格）`);
  }
  return min;
}

// 仅普通砖板可忽略绕法向的对称转角。异形件即使外盒相同（如侧凸点砖）也要核对 rot。
// 目录中也有 kind=brick 的单面纹理砖。命名无法确认是普通件时，保守要求转角相同。
const PLAIN_NAME = /^(Brick|Plate|Tile)( Round)? \d+ x \d+( x \d+)?( Round)?( Open Stud)?$/i;
function plainRotation(def, rot) {
  if (!['brick', 'plate', 'tile', 'round'].includes(def.kind)
    || (def.name && !PLAIN_NAME.test(def.name.trim().replace(/\s+/g, ' ')))
    || def.side || def.sideStuds || def.sideFaces || def.studCells || def.antistudCells || def.centerStuds
    || def.clips || def.bars || def.holes || def.pins || def.balls || def.sockets) return rot;
  return rot % (def.size[0] === def.size[1] ? 90 : 180);
}

function signature({ p, def, boxes }, origin = ZERO) {
  if (!boxes.length) return null;
  const [x, y, z] = origin;
  const normalized = boxes.map((b) => [units(b.x0) - x, units(b.x1) - x, units(b.y0) - y,
    units(b.y1) - y, units(b.z0) - z, units(b.z1) - z]).sort();
  const center = partCenter(p, def).map((v, i) => units(v) - origin[i]);
  const rot = p.rot ?? 0;
  return JSON.stringify([p.part, p.up ?? '+y', normalizePose(p.pose), plainRotation(def, rot),
    rotatedSize(def, rot), center, normalized]);
}

function match({ p, key }, reference, used) {
  const pool = reference.byKey.get(key);
  const target = pool?.find((q) => !used.has(q.id));
  if (target) used.add(target.id);
  let reason = null;
  if (target) reason = p.color === target.color ? null : 'color';
  else if (!key) reason = 'no-solid';
  else if (pool) reason = 'already-used';
  else reason = reference.numbers.has(p.part) ? 'placement-or-orientation' : 'part-number';
  return { id: p.id, truthId: target?.id ?? null, colorMatch: target?.color === p.color, reason };
}

/** 输入原始 replayCandidates 结果。保留全部候选及原顺序，新增件 id 只在单个候选内唯一。 */
export function compareLocalParts({ replay, truth, catalog, dims } = {}) {
  if (!catalog?.parts || typeof catalog.parts !== 'object') throw new TypeError('缺少 catalog.parts');
  const truthParts = indexById(truth?.parts, 'truth.parts');
  const solids = [...truthParts.values()].map((p) => geometry(p, catalog));
  const origin = truthOrigin(solids, dims);
  const reference = { byKey: new Map(), numbers: new Set() };
  for (const solid of solids) {
    const key = signature(solid, origin);
    if (!key) continue;
    if (!reference.byKey.has(key)) reference.byKey.set(key, []);
    reference.byKey.get(key).push(solid.p);
    reference.numbers.add(solid.p.part);
  }

  const baseline = indexById(replay?.baseline?.parts, 'baseline.parts');
  const candidates = indexById(replay?.candidates, 'replay.candidates');
  const describe = (p) => ({ p, key: signature(geometry(p, catalog)) });
  const before = new Map([...baseline].map(([id, p]) => [id, describe(p)]));
  const rows = [];
  for (const { id, model, removedIds, addedIds } of candidates.values()) {
    const after = indexById(model?.parts, `${id}.model.parts`);
    checkDelta(removedIds, baseline, after, `${id}.removedIds`);
    checkDelta(addedIds, after, baseline, `${id}.addedIds`);
    // 先锁定未改件；拆前、拆后独立消费剩余参考件，彼此不争用，也不能借走未改件的命中。
    const reserved = new Set();
    for (const [partId, entry] of before) {
      if (!after.has(partId)) continue;
      if (!isDeepStrictEqual(entry.p, after.get(partId))) throw new Error(`${id} 未声明变更的零件 ${partId} 被改写`);
      match(entry, reference, reserved);
    }
    const oldUsed = new Set(reserved);
    const removed = removedIds.map((pid) => match(before.get(pid), reference, oldUsed));
    const added = addedIds.map((pid) => match(describe(after.get(pid)), reference, reserved));
    const addedMatches = added.filter((m) => m.truthId !== null).length;
    const removedMatches = removed.filter((m) => m.truthId !== null).length;
    rows.push({ id, addedCount: added.length, removedCount: removed.length, addedMatches, removedMatches,
      addedColorMatches: added.filter((m) => m.colorMatch).length,
      removedColorMatches: removed.filter((m) => m.colorMatch).length,
      allAddedExact: added.length > 0 && addedMatches === added.length,
      netMatches: addedMatches - removedMatches, added, removed });
  }
  return { origin: origin.map((v) => v / SCALE), rows };
}
