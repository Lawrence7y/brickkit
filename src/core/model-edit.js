/**
 * @fileoverview 单步增量模型编辑引擎（add / move / remove / set），支撑 `brickkit edit` 与 MCP `model_edit`。
 * 在副本上执行变更，并输出变更前后结构校验对比与本次局部新增/消除的 errors / warnings。
 */

import { validate, snapPart, UPS } from './core.js';

const ROTS = [0, 90, 180, 270];

function clone(v) {
  return JSON.parse(JSON.stringify(v));
}

function issueKey(item) {
  const parts = Array.isArray(item?.parts) ? [...item.parts].sort().join(',') : '';
  return `${item?.code || ''}|${parts}|${item?.msg || ''}`;
}

function diffIssues(beforeList = [], afterList = []) {
  const beforeMap = new Map();
  for (const x of beforeList) {
    const k = issueKey(x);
    beforeMap.set(k, (beforeMap.get(k) || 0) + 1);
  }
  const afterMap = new Map();
  for (const x of afterList) {
    const k = issueKey(x);
    afterMap.set(k, (afterMap.get(k) || 0) + 1);
  }
  const added = [];
  const resolved = [];
  const seenAfter = new Map();
  for (const x of afterList) {
    const k = issueKey(x);
    const cur = (seenAfter.get(k) || 0) + 1;
    seenAfter.set(k, cur);
    if (cur > (beforeMap.get(k) || 0)) added.push(x);
  }
  const seenBefore = new Map();
  for (const x of beforeList) {
    const k = issueKey(x);
    const cur = (seenBefore.get(k) || 0) + 1;
    seenBefore.set(k, cur);
    if (cur > (afterMap.get(k) || 0)) resolved.push(x);
  }
  return { added, resolved };
}

function nextPartId(parts) {
  const used = new Set((parts || []).map((p) => p?.id).filter(Boolean));
  let n = (parts || []).length + 1;
  while (used.has(`p${n}`) || used.has(`p${String(n).padStart(3, '0')}`)) n++;
  return `p${n}`;
}

function summarizeVal(val, partCount) {
  return {
    ok: Boolean(val?.ok),
    errors: (val?.errors || []).length,
    warnings: (val?.warnings || []).length,
    parts: partCount,
    stats: val?.stats || null,
  };
}

/**
 * 执行单步增量编辑（不原地改写输入模型）。
 *
 * @param {object} model
 * @param {object} catalog
 * @param {object} spec { op: 'add'|'move'|'remove'|'set', id?, part?, color?, at?, delta?, on?, stud?, receptor?, under?, rot?, up?, snot?, step?, module?, status?, note?, evidence?, alternatives?, reviewed?, accessory?, subassembly?, rejectOnNewError? }
 * @param {object} [opts] { photos?, seamAudit=true, motionAudit=true }
 */
export function editModel(model, catalog, spec = {}, opts = {}) {
  if (!model || typeof model !== 'object' || !Array.isArray(model.parts)) {
    return { ok: false, error: '无效模型：缺少 parts 数组' };
  }
  if (!catalog || !catalog.parts) {
    return { ok: false, error: '缺少零件目录 catalog' };
  }
  const op = String(spec.op || '').trim().toLowerCase();
  if (!['add', 'move', 'remove', 'set'].includes(op)) {
    return { ok: false, error: `未知编辑操作 "${spec.op}"（支持 add / move / remove / set）` };
  }

  const valOpts = {
    seamAudit: opts.seamAudit !== false,
    motionAudit: opts.motionAudit !== false,
    ...(opts.photos ? { photos: opts.photos } : {}),
  };
  const beforeVal = validate(model, catalog, valOpts);
  const working = clone(model);
  const parts = working.parts;

  let targetId = spec.id ? String(spec.id) : null;
  let beforePart = null;
  let afterPart = null;

  if (op === 'add') {
    const partNo = spec.part != null ? String(spec.part) : null;
    if (!partNo) return { ok: false, error: 'add 操作缺少 part 编号' };
    const def = catalog.parts[partNo];
    if (!def) return { ok: false, error: `目录中找不到零件 ${partNo}` };
    const color = spec.color !== undefined ? Number(spec.color) : 71;
    if (!Number.isInteger(color)) return { ok: false, error: `color 必须是整数，收到 ${spec.color}` };
    if (catalog.colors && !catalog.colors[String(color)]) {
      return { ok: false, error: `颜色表中不存在颜色代码 ${color}` };
    }
    const id = targetId || nextPartId(parts);
    if (parts.some((p) => p.id === id)) {
      return { ok: false, error: `零件 id 已存在：${id}` };
    }
    targetId = id;

    const rot = spec.rot !== undefined ? Number(spec.rot) : 0;
    if (!ROTS.includes(rot)) return { ok: false, error: `rot 只能是 0/90/180/270，收到 ${spec.rot}` };
    if (spec.up !== undefined && !UPS.includes(spec.up)) {
      return { ok: false, error: `up 只能是 +y/-y/+z/-z/+x/-x，收到 ${spec.up}` };
    }

    let placement;
    if (spec.on) {
      if (spec.at !== undefined) {
        return { ok: false, error: 'add 指定了 on（snap 扣合）时不能同时指定 at' };
      }
      const parent = parts.find((p) => p.id === String(spec.on));
      if (!parent) return { ok: false, error: `找不到父零件 on="${spec.on}"` };
      const parentDef = catalog.parts[parent.part];
      if (!parentDef) return { ok: false, error: `父零件 ${parent.part} 不在目录中` };
      const studIdx = Number(spec.stud ?? 0);
      const receptorIdx = Number(spec.receptor ?? 0);
      try {
        placement = snapPart(
          parent,
          parentDef,
          studIdx,
          { part: partNo, rot, ...(spec.up ? { up: spec.up } : {}) },
          def,
          receptorIdx,
          { under: Boolean(spec.under) }
        );
      } catch (e) {
        return { ok: false, error: `snap 计算失败：${e.message}` };
      }
    } else {
      if (!Array.isArray(spec.at) || spec.at.length !== 3 || !spec.at.every((v) => typeof v === 'number' && Number.isFinite(v))) {
        return { ok: false, error: 'add 未指定 on 时必须提供 [x, y, z] 数组 at' };
      }
      placement = {
        at: spec.at.map(Number),
        rot,
        up: spec.up || '+y',
        ...(spec.snot !== undefined ? { snot: Number(spec.snot) } : {}),
      };
    }

    const step = spec.step !== undefined
      ? Number(spec.step)
      : (parts.length ? Math.max(...parts.map((p) => Number(p.step) || 1)) : 1);
    if (!Number.isInteger(step) || step < 1) return { ok: false, error: `step 必须是 ≥1 的整数，收到 ${spec.step}` };

    const newPart = {
      id,
      part: partNo,
      color,
      at: placement.at,
      rot: placement.rot ?? rot,
      up: placement.up ?? spec.up ?? '+y',
      ...(placement.snot !== undefined ? { snot: placement.snot } : (spec.snot !== undefined ? { snot: Number(spec.snot) } : {})),
      step,
      ...(spec.on ? { snap: { on: String(spec.on), stud: Number(spec.stud ?? 0), receptor: Number(spec.receptor ?? 0), ...(spec.under ? { under: true } : {}) } } : {}),
      ...(spec.module !== undefined ? { module: String(spec.module) } : {}),
      ...(spec.status !== undefined ? { status: String(spec.status) } : {}),
      ...(spec.note !== undefined ? { note: String(spec.note) } : {}),
      ...(Array.isArray(spec.evidence) ? { evidence: spec.evidence.map(String) } : {}),
      ...(Array.isArray(spec.alternatives) ? { alternatives: clone(spec.alternatives) } : {}),
      ...(spec.reviewed !== undefined ? { reviewed: clone(spec.reviewed) } : {}),
    };
    parts.push(newPart);
    afterPart = clone(newPart);
  } else {
    if (!targetId) return { ok: false, error: `${op} 操作缺少目标零件 id` };
    const idx = parts.findIndex((p) => p.id === targetId);
    if (idx < 0) return { ok: false, error: `找不到零件 ${targetId}` };
    beforePart = clone(parts[idx]);

    if (op === 'remove') {
      parts.splice(idx, 1);
    } else if (op === 'move') {
      const p = parts[idx];
      const def = catalog.parts[p.part];
      if (!def) return { ok: false, error: `零件 ${p.part} 不在目录中` };
      const rot = spec.rot !== undefined ? Number(spec.rot) : (p.rot ?? 0);
      if (!ROTS.includes(rot)) return { ok: false, error: `rot 只能是 0/90/180/270，收到 ${spec.rot}` };
      if (spec.up !== undefined && !UPS.includes(spec.up)) {
        return { ok: false, error: `up 只能是 +y/-y/+z/-z/+x/-x，收到 ${spec.up}` };
      }

      if (spec.on) {
        const parent = parts.find((x) => x.id === String(spec.on) && x.id !== targetId);
        if (!parent) return { ok: false, error: `找不到父零件 on="${spec.on}"` };
        const parentDef = catalog.parts[parent.part];
        if (!parentDef) return { ok: false, error: `父零件 ${parent.part} 不在目录中` };
        try {
          const snapped = snapPart(
            parent,
            parentDef,
            Number(spec.stud ?? 0),
            { part: p.part, rot, ...(spec.up ? { up: spec.up } : (p.up ? { up: p.up } : {})) },
            def,
            Number(spec.receptor ?? 0),
            { under: Boolean(spec.under) }
          );
          p.at = snapped.at;
          p.rot = snapped.rot ?? rot;
          p.up = snapped.up ?? spec.up ?? p.up ?? '+y';
          if (snapped.snot !== undefined) p.snot = snapped.snot;
          p.snap = { on: String(spec.on), stud: Number(spec.stud ?? 0), receptor: Number(spec.receptor ?? 0), ...(spec.under ? { under: true } : {}) };
        } catch (e) {
          return { ok: false, error: `move snap 计算失败：${e.message}` };
        }
      } else if (Array.isArray(spec.at)) {
        if (spec.at.length !== 3 || !spec.at.every((v) => typeof v === 'number' && Number.isFinite(v))) {
          return { ok: false, error: 'move 的 at 必须是 3 个数字 [x, y, z]' };
        }
        p.at = spec.at.map(Number);
        p.rot = rot;
        if (spec.up !== undefined) p.up = spec.up;
        if (spec.snot !== undefined) p.snot = Number(spec.snot);
      } else if (Array.isArray(spec.delta)) {
        if (spec.delta.length !== 3 || !spec.delta.every((v) => typeof v === 'number' && Number.isFinite(v))) {
          return { ok: false, error: 'move 的 delta 必须是 3 个数字 [dx, dy, dz]' };
        }
        p.at = [p.at[0] + Number(spec.delta[0]), p.at[1] + Number(spec.delta[1]), p.at[2] + Number(spec.delta[2])];
        p.rot = rot;
        if (spec.up !== undefined) p.up = spec.up;
        if (spec.snot !== undefined) p.snot = Number(spec.snot);
      } else {
        return { ok: false, error: 'move 需要提供 at / delta / on 之一' };
      }
      afterPart = clone(p);
    } else if (op === 'set') {
      const p = parts[idx];
      if (spec.part !== undefined) {
        const partNo = String(spec.part);
        if (!catalog.parts[partNo]) return { ok: false, error: `目录中找不到零件 ${partNo}` };
        p.part = partNo;
      }
      if (spec.color !== undefined) {
        const color = Number(spec.color);
        if (!Number.isInteger(color)) return { ok: false, error: `color 必须是整数，收到 ${spec.color}` };
        if (catalog.colors && !catalog.colors[String(color)]) {
          return { ok: false, error: `颜色表中不存在颜色代码 ${color}` };
        }
        p.color = color;
      }
      if (spec.rot !== undefined) {
        const rot = Number(spec.rot);
        if (!ROTS.includes(rot)) return { ok: false, error: `rot 只能是 0/90/180/270，收到 ${spec.rot}` };
        p.rot = rot;
      }
      if (spec.up !== undefined) {
        if (!UPS.includes(spec.up)) return { ok: false, error: `up 只能是 +y/-y/+z/-z/+x/-x，收到 ${spec.up}` };
        p.up = spec.up;
      }
      if (spec.snot !== undefined) {
        const snot = Number(spec.snot);
        if (!Number.isInteger(snot)) return { ok: false, error: `snot 必须是整数，收到 ${spec.snot}` };
        p.snot = snot;
      }
      if (spec.step !== undefined) {
        const step = Number(spec.step);
        if (!Number.isInteger(step) || step < 1) return { ok: false, error: `step 必须是 ≥1 的整数，收到 ${spec.step}` };
        p.step = step;
      }
      if (spec.module !== undefined) {
        if (spec.module === null || spec.module === '') delete p.module;
        else p.module = String(spec.module);
      }
      if (spec.status !== undefined) {
        if (!['confirmed', 'inferred', 'uncertain'].includes(String(spec.status))) {
          return { ok: false, error: `status 只能是 confirmed/inferred/uncertain，收到 ${spec.status}` };
        }
        p.status = String(spec.status);
      }
      if (spec.note !== undefined) p.note = spec.note === null ? undefined : String(spec.note);
      if (spec.evidence !== undefined) p.evidence = Array.isArray(spec.evidence) ? spec.evidence.map(String) : undefined;
      if (spec.alternatives !== undefined) p.alternatives = Array.isArray(spec.alternatives) ? clone(spec.alternatives) : undefined;
      if (spec.reviewed !== undefined) p.reviewed = spec.reviewed === null ? undefined : clone(spec.reviewed);
      if (spec.accessory !== undefined) p.accessory = Boolean(spec.accessory);
      if (spec.subassembly !== undefined) p.subassembly = spec.subassembly;
      afterPart = clone(p);
    }
  }

  const afterVal = validate(working, catalog, valOpts);
  const errDiff = diffIssues(beforeVal.errors, afterVal.errors);
  const warnDiff = diffIssues(beforeVal.warnings, afterVal.warnings);

  if (spec.rejectOnNewError && errDiff.added.length > 0) {
    return {
      ok: false,
      committed: false,
      op,
      targetId,
      error: `编辑引入 ${errDiff.added.length} 个新错误，已拒绝提交：${errDiff.added[0].msg}`,
      before: summarizeVal(beforeVal, model.parts.length),
      after: summarizeVal(afterVal, working.parts.length),
      diff: {
        addedErrors: errDiff.added,
        resolvedErrors: errDiff.resolved,
        addedWarnings: warnDiff.added,
        resolvedWarnings: warnDiff.resolved,
      },
    };
  }

  return {
    ok: true,
    committed: true,
    op,
    targetId,
    beforePart,
    afterPart,
    before: summarizeVal(beforeVal, model.parts.length),
    after: summarizeVal(afterVal, working.parts.length),
    diff: {
      addedErrors: errDiff.added,
      resolvedErrors: errDiff.resolved,
      addedWarnings: warnDiff.added,
      resolvedWarnings: warnDiff.resolved,
    },
    validation: afterVal,
    model: working,
  };
}
