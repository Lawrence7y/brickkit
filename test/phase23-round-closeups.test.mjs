// Phase 23-E：圆板局部特写离线评测 CLI 的夹具测试。
//
// 全部夹具都是本文件注入的合成控制：基线 / 候选 / 参考模型 / 22-A 规划 / 22-C 冻结与复放 /
// 23-A 特写规划 / 23-B 内部证据 / 23-C 材质风险 / 23-D 特写渲染 / 全景渲染均在进程内构造，
// 零真值文件、零照片文件、零 out 读取。23-A..D 尚未落地也不影响：测试直接注入符合契约的替身，
// 验证的是**顺序、隔离、按网格归因、相机对齐、错误口径与统计分母**，不是圆板检测或颜色准确率。
// 评分侧（`compareLocalParts` / `evaluateAgainstGroundTruth` / `runSample`）用真实实现。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { partBoxes } from '../src/core/collision/boxes.js';
import { VoxelGrid } from '../src/core/visual-hull.js';
import { compareLocalParts } from '../tools/local-part-truth.mjs';
import { evaluateAgainstGroundTruth } from '../tools/eval-gt.mjs';
import {
  runRoundCloseupsEval, evaluateSample, loadCloseupModules, validateCloseupPlan,
  validateCloseupRenderedViews, assertSamePosesWideVsCloseup, assertCloseupGroupsConsistent,
  evidenceStatsOf, riskDemotionStats, EVIDENCE_UNITS,
  formatRoundCloseupMarkdown, formatStdoutSummary, writeReportFiles,
  CONFIG_KEYS, CLOSEUP_CONFIG_KEYS, CLOSEUP_SIZE, MAX_CLOSEUP_VIEWS,
} from '../tools/eval-round-closeups.mjs';
import { CATALOG } from './helpers/structure-fixture.mjs';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const TMP_DIR = path.join(ROOT, 'out/phase23/e');

const PLATE = 0.4;
const ORIGINAL_VIEWS = [['front', [0, 0, 1]], ['side', [1, 0, 0]], ['back', [0, 0, -1]]];
const P = (id, part, color, at) => ({ id, part, color, at: [...at], rot: 0, step: 1, status: 'inferred' });
const POSE = (photoId, az, el) => ({ photoId, az, el });
const FIXED_POSES = [POSE('retake-45-30', 45, 30), POSE('retake-165-30', 165, 30), POSE('retake-285-30', 285, 30)];
const PLANNED_POSES = [POSE('retake-105-30', 105, 30), POSE('retake-225-30', 225, 30), POSE('retake-345-30', 345, 30)];

function dirOf(az, el) {
  const a = ((az % 360) * Math.PI) / 180;
  const e = (Math.max(-89.9, Math.min(89.9, el)) * Math.PI) / 180;
  return [Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)];
}

/** 与 tools/retake-visibility.mjs 的 makeRetakeCamera 同口径（测试夹具要在同一台名义相机上比对）。 */
function nominalCam({ dims, az, el }) {
  const cx = dims.xStuds / 2, cy = (dims.yPlates * PLATE) / 2, cz = dims.zStuds / 2;
  const a = ((az % 360) * Math.PI) / 180;
  const e = (Math.max(-89.9, Math.min(89.9, el)) * Math.PI) / 180;
  const sa = Math.sin(a), ca = Math.cos(a), se = Math.sin(e), ce = Math.cos(e);
  const dir = [sa * ce, se, ca * ce];
  const u_axis = [ca, 0, -sa];
  const v_axis = [-sa * se, ce, -ca * se];
  const extent = ([x, y, z]) => cx * Math.abs(x) + cy * Math.abs(y) + cz * Math.abs(z);
  const hw = Math.max(extent(u_axis), extent(v_axis)) * 1.08;
  return { cx, cy, cz, dir, u_axis, v_axis, hw, hh: hw };
}

const baselineModel = () => ({
  format: 'brickbuild',
  parts: [P('B', '3020', 4, [0, 0, 0]), P('A', '3020', 4, [0, 1, 0])],
});

function roundParts(color, prefix = 'r') {
  const parts = [];
  let n = 0;
  for (let x = 0; x < 4; x++) for (let z = 0; z < 2; z++) parts.push(P(`${prefix}${n++}`, '4073', color, [x, 1, z]));
  return parts;
}

const ROUND_IDS = roundParts(4).map((p) => p.id);

/** 真值：去掉原顶板，换成 8 颗圆板；`roundColors[i] === null` 表示该位置在真值里不存在。 */
function truthModel({ roundColors = null } = {}) {
  const colors = roundColors ?? new Array(ROUND_IDS.length).fill(4);
  const rounds = roundParts(4).filter((_, i) => colors[i] !== null)
    .map((p, i) => ({ ...p, color: colors.filter((c) => c !== null)[i] }));
  return { format: 'brickbuild', parts: [P('B', '3020', 4, [0, 0, 0]), ...rounds] };
}

function makeGrid(model, { views = ORIGINAL_VIEWS, w = 320, h = 320 } = {}) {
  const grid = new VoxelGrid({ xStuds: 4, yPlates: 2, zStuds: 2 });
  for (const part of model.parts) {
    for (const b of partBoxes(part, CATALOG.parts[part.part])) {
      for (let y = Math.floor(b.y0); y < Math.ceil(b.y1); y += 1) {
        for (let z = Math.floor(b.z0); z < Math.ceil(b.z1); z += 1) {
          for (let x = Math.floor(b.x0); x < Math.ceil(b.x1); x += 1) grid.set(x, y, z, 1);
        }
      }
    }
  }
  Object.defineProperty(grid, 'colorViews', {
    value: views.map(([photoId, dir]) => ({ photoId, cam: { dir }, w, h })),
    writable: true, configurable: true, enumerable: false,
  });
  return grid;
}

const dimsOf = () => ({ xStuds: 4, yPlates: 2, zStuds: 2 });

function specOf() {
  return {
    id: 'fixture', photos: 'fixture.photos.json', dir: 'fixture-photos',
    dims: dimsOf(), truth: 'fixture.truth.json',
    nature: 'synthetic-photos', truthKind: 'declared-truth', note: '进程内合成控制',
  };
}

/** 圆板候选：8 颗 4073 替换原顶板 A。 */
function roundCandidateDef(base, { id = 'c-round', physicalValid = true, suggestColor = 4 } = {}) {
  const added = roundParts(suggestColor);
  return {
    id,
    kind: 'round',
    source: 'repair',
    model: { format: 'brickbuild', parts: [base.parts[0], ...added] },
    removedIds: ['A'],
    addedIds: added.map((p) => p.id),
    physicalValid,
    suggestColor,
  };
}

/** 「旧赢家」：非圆板普通候选，模型与基线逐件相同（空差集）。 */
function oldWinnerDef(base) {
  return {
    id: 'c-old',
    kind: 'multilayer',
    source: 'ordinary',
    model: { format: 'brickbuild', parts: base.parts.map((p) => ({ ...p })) },
    removedIds: [],
    addedIds: [],
    physicalValid: true,
    suggestColor: null,
  };
}

const viewIdsOf = (grid) => (Array.isArray(grid?.colorViews) ? grid.colorViews.map((v) => v.photoId) : []);

/** 从观测网格里挑两条非共线 photoId（|dot| <= 0.9）。 */
function pickNonCollinear(grid) {
  const views = Array.isArray(grid?.colorViews) ? grid.colorViews : [];
  for (let i = 0; i < views.length; i++) {
    for (let j = i + 1; j < views.length; j++) {
      const a = views[i].cam?.dir; const b = views[j].cam?.dir;
      if (!Array.isArray(a) || !Array.isArray(b)) continue;
      if (Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) <= 0.9 + 1e-9) return [views[i].photoId, views[j].photoId];
    }
  }
  throw new Error('fixture: 观测网格里找不到非共线双视角（夹具缺陷）');
}

/**
 * 建完整可注入环境。
 *  - `candidates(base)`：冻结池的候选定义。
 *  - `plan`：22-A 回包（对象或函数）。
 *  - `closeupPlan`：23-A 回包（函数，收到规划入参与 shots 上下文）。
 *  - `demoteIds`：23-C 要降级的新增件 id 集合。
 *  - `internalSupported` / `baseSupported`：证据结论开关。
 *  - `drift(obsGrid, rows)`：复放时故意制造漂移。
 *  - `closeupRender` / `wideRender`：渲染替身覆盖。
 */
function fixture({
  truth = truthModel(),
  candidates = null,
  plan = { fixed: FIXED_POSES, planned: PLANNED_POSES, diagnostics: { applicable: true, reason: 'fixture' } },
  closeupPlan = null,
  demoteIds = [],
  internalSupported = true,
  baseSupported = true,
  selectFor = null,
  drift = null,
  closeupRender = null,
  wideRender = null,
  views = ORIGINAL_VIEWS,
  replayErrors = null,
  replayPool = null,
} = {}) {
  const calls = [];
  const replayGrids = [];
  const plannerArgs = [];
  const closeupPlannerArgs = [];
  const renderArgs = [];
  const base = baselineModel();
  const grid = makeGrid(base, { views });
  const defs = (candidates ?? ((b) => [roundCandidateDef(b), oldWinnerDef(b)]))(base);
  let freezeCalls = 0;

  const placeholder = () => { throw new Error('fixture: 冻结池还没注入回调'); };
  let assembleOn = placeholder;

  const scoreBase = ({ candidate, grid: obsGrid }) => {
    calls.push({ name: 'base-evidence', candidateId: candidate.id, grid: obsGrid });
    const pair = pickNonCollinear(obsGrid);
    const supported = baseSupported === true && candidate.physical?.valid === true;
    return {
      supported, score: supported ? 0.8 : 0, reason: supported ? 'synthetic-shape' : 'synthetic-reject',
      evidence: supported ? pair : [],
      views: supported
        ? pair.map((photoId) => ({ photoId, state: 'supports', reason: 'shape-gap', measured: 4, support: 3, contra: 0 }))
        : [],
    };
  };

  const scoreInternal = ({ candidate, grid: obsGrid }) => {
    calls.push({ name: 'internal-evidence', candidateId: candidate.id, grid: obsGrid });
    const pair = pickNonCollinear(obsGrid);
    const supported = internalSupported === true && candidate.physical?.valid === true;
    return {
      supported, score: supported ? 0.9 : 0, reason: supported ? 'synthetic-arc' : 'synthetic-internal-reject',
      evidence: supported ? pair : [],
      views: pair.map((photoId) => ({
        photoId,
        state: supported ? 'supports' : 'weak',
        reason: 'arc-vs-flat',
        measured: 4,
        support: supported ? 4 : 0,
        contra: 0,
        internal: { measured: 4, support: supported ? 4 : 0, contra: 0, reason: 'inner-arcgrad' },
      })),
    };
  };

  const addedColor = (candidate, id) => {
    const part = (candidate?.model?.parts || []).find((p) => p.id === id);
    return part && Number.isSafeInteger(part.color) ? part.color : null;
  };

  const colorsBase = ({ candidate, grid: obsGrid }) => {
    calls.push({ name: 'base-colors', candidateId: candidate.id, grid: obsGrid });
    const pair = pickNonCollinear(obsGrid);
    return {
      parts: candidate.addedIds.map((id) => ({
        id, color: addedColor(candidate, id), confidence: 0.9, supported: true,
        reason: 'synthetic-color', evidence: pair,
        views: [{ photoId: pair[0], visible: true, lab: [50, 10, 10] }],
      })),
    };
  };

  const colorsMaterial = ({ candidate, grid: obsGrid }) => {
    calls.push({ name: 'material-colors', candidateId: candidate.id, grid: obsGrid });
    const pair = pickNonCollinear(obsGrid);
    return {
      parts: candidate.addedIds.map((id) => {
        const basePart = {
          id, color: addedColor(candidate, id), confidence: 0.9, supported: true,
          reason: 'synthetic-color', evidence: pair,
          views: [{ photoId: pair[0], visible: true, lab: [50, 10, 10] }],
        };
        if (!demoteIds.includes(id)) return basePart;
        return {
          ...basePart,
          supported: false,
          transparentAmbiguity: true,
          reason: 'material-risk:transparent-blend',
          material: { risk: true, transparentAmbiguity: true, reason: 'synthetic-blend' },
          views: [
            { photoId: pair[0], visible: true, lab: [50, 10, 10] },
            { photoId: pair[1], visible: true, materialRisk: { risk: true, reason: 'synthetic-blend' } },
          ],
        };
      }),
    };
  };

  const coloredModelOf = (def) => ({
    format: 'brickbuild',
    parts: [base.parts[0], ...roundParts(def.suggestColor)],
  });

  const assemble = (obsGrid) => {
    const rows = defs.map((def) => {
      const candidate = {
        id: def.id, kind: def.kind, source: def.source, model: def.model,
        removedIds: [...def.removedIds], addedIds: [...def.addedIds],
        physical: { valid: def.physicalValid, reasons: [] },
      };
      if (def.kind !== 'round' || !def.physicalValid) {
        return {
          ...candidate,
          evidence: { supported: false, score: 0, reason: 'old-winner', evidence: [] },
          colors: null,
          eligible: def.kind !== 'variant',
          coloredModel: null,
        };
      }
      const evidence = scoreRoundEvidence({ model: base, candidate, catalog: CATALOG, grid: obsGrid });
      const colors = estimateRoundColors({ model: base, candidate, catalog: CATALOG, grid: obsGrid });
      const allSupported = colors.parts.every((p) => p.supported === true && p.color !== null);
      return {
        ...candidate,
        evidence,
        colors,
        eligible: evidence.supported === true && allSupported,
        coloredModel: allSupported ? coloredModelOf(def) : null,
      };
    });
    if (drift) drift(obsGrid, rows);
    const eligible = rows.filter((r) => r.eligible === true && r.physical.valid === true).map((r) => r.id);
    const wanted = selectFor ? selectFor(viewIdsOf(obsGrid), rows.map((r) => r.id)) : (eligible[0] ?? null);
    const chosen = wanted === null ? null : rows.find((r) => r.id === wanted) ?? null;
    if (wanted !== null && !chosen) throw new Error(`fixture: 复放想选 ${wanted}，但候选里没有`);
    return {
      baseline: base,
      selected: chosen ? (chosen.coloredModel ?? chosen.model) : base,
      selectedId: chosen ? chosen.id : null,
      candidates: replayPool ? replayPool(rows, obsGrid) : rows,
      stats: {
        attempted: rows.length,
        valid: rows.filter((r) => r.physical.valid === true).length,
        ordinary: rows.filter((r) => r.source === 'ordinary').length,
        repair: rows.filter((r) => r.source === 'repair').length,
        errors: replayErrors ? [...replayErrors] : [],
      },
    };
  };
  let scoreRoundEvidence = scoreBase;
  let estimateRoundColors = colorsBase;

  const planOf = (args) => {
    const planned = typeof plan === 'function' ? plan(args) : plan;
    return planned;
  };

  const defaultCloseupPlan = (args) => {
    const size = args.size;
    const shots = args.poses.map((pose) => {
      const nominal = nominalCam({ dims: args.grid, az: pose.az, el: pose.el });
      const zoom = 2;
      const offsetU = 0.25;
      return {
        photoId: pose.photoId,
        az: pose.az,
        el: pose.el,
        size,
        cam: {
          cx: nominal.cx + nominal.u_axis[0] * offsetU,
          cy: nominal.cy + nominal.u_axis[1] * offsetU,
          cz: nominal.cz + nominal.u_axis[2] * offsetU,
          hw: nominal.hw / zoom,
          hh: nominal.hw / zoom,
          dir: [...nominal.dir],
          u_axis: [...nominal.u_axis],
          v_axis: [...nominal.v_axis],
        },
        zoom,
        coveredIds: args.candidates.map((c) => c.id),
      };
    });
    return { shots, diagnostics: { applicable: true, cost: 'fixture', uncovered: [] } };
  };

  const deps = {
    diagnoseSample: async () => {
      calls.push({ name: 'diagnose' });
      return {
        visualHull: {
          enabled: true, degraded: false, model: base, grid, voxelCount: 1,
          dimsSource: 'declared', strategyUsed: 'fixture',
        },
      };
    },
    readTruth: () => { calls.push({ name: 'readTruth' }); return truth; },
    freezeRoundPool: (args) => {
      freezeCalls++;
      calls.push({ name: 'freeze' });
      if (args.model !== base) throw new Error('fixture: freeze 收到不同模型');
      scoreRoundEvidence = args.scoreRoundEvidence;
      estimateRoundColors = args.estimateRoundColors;
      assembleOn = assemble;
      const original = assemble(grid);
      return {
        candidates: original.candidates,
        replay: (obsGrid) => {
          calls.push({ name: 'replay', grid: obsGrid });
          replayGrids.push(obsGrid);
          return assembleOn(obsGrid);
        },
      };
    },
    planRoundRetakes: (args) => {
      calls.push({ name: 'plan' });
      plannerArgs.push(args);
      return planOf(args);
    },
    planRoundCloseups: (args) => {
      calls.push({ name: 'closeupPlan' });
      closeupPlannerArgs.push(args);
      return (closeupPlan ?? defaultCloseupPlan)(args);
    },
    scoreRoundEvidence: scoreBase,
    estimateRoundColors: colorsBase,
    scoreRoundInternal: scoreInternal,
    estimateRoundMaterialColors: colorsMaterial,
    renderRetakeViews: async (args) => {
      calls.push({ name: `render:wide` });
      renderArgs.push({ kind: 'wide', size: args.size, poses: args.poses.map((p) => p.photoId), modelIsTruth: args.model === truth, keys: Object.keys(args).sort() });
      if (wideRender) return wideRender(args);
      return args.poses.map((pose) => ({
        photoId: pose.photoId, az: pose.az, el: pose.el, roll: 0,
        w: args.size, h: args.size, cam: { ...nominalCam({ dims: args.dims, az: pose.az, el: pose.el }) },
        mask: new Uint8Array(args.size * args.size).fill(1),
        colorImg: new Uint8Array(3 * args.size * args.size).fill(128),
        method: 'fixture-wide',
      }));
    },
    renderRoundCloseups: async (args) => {
      calls.push({ name: 'render:closeup' });
      renderArgs.push({ kind: 'closeup', size: args.dims ? null : null, shotKeys: args.shots.map((s) => Object.keys(s).sort()), modelIsTruth: args.model === truth, keys: Object.keys(args).sort() });
      if (closeupRender) return closeupRender(args);
      return args.shots.map((shot) => ({
        photoId: shot.photoId,
        az: shot.az,
        el: shot.el,
        roll: 0,
        w: 1280,
        h: 1280,
        cam: { ...shot.cam },
        zoom: shot.zoom,
        closeup: true,
        alignMode: 'ndc',
        uniform: null,
        mask: new Uint8Array(1280 * 1280).fill(1),
        colorImg: new Uint8Array(3 * 1280 * 1280).fill(200),
        method: 'fixture-closeup',
      }));
    },
    makeRetakeCamera: ({ dims, az, el }) => nominalCam({ dims, az, el }),
    compareLocalParts,
    evaluateAgainstGroundTruth,
  };
  return { deps, calls, replayGrids, plannerArgs, closeupPlannerArgs, renderArgs, base, grid, truth, defs, get freezeCalls() { return freezeCalls; } };
}

async function runCase(opts = {}) {
  const f = fixture(opts);
  const spec = specOf();
  const report = await runRoundCloseupsEval({ specs: [spec], catalog: CATALOG, deps: f.deps });
  return { ...f, report, sample: report.samples[spec.id] };
}

const countOf = (list, name) => list.filter((c) => c.name === name).length;

// ─────────────────────────────────────────────────────────────────────────────
// 1) 依赖顺序与一次冻结
// ─────────────────────────────────────────────────────────────────────────────

test('23-E 顺序：诊断/冻结/规划/特写规划/渲染/复放各一次，评分在全部决策之后', async () => {
  const f = await runCase();
  const s = f.sample;
  assert.equal(s.ok, true, s.error);
  const order = s.order;
  const at = (x) => order.indexOf(x);
  assert.equal(countOf(f.calls, 'diagnose'), 1, '诊断只做一次');
  assert.equal(f.freezeCalls, 1, '候选冻结只做一次（不重复生成池）');
  assert.equal(countOf(f.calls, 'plan'), 1, '22-A 规划只做一次');
  assert.equal(countOf(f.calls, 'closeupPlan'), 1, '23-A 特写规划只做一次');
  assert.equal(countOf(f.calls, 'render:wide'), 1, '全景渲染一次');
  assert.equal(countOf(f.calls, 'render:closeup'), 1, '特写渲染一次');
  assert.ok(at('diagnose') < at('freeze'));
  assert.ok(at('freeze') < at('plan'));
  assert.ok(at('plan') < at('closeupPlan'));
  assert.ok(at('readTruth:render') < at('render:wide'));
  assert.ok(at('render:wide') < at('render:closeup'));
  const lastReplay = Math.max(...CONFIG_KEYS.map((k) => at(`replay:${k}`)));
  assert.ok(at('render:closeup') < lastReplay, '复放必须在渲染之后');
  for (const key of CONFIG_KEYS) {
    assert.ok(at(`score:${key}`) > lastReplay, `${key} 的评分必须在全部决策冻结之后`);
    assert.ok(at(`frozen:${key}`) > lastReplay, `${key} 只能用已冻结的决策`);
  }
  assert.equal(f.replayGrids.length, CONFIG_KEYS.length, '五个配置各复放一次');
});

// ─────────────────────────────────────────────────────────────────────────────
// 2) 真值隔离：规划/决策/渲染的入参
// ─────────────────────────────────────────────────────────────────────────────

test('23-E 隔离：规划与特写规划入参只含白名单，渲染的 model 就是参考件，shots 不带 coveredIds', async () => {
  const f = await runCase();
  assert.equal(f.sample.ok, true, f.sample.error);
  const pa = f.plannerArgs[0];
  assert.deepEqual(Object.keys(pa).sort(), ['candidates', 'catalog', 'grid', 'model']);
  assert.equal(pa.model === f.truth, false, '22-A 规划不得收到参考模型');
  for (const cand of pa.candidates) {
    assert.equal(cand.kind, 'round');
    assert.equal(cand.physical.valid, true);
    assert.deepEqual(Object.keys(cand).sort(), ['addedIds', 'id', 'kind', 'model', 'physical', 'removedIds']);
  }
  const ca = f.closeupPlannerArgs[0];
  assert.deepEqual(Object.keys(ca).sort(), ['candidates', 'catalog', 'grid', 'model', 'poses', 'size']);
  assert.equal(ca.model === f.truth, false, '23-A 不得收到参考模型');
  assert.equal(ca.size, CLOSEUP_SIZE);
  assert.deepEqual(ca.poses.map((p) => p.photoId), PLANNED_POSES.map((p) => p.photoId));

  const wide = f.renderArgs.find((r) => r.kind === 'wide');
  const closeup = f.renderArgs.find((r) => r.kind === 'closeup');
  assert.deepEqual(wide.keys, ['catalog', 'dims', 'makeRetakeCamera', 'model', 'poses', 'size']);
  assert.equal(wide.modelIsTruth, true, '全景隔离渲染必须以参考模型为唯一场景');
  assert.deepEqual(closeup.keys, ['catalog', 'dims', 'model', 'shots']);
  assert.equal(closeup.modelIsTruth, true, '特写隔离渲染必须以参考模型为唯一场景');
  for (const keys of closeup.shotKeys) assert.deepEqual(keys, ['az', 'cam', 'el', 'photoId', 'size', 'zoom']);
  // 复放只收到观测网格。
  for (const g of f.replayGrids) assert.notEqual(g, f.truth);
});

// ─────────────────────────────────────────────────────────────────────────────
// 3) 按观测网格归因（WeakMap）：五配置分组正确、内部与风险组用同一批像素
// ─────────────────────────────────────────────────────────────────────────────

test('23-E 归因：base 证据只用于 original/wide/closeup，内部证据用于 internal/guarded，23-C 只用于 guarded', async () => {
  const f = await runCase();
  assert.equal(f.sample.ok, true, f.sample.error);
  const gridOf = (name) => new Set(f.calls.filter((c) => c.name === name).map((c) => c.grid));
  const original = f.grid;
  const wide = f.replayGrids[1];
  const closeup = f.replayGrids[2];
  const internal = f.replayGrids[3];
  const guarded = f.replayGrids[4];
  assert.notEqual(wide, original);
  assert.notEqual(closeup, wide);
  assert.notEqual(internal, closeup, '内部组必须是独立派生网格对象');
  assert.notEqual(guarded, internal, '风险组必须是独立派生网格对象');

  // base 证据：original / wide / closeup 各自的网格都被调到（冻结时也算 original）。
  const baseEvidenceGrids = gridOf('base-evidence');
  for (const g of [original, wide, closeup]) assert.ok(baseEvidenceGrids.has(g), 'base 证据应覆盖 original/wide/closeup');
  assert.equal(baseEvidenceGrids.has(internal), false, 'base 证据不得用于内部组');
  assert.equal(baseEvidenceGrids.has(guarded), false, 'base 证据不得用于风险组');

  const internalEvidenceGrids = gridOf('internal-evidence');
  assert.ok(internalEvidenceGrids.has(internal));
  assert.ok(internalEvidenceGrids.has(guarded));
  assert.equal(internalEvidenceGrids.has(closeup), false);

  const materialGrids = gridOf('material-colors');
  assert.equal(materialGrids.size, 1, '23-C 只用于风险组');
  assert.ok(materialGrids.has(guarded));

  // 内部与风险组使用与 closeup 相同的像素（同一 mask / colorImg 引用）。
  const closeupViews = closeup.colorViews;
  for (const g of [internal, guarded]) {
    const views = g.colorViews;
    assert.equal(views.length, closeupViews.length);
    for (let i = 0; i < views.length; i++) {
      assert.equal(views[i].photoId, closeupViews[i].photoId);
      assert.equal(views[i].mask, closeupViews[i].mask, '内部/风险组必须复用特写像素（同一缓冲）');
      assert.equal(views[i].colorImg, closeupViews[i].colorImg);
    }
  }
  // 同池：五个配置的候选 id 完全一致。
  const poolIds = JSON.stringify(f.sample.configs.original.rows.map((r) => r.id));
  for (const key of CONFIG_KEYS) assert.equal(JSON.stringify(f.sample.configs[key].rows.map((r) => r.id)), poolIds, `${key} 必须同池同序`);
});

test('23-E 相机：计划/渲染的 hw、zoom、中心、方向逐张一致，特写与全景同机位同方向', async () => {
  const f = await runCase();
  const s = f.sample;
  assert.equal(s.ok, true, s.error);
  assert.equal(s.shots.length, 3);
  for (const [i, shot] of s.shots.entries()) {
    const detail = s.views.closeup[i];
    assert.equal(detail.photoId, shot.photoId);
    assert.ok(Math.abs(detail.hw * detail.zoom - detail.nominalHw) < 1e-6, 'zoom 必须等于名义全景半幅/特写半幅');
    assert.equal(detail.measured.w, CLOSEUP_SIZE);
    assert.equal(detail.measured.h, CLOSEUP_SIZE);
    assert.equal(detail.measured.wideW, CLOSEUP_SIZE);
    assert.ok(detail.measured.foreground > 0, '实测前景占比必须来自真实掩膜');
    assert.deepEqual(shot.cam.dir.map((v) => Math.round(v * 1e6) / 1e6), dirOf(shot.az, shot.el).map((v) => Math.round(v * 1e6) / 1e6));
  }
  // 全景与特写方向一致（同一机位）。
  const wideDirs = s.views.wide.map((v) => v.dir);
  for (const [i, shot] of s.shots.entries()) {
    for (let k = 0; k < 3; k++) assert.ok(Math.abs(wideDirs[i][k] - shot.cam.dir[k]) < 1e-6);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// 4) 无候选：只跑 original，其余四配置显式 null
// ─────────────────────────────────────────────────────────────────────────────

test('23-E 无有效圆板：只跑 original，四配置 null、shots 为空、plan 标记不适用', async () => {
  const f = await runCase({ candidates: (base) => [roundCandidateDef(base, { physicalValid: false }), oldWinnerDef(base)] });
  const s = f.sample;
  assert.equal(s.ok, true, s.error);
  assert.equal(s.applicability.applicable, false);
  assert.deepEqual(s.shots, []);
  assert.equal(s.configs.original.ok, true);
  for (const key of CLOSEUP_CONFIG_KEYS) assert.equal(s.configs[key], null, `${key} 必须显式 null`);
  assert.equal(countOf(f.calls, 'plan'), 0, '没有目标时跳过 22-A');
  assert.equal(countOf(f.calls, 'closeupPlan'), 0, '没有目标时跳过 23-A');
  assert.equal(countOf(f.calls, 'render:closeup'), 0, '没有目标时不渲染');
  assert.equal(f.replayGrids.length, 1, '只复放 original');
});

// ─────────────────────────────────────────────────────────────────────────────
// 5) 计划 / 渲染错误必须显式失败
// ─────────────────────────────────────────────────────────────────────────────

test('23-E 错误机位：23-A 换了方向 / photoId 错位 / zoom=1 → 样本失败', async () => {
  const shifted = await runCase({
    closeupPlan: (args) => ({
      shots: args.poses.map((pose) => {
        const nominal = nominalCam({ dims: args.grid, az: pose.az, el: pose.el });
        return {
          photoId: pose.photoId, az: pose.az + 10, el: pose.el, size: args.size,
          cam: { ...nominal, hw: nominal.hw / 2, hh: nominal.hw / 2 }, zoom: 2, coveredIds: [],
        };
      }),
      diagnostics: { applicable: true },
    }),
  });
  assert.equal(shifted.sample.ok, false);
  assert.ok(/不一致|换了方向|az\/el/.test(shifted.sample.error), shifted.sample.error);

  const swapped = await runCase({
    closeupPlan: (args) => {
      const reordered = [args.poses[1], args.poses[0], args.poses[2]];
      return {
        shots: reordered.map((pose) => {
          const n = nominalCam({ dims: args.grid, az: pose.az, el: pose.el });
          return {
            photoId: pose.photoId, az: pose.az, el: pose.el, size: args.size,
            cam: { ...n, hw: n.hw / 2, hh: n.hw / 2 }, zoom: 2, coveredIds: [],
          };
        }),
        diagnostics: { applicable: true },
      };
    },
  });
  assert.equal(swapped.sample.ok, false);
  assert.ok(/错位|不同序/.test(swapped.sample.error), swapped.sample.error);

  const noZoom = await runCase({
    closeupPlan: (args) => ({
      shots: args.poses.map((pose) => {
        const n = nominalCam({ dims: args.grid, az: pose.az, el: pose.el });
        return { photoId: pose.photoId, az: pose.az, el: pose.el, size: args.size, cam: { ...n }, zoom: 1, coveredIds: [] };
      }),
      diagnostics: { applicable: true },
    }),
  });
  assert.equal(noZoom.sample.ok, false);
  assert.ok(/zoom/.test(noZoom.sample.error), noZoom.sample.error);
});

test('23-E 未按计划渲染：像素不对 / 相机不同 / 缺 closeup 标记 → 样本失败', async () => {
  const wrongSize = await runCase({
    closeupRender: () => [],
  });
  assert.equal(wrongSize.sample.ok, false);
  assert.ok(/张|不符/.test(wrongSize.sample.error), wrongSize.sample.error);

  const wrongPixels = await runCase({
    closeupRender: (args) => args.shots.map((shot) => ({
      photoId: shot.photoId, w: 640, h: 640, cam: { ...shot.cam }, zoom: shot.zoom,
      closeup: true, alignMode: 'ndc', uniform: null,
      mask: new Uint8Array(640 * 640).fill(1), colorImg: new Uint8Array(3 * 640 * 640), method: 'fixture',
    })),
  });
  assert.equal(wrongPixels.sample.ok, false);
  assert.ok(/1280|像素/.test(wrongPixels.sample.error), wrongPixels.sample.error);

  const wrongCam = await runCase({
    closeupRender: (args) => args.shots.map((shot) => ({
      photoId: shot.photoId, w: 1280, h: 1280,
      cam: { ...shot.cam, dir: [0, 1, 0], hw: shot.cam.hw + 1, hh: shot.cam.hh + 1 },
      zoom: shot.zoom, closeup: true, alignMode: 'ndc', uniform: null,
      mask: new Uint8Array(1280 * 1280).fill(1), colorImg: new Uint8Array(3 * 1280 * 1280), method: 'fixture',
    })),
  });
  assert.equal(wrongCam.sample.ok, false);
  assert.ok(/方向|hw|中心|像素尺度/.test(wrongCam.sample.error), wrongCam.sample.error);

  const noFlag = await runCase({
    closeupRender: (args) => args.shots.map((shot) => ({
      photoId: shot.photoId, w: 1280, h: 1280, cam: { ...shot.cam }, zoom: shot.zoom,
      alignMode: 'ndc', uniform: null,
      mask: new Uint8Array(1280 * 1280).fill(1), colorImg: new Uint8Array(3 * 1280 * 1280), method: 'fixture',
    })),
  });
  assert.equal(noFlag.sample.ok, false);
  assert.ok(/closeup=true/.test(noFlag.sample.error), noFlag.sample.error);
});

test('23-E 漂移 / 错回包 / 不同池 → 样本失败', async () => {
  const drifted = await runCase({
    drift: (obsGrid, rows) => {
      if (obsGrid.colorViews.length <= ORIGINAL_VIEWS.length) return;
      const row = rows.find((r) => r.kind !== 'round');
      if (row) row.evidence = { supported: true, score: 0.5, reason: 'drifted', evidence: [] };
    },
  });
  assert.equal(drifted.sample.ok, false);
  assert.ok(/漂移/.test(drifted.sample.error), drifted.sample.error);

  const errors = await runCase({ replayErrors: ['fixture: 依赖回包缺字段'] });
  assert.equal(errors.sample.ok, false);
  assert.ok(/errors/.test(errors.sample.error), errors.sample.error);

  // 只在非原图网格上换顺序：冻结池本身保持原序，复放才漂。
  const shuffled = await runCase({
    replayPool: (rows, obsGrid) => (obsGrid.colorViews.length > ORIGINAL_VIEWS.length ? [...rows].reverse() : rows),
  });
  assert.equal(shuffled.sample.ok, false);
  assert.ok(/漂移|候选池|顺序/.test(shuffled.sample.error), shuffled.sample.error);
});

test('23-E 预算：原视角 6 + 三张 = 9 超过 8 → 样本失败', async () => {
  const six = [
    ['front', [0, 0, 1]], ['side', [1, 0, 0]], ['back', [0, 0, -1]],
    ['top', [0, 1, 0]], ['diag', [0.7, 0, 0.7]], ['diag2', [-0.7, 0, 0.7]],
  ];
  const f = await runCase({ views: six });
  assert.equal(f.sample.ok, false);
  assert.ok(/超过 8|上限/.test(f.sample.error), f.sample.error);
});

// ─────────────────────────────────────────────────────────────────────────────
// 6) 不采纳收益 / 零增益 / 风险降级
// ─────────────────────────────────────────────────────────────────────────────

test('23-E 不采纳收益：真值没有圆板时 closeup 采纳净负，guarded 退回普通候选净 0', async () => {
  // 23-C 把所有 8 颗都判成材质风险 → guarded 不再满足 21-C 采纳门槛，只能弃权。
  const f = await runCase({ truth: baselineModel(), demoteIds: [...ROUND_IDS] });
  const s = f.sample;
  assert.equal(s.ok, true, s.error);
  assert.ok(s.configs.closeup.selectedId, 'closeup 应采纳圆板候选');
  assert.equal(s.configs.closeup.selectedNet, -1, `closeup 净增应为 -1（收到 ${s.configs.closeup.selectedNet}）`);
  assert.equal(s.configs.guarded.selectedId, 'c-old', 'guarded 应退回普通候选');
  assert.equal(s.configs.guarded.selectedNet, 0);
  const pair = f.report.summary.pairs.closeupVsGuarded;
  assert.equal(pair.paired, 1);
  assert.equal(pair.selectedNetDeltaSum, 1, 'guarded 相对 closeup 应净增 +1');
});

test('23-E 零增益：真值就是圆板时，五配置选中同一候选、配对差为 0', async () => {
  const f = await runCase();
  const s = f.sample;
  assert.equal(s.ok, true, s.error);
  const chosen = s.configs.original.selectedId;
  assert.equal(chosen, 'c-round');
  for (const key of CONFIG_KEYS) {
    assert.equal(s.configs[key].selectedId, chosen, `${key} 应选中同一候选`);
    assert.equal(s.configs[key].selectedNet, s.configs.original.selectedNet);
    for (const metric of ['partOnly', 'partColor', 'connection', 'position']) {
      assert.equal(s.configs[key].selectedMetrics[metric], s.configs.original.selectedMetrics[metric]);
    }
  }
  for (const name of ['originalVsCloseup', 'wideVsCloseup', 'closeupVsInternal', 'closeupVsGuarded']) {
    const pair = f.report.summary.pairs[name];
    assert.equal(pair.paired, 1, `${name} 应有配对`);
    assert.equal(pair.selectedNetDeltaSum, 0, `${name} 净增差应为 0`);
  }
  assert.equal(s.risk.demoted, 0, '没有降级时风险量必须为 0');
});

test('23-E 风险降级：命中真值拆正确/错误/不可核实，且不得改色号', async () => {
  // r0 真值色 1（建议 4 → 降级是对的），r1 真值色 4（建议 4 → 降级误伤），r2 不在真值里（不可核实）。
  const truth = truthModel({ roundColors: [1, 4, null, 4, 4, 4, 4, 4] });
  const f = await runCase({ truth, demoteIds: ['r0', 'r1', 'r2'] });
  const s = f.sample;
  assert.equal(s.ok, true, s.error);
  assert.equal(s.risk.demoted, 3, '三个件应被降级');
  assert.equal(s.risk.wrong, 1, 'r0 建议错 → 成功拦截');
  assert.equal(s.risk.correct, 1, 'r1 建议对 → 被误伤');
  assert.equal(s.risk.unverifiable, 1, 'r2 无几何命中 → 不可核实');
  assert.equal(s.risk.wrongDetails.length, 1);
  assert.equal(s.risk.wrongDetails[0].partId, 'r0');
  // 降级件保留原建议色（不得改色号）。
  for (const entry of s.risk.wrongDetails) assert.equal(entry.suggested, 4);
  // guarded 因为不是所有颜色受支持，圆板候选不再 eligible（21-C 采纳门槛保留），只能退回净增 0。
  assert.notEqual(s.configs.guarded.selectedId, 'c-round');
  assert.equal(s.configs.guarded.selectedNet, 0);
  assert.ok(s.configs.closeup.selectedId === 'c-round', 'closeup 仍应采纳');
});

// ─────────────────────────────────────────────────────────────────────────────
// 7) 报告：结构 / 分母 null / 无重对象 / 落盘
// ─────────────────────────────────────────────────────────────────────────────

test('23-E 报告：JSON 与 Markdown 覆盖配对、覆盖率、内部证据、颜色与风险，分母空记 null', async () => {
  const f = await runCase();
  const report = f.report;
  assert.equal(report.schema, 'brickkit-phase23-round-closeups-eval/1');
  assert.deepEqual(Object.keys(report.samples), ['fixture']);
  const s = report.samples.fixture;
  for (const key of CONFIG_KEYS) assert.ok(s.configs[key], `${key} 配置必须存在`);
  assert.ok(Array.isArray(s.configs.closeup.rows) && s.configs.closeup.rows.length > 0, '必须保留完整 rows');
  assert.ok(Array.isArray(s.views.original) && s.views.original.length > 0);
  assert.ok(Array.isArray(s.views.closeup) && s.views.closeup.length === 3, '逐视角细节必须保留');
  assert.equal(s.coverage.validRounds, 1);
  assert.equal(s.coverage.coveredAny, 1);

  // 无有效圆板的样本：分母为 0 时覆盖率必须 null，而不是 0。
  const empty = await runCase({ candidates: (base) => [oldWinnerDef(base)] });
  const es = empty.report.samples.fixture;
  assert.equal(es.coverage.validRounds, 0);
  assert.equal(es.report, undefined);
  assert.equal(empty.report.summary.coverage.coverageAny, null);
  assert.equal(empty.report.summary.configs.closeup.samples, 0);
  assert.equal(empty.report.summary.configs.closeup.color.coverage, null);

  const md = formatRoundCloseupMarkdown(report);
  for (const needle of [
    '每配置汇总', '配对比较', '有效圆板整组入镜', '外形 / 内部', '颜色建议', '材质风险降级', '逐视角细节', '离线口径与限制',
  ]) assert.ok(md.includes(needle), `Markdown 缺少章节：${needle}`);
  assert.ok(md.includes('null（分母 0）') || md.includes('null'), '分母空必须写 null');
  // 视角 / 候选两种单位必须在 Markdown 与 JSON 里都标明。
  for (const needle of ['内部观测视角', '内部实测视角', '内部确证视角', '内部反证视角', '内部实测候选(≥1)', '内部两非共线实测候选']) {
    assert.ok(md.includes(needle), `Markdown 缺少单位列：${needle}`);
  }
  assert.ok(md.includes('两种单位不得相加或互相代替'), 'Markdown 缺少单位说明');
  assert.equal(report.summary.units.evidence.internalObserved, 'views');
  assert.equal(report.summary.units.evidence.internalMeasured, 'views');
  assert.equal(report.summary.units.evidence.internalConclusive, 'views');
  assert.equal(report.summary.units.evidence.internalContra, 'views');
  assert.equal(report.summary.units.evidence.internalMeasuredCandidates, 'candidates');
  assert.equal(report.summary.units.evidence.internalMeasuredTwoViews, 'candidates');
  // 夹具里的 21-A/23-B 都给出真实特写：占位不出现，但字段必须存在且为非负整数。
  const ev = report.summary.configs.internal.evidence;
  for (const key of ['internalObserved', 'internalMeasured', 'internalConclusive', 'internalContra', 'internalMeasuredCandidates', 'internalMeasuredTwoViews']) {
    assert.ok(Number.isSafeInteger(ev[key]) && ev[key] >= 0, `汇总缺少整数证据计数 ${key}`);
  }
  assert.equal(ev.internalMeasuredCandidates >= ev.internalMeasuredTwoViews, true, '两非共线实测候选不得多于实测候选');
  const stdout = formatStdoutSummary(report);
  assert.ok(stdout.includes('Phase 23-E'));
  // 报告不得携带完整模型 / 网格 / 像素缓冲。
  const text = JSON.stringify(report);
  assert.equal(text.includes('"colorImg"'), false, 'JSON 不得包含像素缓冲');
  assert.equal(text.includes('"mask"'), false, 'JSON 不得包含掩膜缓冲');
});

test('23-E 落盘：writeReportFiles 只写指定文件', async () => {
  const f = await runCase();
  const jsonPath = path.join('out/phase23/e', 'tmp-round-closeups.json');
  const mdPath = path.join('out/phase23/e', 'tmp-round-closeups.md');
  try {
    const written = writeReportFiles(f.report, { json: jsonPath, md: mdPath, rootDir: ROOT });
    assert.equal(written.length, 2);
    const parsed = JSON.parse(fs.readFileSync(path.join(ROOT, jsonPath), 'utf8'));
    assert.equal(parsed.schema, 'brickkit-phase23-round-closeups-eval/1');
    assert.ok(fs.readFileSync(path.join(ROOT, mdPath), 'utf8').includes('Phase 23-E'));
  } finally {
    fs.rmSync(path.join(ROOT, jsonPath), { force: true });
    fs.rmSync(path.join(ROOT, mdPath), { force: true });
    if (!fs.readdirSync(TMP_DIR).length) fs.rmdirSync(TMP_DIR);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// 8) 校验器与统计函数的单元测试
// ─────────────────────────────────────────────────────────────────────────────

test('23-E 校验器：特写规划必须 hw=hh、zoom>1、中心只在 u/v 平面平移', () => {
  const grid = makeGrid(baselineModel());
  const poses = PLANNED_POSES;
  const nominalCamera = ({ az, el }) => nominalCam({ dims: dimsOf(), az, el });
  const shot = (pose, mutate = (s) => s) => {
    const n = nominalCam({ dims: dimsOf(), az: pose.az, el: pose.el });
    return mutate({
      photoId: pose.photoId, az: pose.az, el: pose.el, size: CLOSEUP_SIZE,
      cam: { ...n, hw: n.hw / 2, hh: n.hw / 2 }, zoom: 2, coveredIds: [],
    });
  };
  const ok = { shots: poses.map((p) => shot(p)), diagnostics: { applicable: true } };
  const out = validateCloseupPlan(ok, { grid, poses, size: CLOSEUP_SIZE, candidates: [], nominalCamera });
  assert.equal(out.shots.length, 3);

  const offAxis = {
    shots: poses.map((p) => shot(p, (s) => ({ ...s, cam: { ...s.cam, cx: s.cam.cx + s.cam.dir[0] * 0.5, cy: s.cam.cy + s.cam.dir[1] * 0.5, cz: s.cam.cz + s.cam.dir[2] * 0.5 } }))),
    diagnostics: {},
  };
  assert.throws(() => validateCloseupPlan(offAxis, { grid, poses, size: CLOSEUP_SIZE, candidates: [], nominalCamera }), /u\/v 平面/);

  const badHw = { shots: poses.map((p) => shot(p, (s) => ({ ...s, cam: { ...s.cam, hh: s.cam.hh * 2 }, zoom: 2 }))), diagnostics: {} };
  assert.throws(() => validateCloseupPlan(badHw, { grid, poses, size: CLOSEUP_SIZE, candidates: [], nominalCamera }), /hw|hh|zoom/);

  const mixedCover = { shots: poses.map((p) => shot(p, (s) => ({ ...s, coveredIds: ['nope'] }))), diagnostics: {} };
  assert.throws(() => validateCloseupPlan(mixedCover, { grid, poses, size: CLOSEUP_SIZE, candidates: [], nominalCamera }), /物理有效 round/);
});

test('23-E 校验器：全景与特写必须同机位同方向', () => {
  const shots = PLANNED_POSES.map((p) => ({ photoId: p.photoId, az: p.az, el: p.el, size: CLOSEUP_SIZE, zoom: 2, cam: { dir: dirOf(p.az, p.el) }, coveredIds: [] }));
  const wide = PLANNED_POSES.map((p) => ({ photoId: p.photoId, cam: { dir: dirOf(p.az, p.el) } }));
  assert.equal(assertSamePosesWideVsCloseup(wide, shots, 'fixture'), true);
  assert.throws(() => assertSamePosesWideVsCloseup(wide.slice(0, 2), shots, 'fixture'), /数量不同/);
  const flipped = wide.map((v, i) => (i === 0 ? { ...v, cam: { dir: [0, 1, 0] } } : v));
  assert.throws(() => assertSamePosesWideVsCloseup(flipped, shots, 'fixture'), /方向不一致/);
});

test('23-E 校验器：特写渲染必须 1280、带 closeup/ndc/null、无标签', () => {
  const shots = PLANNED_POSES.map((p) => {
    const n = nominalCam({ dims: dimsOf(), az: p.az, el: p.el });
    return { photoId: p.photoId, az: p.az, el: p.el, size: CLOSEUP_SIZE, zoom: 2, cam: { ...n, hw: n.hw / 2, hh: n.hw / 2 }, coveredIds: [] };
  });
  const good = shots.map((s) => ({
    photoId: s.photoId, w: 1280, h: 1280, cam: { ...s.cam }, zoom: s.zoom,
    closeup: true, alignMode: 'ndc', uniform: null,
    mask: new Uint8Array(1280 * 1280).fill(1), colorImg: new Uint8Array(3 * 1280 * 1280).fill(9), method: 'm',
  }));
  assert.equal(validateCloseupRenderedViews(good, { shots, size: CLOSEUP_SIZE, context: 'x' }).length, 3);
  const labelled = good.map((v, i) => (i === 0 ? { ...v, labels: [1] } : v));
  assert.throws(() => validateCloseupRenderedViews(labelled, { shots, size: CLOSEUP_SIZE, context: 'x' }), /无标签|夹带/);
  const uniformObj = good.map((v, i) => (i === 0 ? { ...v, uniform: { a: 1 } } : v));
  assert.throws(() => validateCloseupRenderedViews(uniformObj, { shots, size: CLOSEUP_SIZE, context: 'x' }), /uniform/);
});

test('23-E 统计：风险降级同池缺件必须显式失败，证据统计只计物理有效 round', () => {
  const decision = (ids, colors) => ({
    selectedId: null,
    stats: { attempted: 1, valid: 1, ordinary: 0, repair: 1, errors: [] },
    candidates: [{ id: 'c1', kind: 'round', physical: { valid: true }, addedIds: ids, colors: { parts: colors } }],
  });
  const closeup = decision(['r0'], [{ id: 'r0', color: 4, supported: true, confidence: 0.9, reason: '', evidence: [] }]);
  const guarded = decision(['r0'], [{ id: 'r0', color: 4, supported: false, confidence: 0.9, reason: '', evidence: [], transparentAmbiguity: true }]);
  const rows = [{ id: 'c1', kind: 'round', physicalValid: true, parts: { added: [{ id: 'r0', truthId: 't0' }] } }];
  const truth = { parts: [{ id: 't0', color: 4 }] };
  const out = riskDemotionStats({ closeupDecision: closeup, guardedDecision: guarded, guardedRows: rows, truth, context: 'x' });
  assert.equal(out.demoted, 1);
  assert.equal(out.correct, 1);
  assert.equal(out.wrong, 0);

  const broken = { ...decision([], []), candidates: [] };
  assert.throws(() => riskDemotionStats({ closeupDecision: closeup, guardedDecision: broken, guardedRows: rows, truth, context: 'x' }), /缺少候选/);

  const missingPart = decision(['r0'], []);
  assert.throws(() => riskDemotionStats({ closeupDecision: closeup, guardedDecision: missingPart, guardedRows: rows, truth, context: 'x' }), /颜色行/);

  const result = {
    views: [{ photoId: 'a', dir: [0, 0, 1] }, { photoId: 'b', dir: [1, 0, 0] }],
    rows: [
      { kind: 'round', physicalValid: true, adopted: true, evidence: { supported: true, views: [
        { photoId: 'a', measured: 3, support: 2, state: 'supports', internal: { state: 'supports', measured: 3, support: 2, contra: 0 } },
        { photoId: 'b', measured: 3, support: 2, state: 'weak', internal: { state: 'weak', measured: 3, support: 0, contra: 1 } },
      ] }, parts: { netMatches: 2 } },
      { kind: 'round', physicalValid: false, adopted: false, evidence: { supported: false, views: [] }, parts: { netMatches: 0 } },
      { kind: 'ordinary', physicalValid: true, adopted: false, evidence: { supported: false, views: [] }, parts: { netMatches: 0 } },
    ],
  };
  const stats = evidenceStatsOf(result);
  assert.equal(stats.roundRows, 2);
  assert.equal(stats.roundValid, 1);
  assert.equal(stats.roundSupported, 1);
  assert.equal(stats.roundMeasured, 1);
  assert.equal(stats.roundMeasuredTwoViews, 1);
  // 视角单位：两个真实特写都观测且都实测；只有 state=supports 计确证（weak 即使 contra>0 也不算反证）。
  assert.equal(stats.internalObserved, 2);
  assert.equal(stats.internalMeasured, 2);
  assert.equal(stats.internalConclusive, 1);
  assert.equal(stats.internalContra, 0);
  // 候选单位：该候选有两次非共线内部实测。
  assert.equal(stats.internalMeasuredCandidates, 1);
  assert.equal(stats.internalMeasuredTwoViews, 1);
  assert.equal(stats.roundAdopted, 1);
  assert.equal(stats.roundNetPositiveSupported, 1);
});

test('23-E 内部证据单位：原图占位/单视角弱读不算确证，视角与候选分列', () => {
  const DIRS = { front: [0, 0, 1], side: [1, 0, 0], top: [0, 1, 0] };
  const views = Object.entries(DIRS).map(([photoId, dir]) => ({ photoId, dir }));
  const placeholder = (photoId, measured = 3) => ({
    photoId, measured, state: 'weak', support: 0, contra: 0,
    internal: { closeup: false, state: 'unusable', reason: 'not-closeup', measured: 0, support: 0, contra: 0 },
  });
  const weak = (photoId, measured = 4) => ({
    photoId, measured, state: 'weak', support: 0, contra: 0,
    internal: { state: 'weak', reason: 'arc-incomplete', measured, support: 2, contra: 0 },
  });
  const supports = (photoId, measured = 5) => ({
    photoId, measured, state: 'supports', support: 3, contra: 0,
    internal: { state: 'supports', reason: 'internal-supported', measured, support: 3, contra: 0 },
  });
  const contradicts = (photoId, measured = 4) => ({
    photoId, measured, state: 'contradicts', support: 0, contra: 2,
    internal: { state: 'contradicts', reason: 'surface-continues-past-rim', measured, support: 0, contra: 2 },
  });
  const rowOf = (id, list) => ({
    kind: 'round', physicalValid: true, adopted: false,
    evidence: { supported: false, views: list }, parts: { netMatches: 0 },
  });
  const result = {
    views,
    rows: [
      // ① 只有原图占位 + 一条真实特写弱读（单视角）：占位不进分母，弱读不算确证。
      rowOf('c1', [placeholder('front'), placeholder('side'), weak('top')]),
      // ② 两次非共线弱读：都算实测，仍不算确证。
      rowOf('c2', [weak('front'), weak('side')]),
      // ③ 明确支持 + 明确反证（两非共线）。
      rowOf('c3', [supports('front'), contradicts('side')]),
      // ④ 真实特写但画外 / 不可见：算观测，不算实测。
      rowOf('c4', [{
        photoId: 'front', measured: 0, state: 'weak',
        internal: { state: 'unusable', reason: 'out-of-frame', measured: 0, support: 0, contra: 0 },
      }]),
    ],
  };
  const s = evidenceStatsOf(result);
  assert.equal(s.roundValid, 4);
  // 视角单位。
  assert.equal(s.internalObserved, 6, '四条原图占位必须被排除（观测 1+2+2+1）');
  assert.equal(s.internalMeasured, 5, '只有 measured>0 的视角算实测');
  assert.equal(s.internalConclusive, 1, '只有 state=supports 算确证（弱读的 support>0 不算）');
  assert.equal(s.internalContra, 1, '只有 state=contradicts 算内部强反证');
  // 候选单位。
  assert.equal(s.internalMeasuredCandidates, 3, '至少一次内部实测的候选（c1/c2/c3）');
  assert.equal(s.internalMeasuredTwoViews, 2, '有两次非共线实测的候选（c2/c3）');
  // 单位声明本身。
  assert.equal(EVIDENCE_UNITS.internalConclusive, 'views');
  assert.equal(EVIDENCE_UNITS.internalMeasuredTwoViews, 'candidates');
  assert.equal(EVIDENCE_UNITS.internalMeasuredCandidates, 'candidates');
});

test('23-E 分组一致：internal 与 closeup 颜色一致、internal 与 guarded 几何证据一致', async () => {
  const f = await runCase({ demoteIds: ['r0'] });
  const s = f.sample;
  assert.equal(s.ok, true, s.error);
  const closeupRows = new Map(s.configs.closeup.rows.map((r) => [r.id, r]));
  for (const key of ['internal', 'guarded']) {
    for (const row of s.configs[key].rows) {
      const cup = closeupRows.get(row.id);
      assert.equal(row.kind, cup.kind);
      assert.equal(row.physicalValid, cup.physicalValid);
      assert.deepEqual(row.parts.added.map((a) => a.truthId), cup.parts.added.map((a) => a.truthId), `${key} 不得改几何命中`);
    }
  }
  // internal 的颜色建议必须与 closeup 逐件相同（只有证据换成 23-B）。
  for (const row of s.configs.internal.rows) {
    const cup = closeupRows.get(row.id);
    if (!row.colors) continue;
    assert.deepEqual(row.colors.parts.map((p) => [p.id, p.color, p.supported]), cup.colors.parts.map((p) => [p.id, p.color, p.supported]));
  }
  // guarded 只能压支持，不得改色号。
  const internalByCandidate = new Map(s.configs.internal.rows.map((r) => [r.id, r]));
  for (const row of s.configs.guarded.rows) {
    const before = internalByCandidate.get(row.id);
    if (!row.colors) continue;
    assert.deepEqual(row.colors.parts.map((p) => p.color), before.colors.parts.map((p) => p.color));
    for (const [i, entry] of row.colors.parts.entries()) {
      if (before.colors.parts[i].supported !== true) assert.notEqual(entry.supported, true, '不得升级');
    }
  }
});

test('23-E 分组一致闸门：改色号 / 升级支持 / 改几何证据 → 显式失败', () => {
  const decision = (colors, evidence) => ({
    selectedId: null,
    stats: { attempted: 1, valid: 1, ordinary: 0, repair: 1, errors: [] },
    candidates: [{
      id: 'c1', kind: 'round', source: 'repair', model: { parts: [{ id: 'b', part: '3020', color: 4, at: [0, 0, 0] }] },
      removedIds: [], addedIds: ['r0'], physical: { valid: true, reasons: [] },
      colors: { parts: colors }, evidence,
    }],
  });
  const evidence = { supported: true, score: 0.8, reason: 'ok', evidence: ['a', 'b'], views: [{ photoId: 'a', state: 'supports', measured: 3 }] };
  const entry = (over = {}) => ({ id: 'r0', color: 4, confidence: 0.9, supported: true, reason: 'c', evidence: [], ...over });
  const closeup = decision([entry()], evidence);
  const okInternal = decision([entry()], evidence);
  const okGuarded = decision([entry({ supported: false, transparentAmbiguity: true })], evidence);
  assert.equal(assertCloseupGroupsConsistent({ decisions: { closeup, internal: okInternal, guarded: okGuarded }, context: 'x' }), true);

  const changedColor = decision([entry({ color: 9 })], evidence);
  assert.throws(() => assertCloseupGroupsConsistent({ decisions: { closeup, internal: okInternal, guarded: changedColor }, context: 'x' }), /色号/);

  const upgraded = decision([entry({ supported: true, color: null })], evidence);
  const unsupportedInternal = decision([entry({ supported: false, color: null })], evidence);
  const unsupportedCloseup = decision([entry({ supported: false, color: null })], evidence);
  assert.throws(
    () => assertCloseupGroupsConsistent({ decisions: { closeup: unsupportedCloseup, internal: unsupportedInternal, guarded: upgraded }, context: 'x' }),
    /升级/,
  );

  const driftedEvidence = decision([entry({ supported: false })], { ...evidence, score: 0.1, reason: 'drifted' });
  assert.throws(() => assertCloseupGroupsConsistent({ decisions: { closeup, internal: okInternal, guarded: driftedEvidence }, context: 'x' }), /证据/);

  const internalColorDrift = decision([entry({ color: 7 })], evidence);
  assert.throws(() => assertCloseupGroupsConsistent({ decisions: { closeup, internal: internalColorDrift, guarded: okGuarded }, context: 'x' }), /颜色与 closeup 不一致/);
});

// ─────────────────────────────────────────────────────────────────────────────
// 9) 运行级：模块缺失与未知模型
// ─────────────────────────────────────────────────────────────────────────────

test('23-E 运行级：未知模型报错，模块缺失给 MODULE_MISSING', async () => {
  await assert.rejects(
    () => runRoundCloseupsEval({ models: ['nope'], catalog: CATALOG, deps: fixture().deps }),
    /未知模型/,
  );
  await assert.rejects(
    () => loadCloseupModules({ dir: path.join(ROOT, 'out/phase23/e/definitely-missing') }),
    (err) => err.code === 'MODULE_MISSING' && /缺少 Phase 23 模块/.test(err.message),
  );
  // 缺依赖函数时明确点名。
  const deps = fixture().deps;
  delete deps.renderRoundCloseups;
  await assert.rejects(
    () => runRoundCloseupsEval({ specs: [specOf()], catalog: CATALOG, deps }),
    /renderRoundCloseups/,
  );
  await assert.rejects(
    () => runRoundCloseupsEval({ models: [], catalog: CATALOG, deps: fixture().deps }),
    /空集|至少给一个/,
  );
});

test('23-E CLI 帮助文本与常量契约', async () => {
  assert.equal(CLOSEUP_SIZE, 1280);
  assert.equal(MAX_CLOSEUP_VIEWS, 8);
  assert.deepEqual([...CONFIG_KEYS], ['original', 'wide', 'closeup', 'internal', 'guarded']);
  assert.deepEqual([...CLOSEUP_CONFIG_KEYS], ['wide', 'closeup', 'internal', 'guarded']);
  const mod = await import('../tools/eval-round-closeups.mjs');
  for (const needle of ['--suite', '--models', '--json', '--md']) assert.ok(mod.USAGE.includes(needle), `USAGE 缺少 ${needle}`);
  assert.ok(mod.CLOSEUP_MODULES.length === 6);
});

// evaluateSample 直接调用（不经 runRoundCloseupsEval）也必须工作。
test('23-E evaluateSample 可直接调用并返回同一结构', async () => {
  const f = fixture();
  const sample = await evaluateSample({ spec: specOf(), catalog: CATALOG, d: f.deps });
  assert.equal(sample.ok, true);
  assert.equal(sample.id, 'fixture');
  assert.equal(sample.shots.length, 3);
  assert.equal(sample.coverage.coveredAll, 1);
  assert.deepEqual(sample.order.slice(0, 4), ['diagnose', 'freeze', 'plan', 'closeupPlan']);
});
