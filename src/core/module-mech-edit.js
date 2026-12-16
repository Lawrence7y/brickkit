/**
 * @fileoverview VLM 高层模块/子组件与可开合机构编辑与自动发现原语（M17 / Phase 3）。
 * 封装 modules[] / steps[].attach 管理、基于真实连接器/目录基准的铰接轴自动发现、
 * 行程扫掠净空探测与 mechanisms[] 增删测试（严格对齐 schema/brickbuild.schema.json）。
 */

import { validate } from './core.js';
import { partBoxes } from './collision/boxes.js';
import { partConnectors, connectorPairMatches } from './connectors/matching.js';
import {
  MECH_AXIS_TOL,
  AXIS_VEC,
  mechCandidates,
  matchMechAxis,
  sweepCollision,
} from './collision/sweep.js';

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
 * 解析属于指定模块（含递归子模块）的所有零件 id。
 *
 * @param {object} model
 * @param {string} moduleId
 * @returns {string[]}
 */
export function resolveModulePartIds(model, moduleId) {
  if (!model || !Array.isArray(model.parts) || !moduleId) return [];
  const modSet = new Set([String(moduleId)]);
  let changed = true;
  while (changed && Array.isArray(model.modules)) {
    changed = false;
    for (const m of model.modules) {
      if (m && m.id && m.parent && modSet.has(m.parent) && !modSet.has(m.id)) {
        modSet.add(m.id);
        changed = true;
      }
    }
  }
  return model.parts.filter((p) => p && modSet.has(p.module ?? p.group)).map((p) => p.id);
}

function sanitizeModuleRecord(raw) {
  const out = { id: String(raw.id) };
  if (typeof raw.label === 'string' && raw.label.length > 0) out.label = raw.label;
  if (typeof raw.parent === 'string' && raw.parent.length > 0) out.parent = raw.parent;
  if (Array.isArray(raw.explode) && raw.explode.length === 3) out.explode = raw.explode.map(Number);
  if (Array.isArray(raw.insertFrom) && raw.insertFrom.length === 3 && raw.insertFrom.every(Number.isFinite)) out.insertFrom = [...raw.insertFrom];
  if (typeof raw.subassembly === 'boolean' && raw.subassembly) out.subassembly = true;
  if (typeof raw.note === 'string' && raw.note.length > 0) out.note = raw.note;
  return out;
}

function sanitizeStepRecord(raw) {
  const out = { n: Number(raw.n) };
  if (typeof raw.title === 'string') out.title = raw.title;
  if (typeof raw.note === 'string') out.note = raw.note;
  if (Number.isFinite(raw.view?.az) && Number.isFinite(raw.view?.el)) out.view = {...raw.view};
  if (typeof raw.attach === 'string' && raw.attach.length > 0) out.attach = raw.attach;
  return out;
}

function sanitizeMechRecord(raw) {
  const out = {
    id: String(raw.id),
    ...(typeof raw.label === 'string' && raw.label ? { label: raw.label } : {}),
    type: String(raw.type),
    parts: raw.parts.map(String),
  };
  if (Array.isArray(raw.groupAxes)) out.groupAxes = clone(raw.groupAxes);
  if (Number.isFinite(raw.durationSeconds) && raw.durationSeconds > 0) out.durationSeconds = raw.durationSeconds;
  if (typeof raw.closedAtMax === 'boolean') out.closedAtMax = raw.closedAtMax;
  if (Array.isArray(raw.groups) && raw.groups.length > 0) {
    out.groups = raw.groups.map((g) => g.map(String));
  }
  if (Array.isArray(raw.pivot) && raw.pivot.length === 3) {
    out.pivot = raw.pivot.map((v) => Number(Number(v).toFixed(4)));
  }
  if (Array.isArray(raw.axis) && raw.axis.length === 3) {
    out.axis = raw.axis.map(Number);
  }
  if (Array.isArray(raw.range) && raw.range.length === 2) {
    out.range = raw.range.map(Number);
  }
  if (Array.isArray(raw.offset) && raw.offset.length === 3) {
    out.offset = raw.offset.map(Number);
  }
  if (typeof raw.default === 'number' && Number.isFinite(raw.default)) {
    out.default = raw.default;
  }
  if (typeof raw.restAngle === 'number' && Number.isFinite(raw.restAngle)) {
    out.restAngle = raw.restAngle;
  }
  if (Array.isArray(raw.evidence) && raw.evidence.length > 0) {
    out.evidence = raw.evidence.map(String);
  }
  return out;
}

/**
 * 管理模块与子组件装配步（upsert / remove / assign），并在副本上校验返回 diffs。
 *
 * @param {object} model
 * @param {object} catalog
 * @param {object} spec
 * @param {object} [opts]
 */
export function manageModule(model, catalog, spec = {}, opts = {}) {
  if (!model || typeof model !== 'object' || !Array.isArray(model.parts)) {
    return { ok: false, error: '无效模型：缺少 parts 数组' };
  }
  if (!catalog || !catalog.parts) {
    return { ok: false, error: '缺少零件目录 catalog' };
  }

  const op = String(spec.op || 'upsert').trim().toLowerCase();
  if (!['upsert', 'remove', 'assign'].includes(op)) {
    return { ok: false, error: `未知模块操作 "${spec.op}"（支持 upsert / remove / assign）` };
  }

  const valOpts = {
    seamAudit: opts.seamAudit !== false,
    motionAudit: opts.motionAudit !== false,
    ...(opts.photos ? { photos: opts.photos } : {}),
  };
  const beforeVal = validate(model, catalog, valOpts);
  const working = clone(model);
  const id = spec.id != null ? String(spec.id).trim() : '';

  let currentEntry = null;
  let assignedPartIds = [];

  if (op === 'upsert') {
    if (!id) return { ok: false, error: 'upsert 操作缺少模块 id' };
    if (!Array.isArray(working.modules)) working.modules = [];
    const modIdx = working.modules.findIndex((m) => m && m.id === id);
    const entry = modIdx >= 0 ? sanitizeModuleRecord(working.modules[modIdx]) : { id };

    if (spec.label !== undefined || spec.name !== undefined) {
      const lbl = spec.label !== undefined ? spec.label : spec.name;
      if (lbl === null || lbl === '') delete entry.label;
      else if (typeof lbl === 'string') entry.label = lbl;
      else return { ok: false, error: '模块 label 必须是字符串' };
    }

    if (spec.parent !== undefined) {
      if (spec.parent === null || spec.parent === '') {
        delete entry.parent;
      } else {
        const parentId = String(spec.parent).trim();
        if (parentId === id) {
          return { ok: false, error: `模块 ${id} 的 parent 不能指向自己` };
        }
        const modById = new Map(working.modules.filter((m) => m && m.id).map((m) => [m.id, m]));
        if (!modById.has(parentId)) {
          return { ok: false, error: `找不到父模块 parent="${parentId}"` };
        }
        let cur = parentId;
        let guard = 0;
        while (cur && guard++ < 64) {
          if (cur === id) return { ok: false, error: `模块 ${id} 的 parent 链形成循环引用` };
          cur = modById.get(cur)?.parent;
        }
        entry.parent = parentId;
      }
    }

    if (spec.insertFrom !== undefined) {
      if (spec.insertFrom === null) delete entry.insertFrom;
      else if (Array.isArray(spec.insertFrom) && spec.insertFrom.length===3 && spec.insertFrom.every(Number.isFinite) && spec.insertFrom.filter(Boolean).length===1) {
        entry.insertFrom = [...spec.insertFrom];
      } else return {ok:false,error:'insertFrom 需要长度为 3 的单轴非零位移'};
    }
    if (spec.explode !== undefined) {
      if (spec.explode === null) {
        delete entry.explode;
      } else if (
        !Array.isArray(spec.explode)
        || spec.explode.length !== 3
        || !spec.explode.every((v) => typeof v === 'number' && Number.isFinite(v))
      ) {
        return { ok: false, error: 'explode 必须是 3 个有限数字 [x, y, z]' };
      } else {
        entry.explode = spec.explode.map(Number);
      }
    }

    if (spec.subassembly !== undefined) {
      if (spec.subassembly) {
        entry.subassembly = true;
      } else {
        delete entry.subassembly;
        if (Array.isArray(working.steps)) {
          for (let i = working.steps.length - 1; i >= 0; i--) {
            const st = working.steps[i];
            if (st && st.attach === id) {
              const hasParts = working.parts.some((p) => p && p.step === st.n);
              if (hasParts) delete st.attach;
              else working.steps.splice(i, 1);
            }
          }
        }
      }
    }

    if (spec.note !== undefined) {
      if (spec.note === null || spec.note === '') delete entry.note;
      else entry.note = String(spec.note);
    }

    const sanitized = sanitizeModuleRecord(entry);
    if (modIdx >= 0) working.modules[modIdx] = sanitized;
    else working.modules.push(sanitized);
    currentEntry = sanitized;

    if (Array.isArray(spec.partIds)) {
      const partMap = new Map(working.parts.map((p) => [p.id, p]));
      const missing = spec.partIds.map(String).filter((pid) => !partMap.has(pid));
      if (missing.length) {
        return { ok: false, error: `找不到要归入模块 ${id} 的零件：${missing.join(', ')}` };
      }
      for (const pid of spec.partIds.map(String)) {
        partMap.get(pid).module = id;
        assignedPartIds.push(pid);
      }
    }

    if (sanitized.subassembly === true && (spec.attachStep !== undefined || spec.autoAttachStep === true)) {
      if (!Array.isArray(working.steps)) working.steps = [];
      let attachStep;
      if (spec.attachStep !== undefined) {
        if (!Number.isInteger(spec.attachStep) || spec.attachStep < 1) {
          return { ok: false, error: `attachStep 必须是 ≥1 的整数，收到 ${spec.attachStep}` };
        }
        attachStep = spec.attachStep;
      } else {
        const existingAttach = working.steps.find((s) => s && s.attach === id && Number.isInteger(s.n));
        if (existingAttach) {
          attachStep = existingAttach.n;
        } else {
          const maxStep = Math.max(
            0,
            ...working.parts.map((p) => (Number.isInteger(p?.step) ? p.step : 0)),
            ...working.steps.map((s) => (Number.isInteger(s?.n) ? s.n : 0)),
          );
          attachStep = maxStep + 1;
        }
      }

      for (const st of working.steps) {
        if (st && st.attach === id && st.n !== attachStep) {
          delete st.attach;
        }
      }

      const existingIdx = working.steps.findIndex((s) => s && s.n === attachStep);
      if (existingIdx >= 0) {
        const merged = sanitizeStepRecord({
          ...working.steps[existingIdx],
          n: attachStep,
          attach: id,
          ...(spec.attachTitle ? { title: String(spec.attachTitle) } : {}),
        });
        working.steps[existingIdx] = merged;
      } else {
        working.steps.push(sanitizeStepRecord({
          n: attachStep,
          title: spec.attachTitle ? String(spec.attachTitle) : `装上${sanitized.label || id}`,
          attach: id,
        }));
      }
      working.steps.sort((a, b) => (a.n || 0) - (b.n || 0));
    }
  } else if (op === 'assign') {
    if (!Array.isArray(spec.partIds) || !spec.partIds.length) {
      return { ok: false, error: 'assign 操作需要提供非空 partIds 数组' };
    }
    const partMap = new Map(working.parts.map((p) => [p.id, p]));
    const pids = spec.partIds.map(String);
    const missing = pids.filter((pid) => !partMap.has(pid));
    if (missing.length) {
      return { ok: false, error: `找不到零件：${missing.join(', ')}` };
    }
    if (spec.clear === true || id === '') {
      for (const pid of pids) delete partMap.get(pid).module;
      assignedPartIds = pids;
    } else {
      const mod = (working.modules || []).find((m) => m && m.id === id);
      if (!mod) {
        return { ok: false, error: `模块 ${id} 不存在，请先用 upsert 创建` };
      }
      for (const pid of pids) partMap.get(pid).module = id;
      assignedPartIds = pids;
      currentEntry = mod;
    }
  } else {
    if (!id) return { ok: false, error: 'remove 操作缺少模块 id' };
    const mods = Array.isArray(working.modules) ? working.modules : [];
    const modIdx = mods.findIndex((m) => m && m.id === id);
    if (modIdx < 0) return { ok: false, error: `找不到模块 ${id}` };
    working.modules.splice(modIdx, 1);

    for (const p of working.parts) {
      if (p && p.module === id) delete p.module;
    }
    for (const m of working.modules) {
      if (m && m.parent === id) delete m.parent;
    }
    if (Array.isArray(working.steps)) {
      for (let i = working.steps.length - 1; i >= 0; i--) {
        const st = working.steps[i];
        if (st && st.attach === id) {
          const hasParts = working.parts.some((p) => p && p.step === st.n);
          if (hasParts) delete st.attach;
          else working.steps.splice(i, 1);
        }
      }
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
      moduleId: id,
      error: `模块编辑引入 ${errDiff.added.length} 个新错误，已拒绝提交：${errDiff.added[0].msg}`,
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
    moduleId: id,
    module: currentEntry,
    assignedPartIds,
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

function axisVecFromCand(cand) {
  if (cand.spherical || cand.axis == null) return null;
  return AXIS_VEC[cand.axis] || null;
}

function groupMechCandidates(cands) {
  const groups = [];
  for (const c of cands) {
    const vec = axisVecFromCand(c);
    if (!vec) {
      groups.push({
        spherical: true,
        pivot: c.pivot,
        axisChoices: [[0, 1, 0], [1, 0, 0]],
        connectors: [c],
      });
      continue;
    }
    const existing = groups.find((g) => {
      if (g.spherical) return false;
      const m = matchMechAxis(g.pivot, g.axisVec, c);
      return m.parallel && m.dist <= MECH_AXIS_TOL;
    });
    if (existing) {
      existing.connectors.push(c);
    } else {
      groups.push({
        spherical: false,
        pivot: c.pivot,
        axisName: c.axis,
        axisVec: vec,
        axisChoices: [vec],
        connectors: [c],
      });
    }
  }
  return groups;
}

/**
 * 自动发现指定零件组/模块或全模型中潜在的可开合机构：
 * 真实铰接轴候选、刚性凸点锁死诊断、正/负向无碰最大开合角与可拆卸提升净空。
 *
 * @param {object} model
 * @param {object} catalog
 * @param {object} [spec] { partIds?, module?, range?, id? }
 */
export function discoverMechanisms(model, catalog, spec = {}) {
  if (!model || typeof model !== 'object' || !Array.isArray(model.parts)) {
    return { ok: false, error: '无效模型：缺少 parts 数组' };
  }
  if (!catalog || !catalog.parts) {
    return { ok: false, error: '缺少零件目录 catalog' };
  }

  const good = [];
  const byId = new Map();
  const boxesMap = new Map();
  const connMap = new Map();
  for (const p of model.parts) {
    if (!p || typeof p.id !== 'string') continue;
    const def = catalog.parts[p.part];
    if (!def) continue;
    byId.set(p.id, p);
    good.push({ p, def });
    try { boxesMap.set(p.id, partBoxes(p, def)); } catch { boxesMap.set(p.id, []); }
    try { connMap.set(p.id, partConnectors(p, def)); } catch { connMap.set(p.id, { studs: [], receptors: [] }); }
  }
  const defOf = (p) => catalog.parts[p.part];
  const connOf = (id) => connMap.get(id);

  const isRigidStudPair = (aId, bId) => {
    const ca = connMap.get(aId);
    const cb = connMap.get(bId);
    if (!ca || !cb) return false;
    const studKinds = new Set(['top', 'side']);
    const one = (x, y) => x.studs.some((s) => studKinds.has(s.kind) && y.receptors.some((r) => r.kind === 'antistud' && connectorPairMatches(s, r)));
    return one(ca, cb) || one(cb, ca);
  };

  const computeRigidComponents = (ids) => {
    const comps = [];
    const seen = new Set();
    for (const startId of ids) {
      if (seen.has(startId)) continue;
      const comp = [startId];
      seen.add(startId);
      const q = [startId];
      while (q.length) {
        const cur = q.pop();
        for (const cand of ids) {
          if (seen.has(cand)) continue;
          if (isRigidStudPair(cur, cand)) {
            seen.add(cand);
            comp.push(cand);
            q.push(cand);
          }
        }
      }
      comps.push(comp);
    }
    return comps;
  };

  const analyzeTarget = (rawIds, labelHint = null) => {
    const movingIds = [...new Set(rawIds.map(String))].filter((id) => byId.has(id));
    const movingSet = new Set(movingIds);
    const movingParts = movingIds.map((id) => byId.get(id));
    const fixedParts = good.filter(({ p }) => !movingSet.has(p.id)).map(({ p }) => p);

    const rigidLocks = [];
    for (const m of movingParts) {
      for (const f of fixedParts) {
        if (isRigidStudPair(m.id, f.id)) {
          rigidLocks.push({ moving: m.id, fixed: f.id });
        }
      }
    }

    const rigidComponents = computeRigidComponents(movingIds);
    const rawCands = mechCandidates(movingParts, fixedParts, defOf, connOf);
    const grouped = groupMechCandidates(rawCands);
    const connectorCands = rawCands.filter((c) => c.source === 'connector');

    const movingItems = movingParts.map((p) => ({ id: p.id, boxes: boxesMap.get(p.id) || [] })).filter((it) => it.boxes.length);
    const staticItems = fixedParts.map((p) => ({ id: p.id, boxes: boxesMap.get(p.id) || [] })).filter((it) => it.boxes.length);

    const buildAxleExempt = (pivot, axisVec) => {
      const axlePairs = new Set();
      const norm = Math.hypot(...axisVec);
      if (norm < 1e-9) return () => false;
      const u = axisVec.map((v) => v / norm);
      const axisParallel = (axName) => {
        const av = AXIS_VEC[axName];
        return av ? Math.abs(Math.abs(u[0] * av[0] + u[1] * av[1] + u[2] * av[2]) - 1) < 1e-3 : false;
      };
      const consider = (s, r, mId, fId) => {
        if (!connectorPairMatches(s, r)) return;
        if ((s.kind === 'ball' && r.kind === 'socket') || (s.kind === 'socket' && r.kind === 'ball')) {
          const e = matchMechAxis(pivot, axisVec, { pivot: s.pos, axis: null, spherical: true });
          if (e.parallel && e.dist <= MECH_AXIS_TOL) axlePairs.add(`${mId}|${fId}`);
          return;
        }
        const ax = s.axis || r.axis;
        if (!ax || (s.axis && r.axis && s.axis !== r.axis)) return;
        if (!axisParallel(ax)) return;
        const e = matchMechAxis(pivot, axisVec, { pivot: s.pos, axis: ax });
        if (e.parallel && e.dist <= MECH_AXIS_TOL) axlePairs.add(`${mId}|${fId}`);
      };
      for (const a of movingParts) {
        const ca = connOf(a.id);
        if (!ca) continue;
        for (const b of fixedParts) {
          const cb = connOf(b.id);
          if (!cb) continue;
          for (const s of ca.studs) for (const r of cb.receptors) consider(s, r, a.id, b.id);
          for (const s of cb.studs) for (const r of ca.receptors) consider(s, r, a.id, b.id);
        }
      }
      return (a, b) => axlePairs.has(`${a}|${b}`) || axlePairs.has(`${b}|${a}`);
    };

    const hingeAxes = [];
    for (const grp of grouped) {
      for (const axisVec of grp.axisChoices) {
        const offAxisConnectors = connectorCands
          .map((c) => ({ c, e: matchMechAxis(grp.pivot, axisVec, c) }))
          .filter(({ e }) => !(e.parallel && e.dist <= MECH_AXIS_TOL))
          .map(({ c, e }) => ({
            moving: c.moving,
            fixed: c.fixed,
            kinds: c.kinds || null,
            dist: Number(e.dist.toFixed(3)),
            parallel: e.parallel,
          }));

        const isAxlePair = buildAxleExempt(grp.pivot, axisVec);
        const pivotRounded = grp.pivot.map((v) => Number(v.toFixed(4)));

        const posHits = movingItems.length && staticItems.length
          ? sweepCollision({ type: 'hinge', pivot: grp.pivot, axis: axisVec, range: [0, 180] }, movingItems, staticItems, isAxlePair)
          : [];
        const negHits = movingItems.length && staticItems.length
          ? sweepCollision({ type: 'hinge', pivot: grp.pivot, axis: axisVec, range: [-180, 0] }, movingItems, staticItems, isAxlePair)
          : [];

        const restHits = posHits.filter((h) => Math.abs(h.v) < 1e-6);
        const motionPosHits = posHits.filter((h) => h.v > 1e-6);
        const motionNegHits = negHits.filter((h) => h.v < -1e-6);

        const firstPos = motionPosHits.length
          ? motionPosHits.reduce((mn, h) => (h.v < mn.v ? h : mn), motionPosHits[0])
          : null;
        const firstNeg = motionNegHits.length
          ? motionNegHits.reduce((mx, h) => (h.v > mx.v ? h : mx), motionNegHits[0])
          : null;

        const maxPosDeg = firstPos ? Math.max(0, Math.floor(firstPos.v - 5)) : 180;
        const maxNegDeg = firstNeg ? Math.min(0, Math.ceil(firstNeg.v + 5)) : -180;

        let suggestedRange;
        if (maxPosDeg >= Math.abs(maxNegDeg) && maxPosDeg >= 10) {
          suggestedRange = [0, Math.min(95, maxPosDeg)];
        } else if (Math.abs(maxNegDeg) >= 10) {
          suggestedRange = [Math.max(-95, maxNegDeg), 0];
        } else {
          suggestedRange = [0, 0];
        }

        let requestedRangeCheck = null;
        if (Array.isArray(spec.range) && spec.range.length === 2 && spec.range.every((n) => typeof n === 'number' && Number.isFinite(n)) && spec.range[1] > spec.range[0]) {
          const reqHits = movingItems.length && staticItems.length
            ? sweepCollision({ type: 'hinge', pivot: grp.pivot, axis: axisVec, range: spec.range }, movingItems, staticItems, isAxlePair)
            : [];
          requestedRangeCheck = {
            range: spec.range.map(Number),
            clear: reqHits.length === 0,
            hits: reqHits.slice(0, 8),
          };
        }

        const blockers = [];
        if (firstPos) blockers.push({ dir: '+', firstDeg: firstPos.deg, a: firstPos.a, b: firstPos.b });
        if (firstNeg) blockers.push({ dir: '-', firstDeg: firstNeg.deg, a: firstNeg.a, b: firstNeg.b });

        hingeAxes.push({
          source: grp.connectors[0].source,
          spherical: grp.spherical,
          pivot: pivotRounded,
          axis: axisVec,
          connectors: grp.connectors.map((c) => ({
            source: c.source,
            moving: c.moving,
            fixed: c.fixed || null,
            kinds: c.kinds || null,
          })),
          offAxisConnectors,
          restCollision: restHits.length > 0,
          ...(restHits.length > 0 ? { restHits: restHits.slice(0, 4) } : {}),
          maxPosDeg,
          maxNegDeg,
          blockers,
          ...(requestedRangeCheck ? { requestedRangeCheck } : {}),
          suggestedMechanism: sanitizeMechRecord({
            id: spec.id || labelHint || 'hinge_1',
            type: 'hinge',
            parts: movingIds,
            ...(rigidComponents.length > 1 ? { groups: rigidComponents } : {}),
            pivot: pivotRounded,
            axis: axisVec,
            range: suggestedRange,
            default: 0,
          }),
        });
      }
    }

    hingeAxes.sort((a, b) => {
      const aOff = a.offAxisConnectors.length;
      const bOff = b.offAxisConnectors.length;
      if (aOff !== bOff) return aOff - bOff;
      const aSpan = Math.max(a.maxPosDeg, Math.abs(a.maxNegDeg));
      const bSpan = Math.max(b.maxPosDeg, Math.abs(b.maxNegDeg));
      return bSpan - aSpan;
    });

    const probeRemovable = (offset) => {
      const hits = movingItems.length && staticItems.length
        ? sweepCollision({ type: 'removable', offset }, movingItems, staticItems, () => false)
        : [];
      return {
        offset,
        clear: hits.length === 0,
        blockers: hits.slice(0, 8),
      };
    };

    const removableClearance = {
      liftUp: probeRemovable([0, 16, 0]),
      pullForward: probeRemovable([0, 0, 12]),
    };

    return {
      targetParts: movingIds,
      ...(labelHint ? { module: labelHint } : {}),
      rigidLocks,
      rigidComponents,
      hingeAxes,
      removableClearance,
    };
  };

  if (Array.isArray(spec.partIds) && spec.partIds.length > 0) {
    const missing = spec.partIds.map(String).filter((id) => !byId.has(id));
    if (missing.length) {
      return { ok: false, error: `找不到指定零件：${missing.join(', ')}` };
    }
    return { ok: true, mode: 'targeted', ...analyzeTarget(spec.partIds, spec.id || null) };
  }

  if (typeof spec.module === 'string' && spec.module.trim()) {
    const modId = spec.module.trim();
    const ids = resolveModulePartIds(model, modId);
    if (!ids.length) {
      return { ok: false, error: `模块 ${modId} 中没有有效零件` };
    }
    return { ok: true, mode: 'targeted', ...analyzeTarget(ids, modId) };
  }

  const candidates = [];
  const scannedKeys = new Set();
  for (const mod of model.modules || []) {
    if (!mod || !mod.id) continue;
    const ids = resolveModulePartIds(model, mod.id);
    if (!ids.length) continue;
    const key = [...ids].sort().join(',');
    if (scannedKeys.has(key)) continue;
    scannedKeys.add(key);
    candidates.push(analyzeTarget(ids, mod.id));
  }

  for (const { p, def } of good) {
    if (!def.hinge && def.kind !== 'door') continue;
    if (scannedKeys.has(p.id)) continue;
    const modId = p.module ?? p.group ?? null;
    if (modId && candidates.some((c) => c.targetParts.includes(p.id))) continue;
    candidates.push(analyzeTarget([p.id], null));
  }

  candidates.sort((a, b) => {
    const ah = a.hingeAxes.length > 0 ? 0 : 1;
    const bh = b.hingeAxes.length > 0 ? 0 : 1;
    if (ah !== bh) return ah - bh;
    return String(a.module || a.targetParts[0] || '').localeCompare(String(b.module || b.targetParts[0] || ''));
  });

  return { ok: true, mode: 'scan', candidates };
}

/**
 * 声明、修改、删除或非破坏性测试可开合机构（hinge / slide / removable），
 * 支持 autoAxis 自动推导真实铰接轴并立即执行 motionAudit 扫掠与过约束/锁死核对。
 *
 * @param {object} model
 * @param {object} catalog
 * @param {object} spec
 * @param {object} [opts]
 */
export function manageMechanism(model, catalog, spec = {}, opts = {}) {
  if (!model || typeof model !== 'object' || !Array.isArray(model.parts)) {
    return { ok: false, error: '无效模型：缺少 parts 数组' };
  }
  if (!catalog || !catalog.parts) {
    return { ok: false, error: '缺少零件目录 catalog' };
  }

  const op = String(spec.op || 'upsert').trim().toLowerCase();
  if (!['upsert', 'remove', 'test'].includes(op)) {
    return { ok: false, error: `未知机构操作 "${spec.op}"（支持 upsert / remove / test）` };
  }

  const valOpts = {
    seamAudit: opts.seamAudit !== false,
    motionAudit: true,
    ...(opts.photos ? { photos: opts.photos } : {}),
  };
  const beforeVal = validate(model, catalog, valOpts);
  const working = clone(model);

  const id = spec.id != null ? String(spec.id).trim() : '';
  if (!id) return { ok: false, error: `${op} 操作缺少机构 id` };

  let entry = null;
  let discovery = null;

  if (op === 'remove') {
    if (!Array.isArray(working.mechanisms)) {
      return { ok: false, error: `找不到机构 ${id}` };
    }
    const idx = working.mechanisms.findIndex((m) => m && m.id === id);
    if (idx < 0) return { ok: false, error: `找不到机构 ${id}` };
    working.mechanisms.splice(idx, 1);
  } else {
    const type = String(spec.type || '').trim();
    if (!['hinge', 'slide', 'removable'].includes(type)) {
      return { ok: false, error: `机构 type 只能是 hinge / slide / removable，收到 "${spec.type}"` };
    }

    let partIds;
    if (Array.isArray(spec.parts) && spec.parts.length > 0) {
      partIds = spec.parts.map(String);
    } else if (typeof spec.module === 'string' && spec.module.trim()) {
      partIds = resolveModulePartIds(working, spec.module.trim());
    } else {
      return { ok: false, error: '必须提供 parts 数组或 module 名称' };
    }
    if (!partIds.length) {
      return { ok: false, error: '指定模块中没有零件' };
    }
    const known = new Set(working.parts.map((p) => p.id));
    const missing = partIds.filter((pid) => !known.has(pid));
    if (missing.length) {
      return { ok: false, error: `机构引用了不存在的零件：${missing.join(', ')}` };
    }

    let pivot = Array.isArray(spec.pivot) ? spec.pivot.map(Number) : null;
    let axis = Array.isArray(spec.axis) ? spec.axis.map(Number) : null;
    let range = Array.isArray(spec.range) ? spec.range.map(Number) : null;
    let groups = Array.isArray(spec.groups) ? spec.groups.map((g) => g.map(String)) : null;
    const offset = Array.isArray(spec.offset) ? spec.offset.map(Number) : null;

    if (type === 'hinge' && (spec.autoAxis === true || !pivot || !axis)) {
      discovery = discoverMechanisms(working, catalog, {
        partIds,
        id,
        ...(range && range.length === 2 ? { range } : {}),
      });
      if (!discovery.ok || !Array.isArray(discovery.hingeAxes) || !discovery.hingeAxes.length) {
        return {
          ok: false,
          committed: false,
          op,
          error: '未在指定零件与静件之间发现真实铰接轴（bar↔clip / pin↔hole / ball↔socket / catalog hinge）',
          discovery: discovery || null,
        };
      }
      const best = discovery.hingeAxes[0];
      if (spec.autoAxis === true || !pivot) pivot = best.pivot;
      if (spec.autoAxis === true || !axis) axis = best.axis;
      if (!range) {
        const sr = best.suggestedMechanism?.range;
        range = (Array.isArray(sr) && sr.length === 2 && sr[1] > sr[0]) ? sr : [0, 45];
      }
      if (!groups && Array.isArray(best.suggestedMechanism?.groups)) {
        groups = best.suggestedMechanism.groups;
      }
    }

    entry = sanitizeMechRecord({
      id,
      ...(typeof spec.label === 'string' && spec.label ? { label: spec.label } : {}),
      type,
      parts: partIds,
      ...(groups ? { groups } : {}),
      groupAxes: spec.groupAxes,
      durationSeconds: spec.durationSeconds,
      closedAtMax: spec.closedAtMax,
      ...(pivot ? { pivot } : {}),
      ...(axis ? { axis } : {}),
      ...(range ? { range } : {}),
      ...(offset ? { offset } : {}),
      ...(spec.default !== undefined ? { default: Number(spec.default) } : {}),
      ...(spec.restAngle !== undefined ? { restAngle: Number(spec.restAngle) } : {}),
      ...(Array.isArray(spec.evidence) ? { evidence: spec.evidence } : {}),
    });

    if (!Array.isArray(working.mechanisms)) working.mechanisms = [];
    const idx = working.mechanisms.findIndex((m) => m && m.id === id);
    if (idx >= 0) working.mechanisms[idx] = entry;
    else working.mechanisms.push(entry);
  }

  const afterVal = validate(working, catalog, valOpts);
  const errDiff = diffIssues(beforeVal.errors, afterVal.errors);
  const warnDiff = diffIssues(beforeVal.warnings, afterVal.warnings);

  const isMechIssue = (x) => {
    const code = String(x?.code || '');
    return code.startsWith('mech-') || code === 'hinge-overconstrained';
  };
  const mechanismIssues = [
    ...(afterVal.errors || []).filter(isMechIssue).map((x) => ({ severity: 'error', ...x })),
    ...(afterVal.warnings || []).filter(isMechIssue).map((x) => ({ severity: 'warning', ...x })),
  ];

  if (op === 'test') {
    const hasMechErr = mechanismIssues.some((i) => i.severity === 'error');
    return {
      ok: !hasMechErr && errDiff.added.length === 0,
      committed: false,
      op: 'test',
      mechanism: entry,
      mechanismIssues,
      ...(discovery ? { discovery } : {}),
      before: summarizeVal(beforeVal, model.parts.length),
      after: summarizeVal(afterVal, working.parts.length),
      diff: {
        addedErrors: errDiff.added,
        resolvedErrors: errDiff.resolved,
        addedWarnings: warnDiff.added,
        resolvedWarnings: warnDiff.resolved,
      },
      _previewModel: working,
    };
  }

  if (spec.rejectOnNewError && errDiff.added.length > 0) {
    return {
      ok: false,
      committed: false,
      op,
      error: `机构操作引入 ${errDiff.added.length} 个新错误，已拒绝提交：${errDiff.added[0].msg}`,
      mechanism: entry,
      mechanismIssues,
      ...(discovery ? { discovery } : {}),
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
    mechanism: entry,
    mechanismIssues,
    ...(discovery ? { discovery } : {}),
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
