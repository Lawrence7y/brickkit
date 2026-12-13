// Phase 24-E：主动特写（联合机位 + 反事实双假设）离线评测 CLI 的夹具测试。
//
// 全部夹具都是本文件注入的合成控制：基线 / 候选 / 参考模型 / 22-A 旧补拍 / 23-A 旧特写 / 24-A 新机位 /
// 21-A/21-B、23-B/23-C、24-B/24-C 证据与颜色 / 23-D 特写渲染 / 24-D 双假设渲染均在进程内构造，
// 零真值文件、零照片文件、零 out 读取。24-A..D 尚未落地也不影响：测试直接注入符合契约的替身，
// 验证的是**顺序、隔离、按网格归因、同像素分组、相机对齐、错误口径与统计分母**，不是圆板检测或
// 颜色准确率。评分侧（`compareLocalParts` / `evaluateAgainstGroundTruth` / `runSample`）用真实实现。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { partBoxes } from '../src/core/collision/boxes.js';
import { VoxelGrid } from '../src/core/visual-hull.js';
import { compareLocalParts } from '../tools/local-part-truth.mjs';
import { evaluateAgainstGroundTruth } from '../tools/eval-gt.mjs';
import { runSample } from '../tools/eval-round-search.mjs';
import {
  runActiveRoundEval, evaluateSample, loadActiveModules, validateActivePlan, validateRoundRenders,
  assertActiveGroupsConsistent, assertSamePixels, assertGuardedMixtures, comparisonStatsOf, MIXTURE_BAD_REASONS,
  formatActiveRoundMarkdown, formatStdoutSummary, writeReportFiles,
  CONFIG_KEYS, ACTIVE_CONFIG_KEYS, ACTIVE_SIZE, ACTIVE_BUDGET, MAX_ACTIVE_VIEWS, ACTIVE_MODULES,
  ACTIVE_EVIDENCE_UNITS, REPORT_SCHEMA,
} from '../tools/eval-active-round.mjs';
import { CATALOG } from './helpers/structure-fixture.mjs';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const TMP_DIR = path.join(ROOT, 'out/phase24/e');

const PLATE = 0.4;
const SIZE = ACTIVE_SIZE;
const ORIGINAL_VIEWS = [['front', [0, 0, 1]], ['side', [1, 0, 0]], ['back', [0, 0, -1]]];
const P = (id, part, color, at) => ({ id, part, color, at: [...at], rot: 0, step: 1, status: 'inferred' });
const POSE = (photoId, az, el) => ({ photoId, az, el });
const FIXED_POSES = [POSE('retake-45-30', 45, 30), POSE('retake-165-30', 165, 30), POSE('retake-285-30', 285, 30)];
const LEGACY_POSES = [POSE('legacy-105-30', 105, 30), POSE('legacy-225-30', 225, 30), POSE('legacy-345-30', 345, 30)];
const ACTIVE_POSES = [POSE('active-0', 0, 30), POSE('active-120', 120, 30), POSE('active-240', 240, 30)];
const ROUND_IDS = roundParts(4).map((p) => p.id);

function dirOf(az, el) {
  const a = ((az % 360) * Math.PI) / 180;
  const e = (Math.max(-89.9, Math.min(89.9, el)) * Math.PI) / 180;
  return [Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)];
}

/** 与 tools/retake-visibility.mjs 的 makeRetakeCamera 同口径（夹具要在同一台名义相机上比对）。 */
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

function baselineModel() {
  return {
    format: 'brickbuild',
    parts: [P('B', '3020', 4, [0, 0, 0]), P('A', '3020', 4, [0, 1, 0])],
  };
}

function roundParts(color, prefix = 'r') {
  const parts = [];
  let n = 0;
  for (let x = 0; x < 4; x++) for (let z = 0; z < 2; z++) parts.push(P(`${prefix}${n++}`, '4073', color, [x, 1, z]));
  return parts;
}

/** 真值：去掉原顶板，换成 8 颗圆板；`roundColors[i] === null` 表示该位置在真值里不存在。 */
function truthModel({ roundColors = null } = {}) {
  const colors = roundColors ?? new Array(ROUND_IDS.length).fill(4);
  const live = colors.filter((c) => c !== null);
  const rounds = roundParts(4).filter((_, i) => colors[i] !== null).map((p, i) => ({ ...p, color: live[i] }));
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

function nonCollinearPair(views) {
  for (let i = 0; i < views.length; i++) {
    for (let j = i + 1; j < views.length; j++) {
      const a = views[i].cam?.dir; const b = views[j].cam?.dir;
      if (!Array.isArray(a) || !Array.isArray(b)) continue;
      if (Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) <= 0.9 + 1e-9) {
        return [views[i].photoId, views[j].photoId];
      }
    }
  }
  return null;
}

/** 从观测网格里挑两条非共线 photoId（优先真实特写）。 */
function pickPair(grid, { preferCloseup = false } = {}) {
  const views = Array.isArray(grid?.colorViews) ? grid.colorViews : [];
  if (preferCloseup) {
    const preferred = nonCollinearPair(views.filter((v) => v.closeup === true));
    if (preferred) return preferred;
  }
  const any = nonCollinearPair(views);
  if (!any) throw new Error('fixture: 观测网格里找不到非共线双视角（夹具缺陷）');
  return any;
}

function closeupViewsOf(shots) {
  return shots.map((shot) => ({
    photoId: shot.photoId,
    az: shot.az,
    el: shot.el,
    roll: 0,
    w: SIZE,
    h: SIZE,
    cam: { ...shot.cam },
    zoom: shot.zoom,
    closeup: true,
    alignMode: 'ndc',
    uniform: null,
    mask: new Uint8Array(SIZE * SIZE).fill(1),
    colorImg: new Uint8Array(3 * SIZE * SIZE).fill(200),
    method: 'fixture-closeup',
  }));
}

/**
 * 建完整可注入环境。
 *  - `candidates(base)`：冻结池的候选定义；
 *  - `legacyPlan`：22-A 回包（对象或函数）；
 *  - `legacyCloseupPlan`：23-A 回包（函数）改坏用的覆盖；
 *  - `activePlan`：24-A 回包（函数）改坏用的覆盖；
 *  - `demoteIds`：24-C 要降级的新增件 id 集合；
 *  - `misattribute`：故意把证据回调指向未登记的网格（归因闸门用）；
 *  - `drift` / `replayErrors` / `replayPool`：复放异常注入。
 */
function fixture({
  truth = truthModel(),
  candidates = null,
  legacyPlan = { fixed: FIXED_POSES, planned: LEGACY_POSES, diagnostics: { applicable: true, reason: 'fixture' } },
  legacyCloseupPlan = null,
  activePlan = null,
  demoteIds = [],
  baseSupported = true,
  internalSupported = true,
  hypothesisSupported = true,
  selectFor = null,
  drift = null,
  replayErrors = null,
  replayPool = null,
  closeupRender = null,
  hypothesisRender = null,
  misattribute = false,
  views = ORIGINAL_VIEWS,
  // 24-C mixture 夹具模式：'ok' | 'not-applicable' | 'plate-not-in-model' | 'missing'
  mixtureMode = 'ok',
  // 在 23-B/24-B 的证据视图里再塞一份 mixture（必须不被统计，防双计）。
  evidenceMixture = false,
} = {}) {
  const calls = [];
  const replayGrids = [];
  const plannerArgs = [];
  const closeupPlannerArgs = [];
  const activePlannerArgs = [];
  const renderArgs = [];
  const hypothesisApprox = [];
  const base = baselineModel();
  const grid = makeGrid(base, { views });
  const defs = (candidates ?? ((b) => [roundCandidateDef(b), oldWinnerDef(b)]))(base);
  let freezeCalls = 0;

  const dispatched = { evidence: null, colors: null };

  const scoreBase = (args) => {
    calls.push({ name: 'base-evidence', candidateId: args.candidate.id, grid: args.grid });
    const pair = pickPair(args.grid);
    const supported = baseSupported === true && args.candidate.physical?.valid === true;
    return {
      supported, score: supported ? 0.8 : 0, reason: supported ? 'synthetic-shape' : 'synthetic-reject',
      evidence: supported ? pair : [],
      views: pair.map((photoId) => ({
        photoId, state: 'supports', reason: 'shape-gap', measured: 4, support: 3, contra: 0,
      })),
    };
  };

  const scoreInternal = (args) => {
    calls.push({ name: 'internal-evidence', candidateId: args.candidate.id, grid: args.grid });
    const pair = pickPair(args.grid, { preferCloseup: true });
    const supported = internalSupported === true && args.candidate.physical?.valid === true;
    const viewsOut = (Array.isArray(args.grid?.colorViews) ? args.grid.colorViews : []).map((view) => {
      const closeup = view.closeup === true;
      return {
        photoId: view.photoId,
        state: closeup && supported ? 'supports' : (closeup ? 'weak' : 'unusable'),
        reason: closeup ? 'arc-vs-flat' : 'not-closeup',
        measured: closeup ? 4 : 0, support: closeup && supported ? 4 : 0, contra: 0,
        // 证据视图上的 mixture 是诱饵：统计只能从 colors.parts[].views[].mixture 来。
        ...(evidenceMixture ? { mixture: { risk: true, applicable: true, reason: 'evidence-view-should-not-count' } } : {}),
        internal: closeup
          ? { state: supported ? 'supports' : 'weak', reason: 'inner-arcgrad', measured: 4, support: supported ? 4 : 0, contra: 0 }
          : { closeup: false, state: 'unusable', reason: 'not-closeup', measured: 0, support: 0, contra: 0 },
      };
    });
    return {
      supported, score: supported ? 0.9 : 0, reason: supported ? 'synthetic-arc' : 'synthetic-internal-reject',
      evidence: supported ? pair : [], views: viewsOut,
    };
  };

  const scoreHypothesis = (args) => {
    calls.push({ name: 'hypothesis-evidence', candidateId: args.candidate.id, grid: args.grid });
    const viewsList = Array.isArray(args.grid?.colorViews) ? args.grid.colorViews : [];
    const closeups = viewsList.filter((v) => v.closeup === true);
    const pair = closeups.length >= 2 ? nonCollinearPair(closeups) : null;
    const supported = hypothesisSupported === true && args.candidate.physical?.valid === true && Boolean(pair);
    const viewsOut = viewsList.map((view) => {
      const closeup = view.closeup === true;
      const cmp = closeup
        ? { state: supported ? 'supports' : 'weak', reason: 'cf-diff-band', measured: 5 }
        : { state: 'unusable', reason: 'not-closeup', measured: 0 };
      return {
        photoId: view.photoId,
        state: cmp.state, reason: cmp.reason, measured: cmp.measured, support: closeup && supported ? 5 : 0, contra: 0,
        // 证据视图上的 mixture 是诱饵：统计只能从 colors.parts[].views[].mixture 来。
        ...(evidenceMixture ? { mixture: { risk: true, applicable: true, reason: 'evidence-view-should-not-count' } } : {}),
        internal: closeup
          ? { state: supported ? 'supports' : 'weak', reason: 'arc-vs-flat', measured: 5, support: supported ? 5 : 0, contra: 0 }
          : { closeup: false, state: 'unusable', reason: 'not-closeup', measured: 0, support: 0, contra: 0 },
        comparison: cmp,
      };
    });
    return {
      supported, score: supported ? 0.92 : 0, reason: supported ? 'cf-supported' : 'cf-weak',
      evidence: supported ? pair : [], views: viewsOut,
    };
  };

  const addedColor = (candidate, id) => {
    const part = (candidate?.model?.parts || []).find((p) => p.id === id);
    return part && Number.isSafeInteger(part.color) ? part.color : null;
  };

  const colorsBase = (args) => {
    calls.push({ name: 'base-colors', candidateId: args.candidate.id, grid: args.grid });
    const pair = pickPair(args.grid);
    return {
      parts: args.candidate.addedIds.map((id) => ({
        id, color: addedColor(args.candidate, id), confidence: 0.9, supported: true,
        reason: 'synthetic-color', evidence: pair,
        views: [{ photoId: pair[0], visible: true, lab: [50, 10, 10] }],
      })),
    };
  };

  const colorsMaterial = (args) => {
    calls.push({ name: 'material-colors', candidateId: args.candidate.id, grid: args.grid });
    const pair = pickPair(args.grid);
    return {
      parts: args.candidate.addedIds.map((id) => ({
        id, color: addedColor(args.candidate, id), confidence: 0.9, supported: true,
        reason: 'synthetic-material', evidence: pair,
        views: [{ photoId: pair[0], visible: true, lab: [50, 10, 10] }],
      })),
    };
  };

  const mixtureOf = (mode, riskReason) => {
    if (mode === 'missing') return null;
    if (mode === 'plate-not-in-model') return { risk: true, applicable: true, reason: 'plate-not-in-model' };
    if (mode === 'not-applicable') return { applicable: false, reason: 'no-baseline-observation' };
    return { risk: true, applicable: true, reason: riskReason };
  };
  const clearMixture = () => {
    if (mixtureMode === 'missing') return null;
    if (mixtureMode === 'plate-not-in-model') return { risk: true, applicable: true, reason: 'plate-not-in-model' };
    if (mixtureMode === 'not-applicable') return { applicable: false, reason: 'no-baseline-observation' };
    return { risk: false, applicable: true, reason: 'clear' };
  };
  const viewWith = (photoId, extra = {}) => {
    const view = { photoId, visible: true, lab: [50, 10, 10], ...extra };
    const mixture = extra.mixture === undefined ? clearMixture() : extra.mixture;
    if (mixture !== null) view.mixture = mixture;
    else delete view.mixture;
    return view;
  };

  const colorsReview = (args) => {
    calls.push({ name: 'review-colors', candidateId: args.candidate.id, grid: args.grid });
    const pair = pickPair(args.grid);
    return {
      parts: args.candidate.addedIds.map((id) => {
        const isDemoted = demoteIds.includes(id);
        const views = isDemoted
          ? [
            viewWith(pair[0], { mixture: mixtureOf(mixtureMode, 'synthetic-blend') }),
            viewWith(pair[1], { materialRisk: { risk: true, reason: 'synthetic-blend' }, mixture: mixtureOf(mixtureMode, 'cross-view-blend') }),
          ]
          : [viewWith(pair[0])];
        const basePart = {
          id, color: addedColor(args.candidate, id), confidence: 0.9, supported: true,
          reason: 'synthetic-material', evidence: pair, views,
        };
        if (!isDemoted) return basePart;
        return {
          ...basePart,
          supported: false,
          transparentAmbiguity: true,
          reason: 'material-risk:transparent-blend',
          material: { risk: true, transparentAmbiguity: true, reason: 'synthetic-blend' },
        };
      }),
    };
  };

  const coloredModelOf = (def) => ({
    format: 'brickbuild',
    parts: [base.parts[0], ...roundParts(def.suggestColor)],
  });

  const assemble = (obsGrid) => {
    const evidenceGrid = misattribute ? { ...obsGrid } : obsGrid;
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
      const evidence = dispatched.evidence({ model: base, candidate, catalog: CATALOG, grid: evidenceGrid });
      const colors = dispatched.colors({ model: base, candidate, catalog: CATALOG, grid: evidenceGrid });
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

  const defaultLegacyCloseupPlan = (args) => {
    const shots = args.poses.map((pose) => {
      const nominal = nominalCam({ dims: args.grid, az: pose.az, el: pose.el });
      const zoom = 2;
      const off = 0.25;
      return {
        photoId: pose.photoId, az: pose.az, el: pose.el, size: args.size,
        cam: {
          cx: nominal.cx + nominal.u_axis[0] * off,
          cy: nominal.cy + nominal.u_axis[1] * off,
          cz: nominal.cz + nominal.u_axis[2] * off,
          hw: nominal.hw / zoom, hh: nominal.hw / zoom,
          dir: [...nominal.dir], u_axis: [...nominal.u_axis], v_axis: [...nominal.v_axis],
        },
        zoom,
        coveredIds: args.candidates.map((c) => c.id),
      };
    });
    return { shots, diagnostics: { applicable: true, cost: 'fixture', uncovered: [] } };
  };

  const defaultActivePlan = (args) => {
    const shots = ACTIVE_POSES.map((pose) => {
      const nominal = nominalCam({ dims: args.grid, az: pose.az, el: pose.el });
      const zoom = 2.5;
      const off = -0.2;
      return {
        photoId: pose.photoId, az: pose.az, el: pose.el, size: args.size,
        cam: {
          cx: nominal.cx + nominal.v_axis[0] * off,
          cy: nominal.cy + nominal.v_axis[1] * off,
          cz: nominal.cz + nominal.v_axis[2] * off,
          hw: nominal.hw / zoom, hh: nominal.hw / zoom,
          dir: [...nominal.dir], u_axis: [...nominal.u_axis], v_axis: [...nominal.v_axis],
        },
        zoom,
        coveredIds: args.candidates.map((c) => c.id),
      };
    });
    return { shots, diagnostics: { applicable: true, strategy: 'fixture-joint', uncovered: [] } };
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
      dispatched.evidence = args.scoreRoundEvidence;
      dispatched.colors = args.estimateRoundColors;
      const original = assemble(grid);
      return {
        candidates: original.candidates,
        replay: (obsGrid) => {
          calls.push({ name: 'replay', grid: obsGrid });
          replayGrids.push(obsGrid);
          return assemble(obsGrid);
        },
      };
    },
    planRoundRetakes: (args) => {
      calls.push({ name: 'planLegacy' });
      plannerArgs.push(args);
      return typeof legacyPlan === 'function' ? legacyPlan(args) : legacyPlan;
    },
    planRoundCloseups: (args) => {
      calls.push({ name: 'closeupPlanLegacy' });
      closeupPlannerArgs.push(args);
      return (legacyCloseupPlan ?? defaultLegacyCloseupPlan)(args);
    },
    planActiveRoundShots: (args) => {
      calls.push({ name: 'planActive' });
      activePlannerArgs.push(args);
      return (activePlan ?? defaultActivePlan)(args);
    },
    scoreRoundEvidence: scoreBase,
    estimateRoundColors: colorsBase,
    scoreRoundInternal: scoreInternal,
    estimateRoundMaterialColors: colorsMaterial,
    scoreRoundHypothesis: scoreHypothesis,
    reviewRoundMaterial: colorsReview,
    compareRoundRenders: async (args) => {
      calls.push({ name: 'compareRenders' });
      hypothesisApprox.push({
        keys: Object.keys(args).sort(),
        modelIsTruth: args.model === truth,
        modelIsBase: args.model === base,
        candidateCount: args.candidates.length,
        shotKeys: args.shots.map((s) => Object.keys(s).sort()),
        gridViewIds: viewIdsOf(args.grid),
      });
      if (hypothesisRender) return hypothesisRender(args);
      const byId = new Map();
      for (const cand of args.candidates) {
        byId.set(cand.id, args.scoreRoundHypothesis({
          model: args.model, candidate: cand, catalog: args.catalog, grid: args.grid, squareViews: [], roundViews: [],
        }));
      }
      return { byId, stats: { modelsRendered: args.candidates.length + 1, viewsRendered: (args.candidates.length + 1) * args.shots.length } };
    },
    renderRoundCloseups: async (args) => {
      calls.push({ name: 'render' });
      renderArgs.push({
        keys: Object.keys(args).sort(),
        modelIsTruth: args.model === truth,
        shotKeys: args.shots.map((s) => Object.keys(s).sort()),
        photoIds: args.shots.map((s) => s.photoId),
      });
      if (closeupRender) return closeupRender(args);
      return closeupViewsOf(args.shots);
    },
    makeRetakeCamera: ({ dims, az, el }) => nominalCam({ dims, az, el }),
    compareLocalParts,
    evaluateAgainstGroundTruth,
    runSample,
  };
  return {
    deps, calls, replayGrids, plannerArgs, closeupPlannerArgs, activePlannerArgs, renderArgs, hypothesisApprox,
    base, grid, truth, defs, get freezeCalls() { return freezeCalls; },
  };
}

async function runCase(opts = {}) {
  const f = fixture(opts);
  const spec = specOf();
  const report = await runActiveRoundEval({ specs: [spec], catalog: CATALOG, deps: f.deps });
  return { ...f, report, sample: report.samples[spec.id] };
}

const countOf = (list, name) => list.filter((c) => c.name === name).length;

// ─────────────────────────────────────────────────────────────────────────────
// 1) 依赖顺序、一次冻结、一次复放
// ─────────────────────────────────────────────────────────────────────────────

test('24-E 顺序：诊断/冻结/旧新规划/两组渲染/24-D/复放/评分严格分层', async () => {
  const f = await runCase();
  const s = f.sample;
  assert.equal(s.ok, true, s.error);
  const order = s.order;
  const at = (x) => order.indexOf(x);
  assert.equal(countOf(f.calls, 'diagnose'), 1, '诊断只做一次');
  assert.equal(f.freezeCalls, 1, '候选冻结只做一次（不重复生成池）');
  assert.equal(countOf(f.calls, 'planLegacy'), 1, '22-A 旧补拍只做一次');
  assert.equal(countOf(f.calls, 'closeupPlanLegacy'), 1, '23-A 旧特写规划只做一次');
  assert.equal(countOf(f.calls, 'planActive'), 1, '24-A 新机位规划只做一次');
  assert.equal(countOf(f.calls, 'render'), 2, '旧新两组各渲染一次（不逐配置重渲）');
  assert.equal(countOf(f.calls, 'compareRenders'), 1, '24-D 只调用一次');
  assert.equal(f.replayGrids.length, 5, '五个配置各复放一次');

  assert.ok(at('diagnose') < at('freeze'));
  assert.ok(at('freeze') < at('planLegacy'));
  assert.ok(at('planLegacy') < at('closeupPlanLegacy'));
  assert.ok(at('closeupPlanLegacy') < at('planActive'), '旧新全部机位先于任何参考读取');
  assert.ok(at('planActive') < at('readTruth:render'), '真值只在全部机位冻结之后才读');
  assert.ok(at('readTruth:render') < at('render:legacy'));
  assert.ok(at('render:legacy') < at('render:active'));
  assert.ok(at('render:active') < at('compareRenders'), '24-D 必须在主动特写像素就位之后');
  const lastReplay = Math.max(...CONFIG_KEYS.map((k) => at(`replay:${k}`)));
  assert.ok(at('compareRenders') < lastReplay, '复放必须在两组渲染 + 24-D 之后');
  for (const key of CONFIG_KEYS) {
    assert.ok(at(`score:${key}`) > lastReplay, `${key} 的评分必须在全部决策冻结之后`);
    assert.ok(at(`frozen:${key}`) > lastReplay, `${key} 只能用已冻结的决策`);
  }
  // 每个配置网格只复放一次（同一个网格对象不重复回放）。
  assert.equal(new Set(f.replayGrids).size, 5, '五个配置必须各有独立网格对象');
});

// ─────────────────────────────────────────────────────────────────────────────
// 2) 真值隔离：规划 / 渲染 / 24-D 的入参
// ─────────────────────────────────────────────────────────────────────────────

test('24-E 隔离：规划只收白名单、渲染只收投影相机、24-D 收完整重建模型而非参考件', async () => {
  const f = await runCase();
  const s = f.sample;
  assert.equal(s.ok, true, s.error);

  const la = f.plannerArgs[0];
  assert.deepEqual(Object.keys(la).sort(), ['candidates', 'catalog', 'grid', 'model']);
  assert.equal(la.model === f.truth, false, '22-A 不得收到参考模型');
  const ca = f.closeupPlannerArgs[0];
  assert.deepEqual(Object.keys(ca).sort(), ['candidates', 'catalog', 'grid', 'model', 'poses', 'size']);
  assert.equal(ca.size, ACTIVE_SIZE);
  const aa = f.activePlannerArgs[0];
  assert.deepEqual(Object.keys(aa).sort(), ['candidates', 'catalog', 'grid', 'model', 'size']);
  assert.equal(aa.model === f.truth, false, '24-A 不得收到参考模型');
  for (const cand of [...la.candidates, ...aa.candidates]) {
    assert.equal(cand.kind, 'round');
    assert.equal(cand.physical.valid, true);
    assert.deepEqual(Object.keys(cand).sort(), ['addedIds', 'id', 'kind', 'model', 'physical', 'removedIds']);
  }

  for (const args of f.renderArgs) {
    assert.deepEqual(args.keys, ['catalog', 'dims', 'model', 'shots']);
    assert.equal(args.modelIsTruth, true, '两组特写都必须是隔离渲染（唯一 model 是参考件）');
    for (const keys of args.shotKeys) assert.deepEqual(keys, ['az', 'cam', 'el', 'photoId', 'size', 'zoom']);
  }
  assert.equal(f.renderArgs[0].photoIds.join(','), LEGACY_POSES.map((p) => p.photoId).join(','));
  assert.equal(f.renderArgs[1].photoIds.join(','), ACTIVE_POSES.map((p) => p.photoId).join(','));

  const dArgs = f.hypothesisApprox[0];
  assert.deepEqual(dArgs.keys, ['candidates', 'catalog', 'grid', 'model', 'scoreRoundHypothesis', 'shots']);
  assert.equal(dArgs.modelIsTruth, false, '24-D 绝不能收到参考模型');
  assert.equal(dArgs.modelIsBase, true, '24-D 只拿完整重建基线');
  assert.equal(dArgs.candidateCount, 1, '只传物理有效 round 候选');
  for (const keys of dArgs.shotKeys) assert.deepEqual(keys, ['az', 'cam', 'el', 'photoId', 'size', 'zoom']);
  assert.ok(dArgs.gridViewIds.length === ORIGINAL_VIEWS.length + 3, '24-D 收到的是已加入主动特写的观测网格');
});

// ─────────────────────────────────────────────────────────────────────────────
// 3) 按观测网格归因（WeakMap）+ 同像素三份网格
// ─────────────────────────────────────────────────────────────────────────────

test('24-E 归因：原图走 21，legacy/active 走 23-B/C，contrast 与 guarded 复用同一候选的 24-B 回包、guarded 只换 24-C', async () => {
  const f = await runCase();
  const s = f.sample;
  assert.equal(s.ok, true, s.error);
  const [original, legacy, active, contrast, guarded] = f.replayGrids;
  assert.equal(original, f.grid);
  const gridsOf = (name) => new Set(f.calls.filter((c) => c.name === name).map((c) => c.grid));

  const baseEvidence = gridsOf('base-evidence');
  assert.equal(baseEvidence.size, 1);
  assert.ok(baseEvidence.has(original), '21-A 只用于原图');

  const internal = gridsOf('internal-evidence');
  assert.equal(internal.size, 2);
  assert.ok(internal.has(legacy) && internal.has(active), '23-B 只用于 legacy / active');
  assert.equal(internal.has(contrast), false, 'contrast 不得再走 23-B');

  const hypothesis = gridsOf('hypothesis-evidence');
  assert.equal(hypothesis.size, 1);
  assert.ok(hypothesis.has(active), '24-B 只在主动观测网格上算一次（结果按候选 id 分发给 contrast/guarded）');

  const material = gridsOf('material-colors');
  assert.equal(material.size, 3);
  for (const g of [legacy, active, contrast]) assert.ok(material.has(g), '23-C 用于 legacy/active/contrast');
  assert.equal(material.has(guarded), false);

  const review = gridsOf('review-colors');
  assert.equal(review.size, 1);
  assert.ok(review.has(guarded), '24-C 只用于 guarded');

  // contrast / guarded 的形状：evidence 来自 24-B（有 comparison），颜色来自 23-C / 24-C。
  const contrastRows = s.configs.contrast.rows;
  const guardedRows = s.configs.guarded.rows;
  const roundContrast = contrastRows.find((r) => r.kind === 'round');
  const roundGuarded = guardedRows.find((r) => r.kind === 'round');
  assert.ok(roundContrast.evidence.views.some((v) => v.comparison), 'contrast 必须带逐视角 comparison');
  assert.equal(roundContrast.evidence.reason.includes('cf-supported'), true, 'contrast 证据来自 24-B');
  assert.ok(roundContrast.evidence.views.some((v) => v.internal), '24-B 必须完整保留逐机位 internal');
  assert.ok(roundGuarded.colors.parts.some((p) => p.views.some((v) => v.mixture)), 'guarded 必须带逐件 mixture');
  // active 用的是 23-B：有 internal、没有 comparison。
  const roundActive = s.configs.active.rows.find((r) => r.kind === 'round');
  assert.ok(roundActive.evidence.views.some((v) => v.internal));
  assert.equal(roundActive.evidence.views.some((v) => v.comparison), false, 'active 不得混入 24-B 的 comparison');
});

test('24-E 同像素：active / contrast / guarded 是三个独立网格对象、共享同一批像素缓冲', async () => {
  const f = await runCase();
  const s = f.sample;
  assert.equal(s.ok, true, s.error);
  const [, , active, contrast, guarded] = f.replayGrids;
  assert.notEqual(active, contrast);
  assert.notEqual(contrast, guarded);
  assert.notEqual(active, guarded);
  const viewsOf = (g) => (Array.isArray(g.colorViews) ? g.colorViews : []);
  const a = viewsOf(active);
  for (const g of [contrast, guarded]) {
    const v = viewsOf(g);
    assert.equal(v.length, a.length);
    for (let i = 0; i < a.length; i++) {
      assert.equal(v[i].photoId, a[i].photoId, '三份网格必须同序');
      assert.equal(v[i].mask, a[i].mask, '同像素：mask 必须是同一缓冲');
      assert.equal(v[i].colorImg, a[i].colorImg, '同像素：colorImg 必须是同一缓冲');
    }
  }
  // 同池：五个配置的候选 id 完全一致。
  const poolIds = JSON.stringify(s.configs.original.rows.map((r) => r.id));
  for (const key of CONFIG_KEYS) {
    assert.equal(JSON.stringify(s.configs[key].rows.map((r) => r.id)), poolIds, `${key} 必须同池同序`);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// 4) 无有效圆板：只跑 original，其余四配置显式 null、两个 shots 为空
// ─────────────────────────────────────────────────────────────────────────────

test('24-E 无有效圆板：只跑 original，四配置 null，两个 shots 为空，不渲染也不调 24-D', async () => {
  const f = await runCase({ candidates: (base) => [roundCandidateDef(base, { physicalValid: false }), oldWinnerDef(base)] });
  const s = f.sample;
  assert.equal(s.ok, true, s.error);
  assert.equal(s.applicability.legacy, false);
  assert.equal(s.applicability.active, false);
  assert.deepEqual(s.legacyShots, []);
  assert.deepEqual(s.shots, []);
  assert.equal(s.configs.original.ok, true);
  for (const key of ACTIVE_CONFIG_KEYS) assert.equal(s.configs[key], null, `${key} 必须显式 null`);
  assert.equal(countOf(f.calls, 'planLegacy'), 0, '没有目标时跳过 22-A');
  assert.equal(countOf(f.calls, 'planActive'), 0, '没有目标时跳过 24-A');
  assert.equal(countOf(f.calls, 'render'), 0, '没有目标时不渲染');
  assert.equal(countOf(f.calls, 'compareRenders'), 0, '没有目标时不调 24-D');
  assert.equal(s.order.includes('readTruth:render'), false, '不适用时不得提前读参考件');
  assert.equal(f.replayGrids.length, 1, '只复放 original');
});

test('24-E 单个规划为空：另一个配置仍可独立运行（不连坐、也不伪装成功）', async () => {
  const noLegacy = await runCase({ legacyPlan: { fixed: [], planned: [], diagnostics: { applicable: false, reason: 'no-direction' } } });
  assert.equal(noLegacy.sample.ok, true, noLegacy.sample.error);
  assert.equal(noLegacy.sample.configs.legacy ?? null, null);
  assert.equal(noLegacy.sample.applicability.legacyReason, 'legacy-planner-returned-empty-plan');
  assert.equal(noLegacy.sample.configs.active.ok, true);
  assert.equal(noLegacy.sample.configs.guarded.ok, true);

  const noActive = await runCase({ activePlan: () => ({ shots: [], diagnostics: { applicable: false, reason: 'no-direction' } }) });
  assert.equal(noActive.sample.ok, true, noActive.sample.error);
  assert.equal(noActive.sample.configs.active ?? null, null);
  assert.equal(noActive.sample.configs.contrast ?? null, null);
  assert.equal(noActive.sample.configs.guarded ?? null, null);
  assert.equal(noActive.sample.applicability.activeReason, 'active-planner-returned-empty-plan');
  assert.equal(noActive.sample.configs.legacy.ok, true, 'legacy 不应因 active 不可用而失败');
});

// ─────────────────────────────────────────────────────────────────────────────
// 5) 机位错配 / 坏回包 / 漂移 / 错误归因 → 样本失败
// ─────────────────────────────────────────────────────────────────────────────

test('24-E 机位错配：24-A 换方向 / 同向重复 / zoom=1 / coveredIds 非法 → 样本失败', async () => {
  const shifted = await runCase({
    activePlan: (args) => ({
      shots: ACTIVE_POSES.map((pose, i) => {
        const nominal = nominalCam({ dims: args.grid, az: pose.az, el: pose.el });
        return {
          photoId: `active-${i}`, az: pose.az + 10, el: pose.el, size: args.size,
          cam: { ...nominal, hw: nominal.hw / 2, hh: nominal.hw / 2 }, zoom: 2, coveredIds: [],
        };
      }),
      diagnostics: { applicable: true },
    }),
  });
  assert.equal(shifted.sample.ok, false);
  assert.ok(/不一致|换了方向|az\/el|方向/.test(shifted.sample.error), shifted.sample.error);

  const sameDir = await runCase({
    activePlan: (args) => ({
      shots: [0, 1, 2].map((i) => {
        const pose = { az: 0, el: 0 };
        const nominal = nominalCam({ dims: args.grid, az: pose.az, el: pose.el });
        return {
          photoId: `dup-${i}`, az: pose.az, el: pose.el, size: args.size,
          cam: { ...nominal, hw: nominal.hw / 2, hh: nominal.hw / 2 }, zoom: 2, coveredIds: [],
        };
      }),
      diagnostics: { applicable: true },
    }),
  });
  assert.equal(sameDir.sample.ok, false);
  assert.ok(/同方向/.test(sameDir.sample.error), sameDir.sample.error);

  const noZoom = await runCase({
    activePlan: (args) => ({
      shots: ACTIVE_POSES.map((pose, i) => {
        const nominal = nominalCam({ dims: args.grid, az: pose.az, el: pose.el });
        return { photoId: `active-${i}`, az: pose.az, el: pose.el, size: args.size, cam: { ...nominal }, zoom: 1, coveredIds: [] };
      }),
      diagnostics: { applicable: true },
    }),
  });
  assert.equal(noZoom.sample.ok, false);
  assert.ok(/zoom/.test(noZoom.sample.error), noZoom.sample.error);

  const badCover = await runCase({
    activePlan: (args) => ({
      shots: ACTIVE_POSES.map((pose, i) => {
        const nominal = nominalCam({ dims: args.grid, az: pose.az, el: pose.el });
        return {
          photoId: `active-${i}`, az: pose.az, el: pose.el, size: args.size,
          cam: { ...nominal, hw: nominal.hw / 2, hh: nominal.hw / 2 }, zoom: 2, coveredIds: ['nope'],
        };
      }),
      diagnostics: { applicable: true },
    }),
  });
  assert.equal(badCover.sample.ok, false);
  assert.ok(/物理有效 round/.test(badCover.sample.error), badCover.sample.error);
});

test('24-E 未按计划渲染：像素不对 / 相机不同 / 缺 closeup 标记 → 样本失败', async () => {
  const wrongSize = await runCase({ closeupRender: () => [] });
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
      photoId: shot.photoId, w: SIZE, h: SIZE,
      cam: { ...shot.cam, dir: [0, 1, 0], hw: shot.cam.hw + 1, hh: shot.cam.hh + 1 },
      zoom: shot.zoom, closeup: true, alignMode: 'ndc', uniform: null,
      mask: new Uint8Array(SIZE * SIZE).fill(1), colorImg: new Uint8Array(3 * SIZE * SIZE), method: 'fixture',
    })),
  });
  assert.equal(wrongCam.sample.ok, false);
  assert.ok(/方向|hw|中心|像素尺度/.test(wrongCam.sample.error), wrongCam.sample.error);

  const noFlag = await runCase({
    closeupRender: (args) => args.shots.map((shot) => ({
      photoId: shot.photoId, w: SIZE, h: SIZE, cam: { ...shot.cam }, zoom: shot.zoom,
      alignMode: 'ndc', uniform: null,
      mask: new Uint8Array(SIZE * SIZE).fill(1), colorImg: new Uint8Array(3 * SIZE * SIZE), method: 'fixture',
    })),
  });
  assert.equal(noFlag.sample.ok, false);
  assert.ok(/closeup=true/.test(noFlag.sample.error), noFlag.sample.error);
});

test('24-E 坏 24-D 回包：漏项 / 多项 / 单视角冒充支持 / 计数不符 → 样本失败', async () => {
  const missing = await runCase({ hypothesisRender: () => ({ byId: new Map(), stats: { modelsRendered: 2, viewsRendered: 6 } }) });
  assert.equal(missing.sample.ok, false);
  assert.ok(/缺少候选|覆盖/.test(missing.sample.error), missing.sample.error);

  const extra = await runCase({
    hypothesisRender: (args) => {
      const byId = new Map();
      for (const cand of args.candidates) byId.set(cand.id, args.scoreRoundHypothesis({ candidate: cand, grid: args.grid, model: args.model, catalog: args.catalog }));
      byId.set('c-ghost', { supported: false, score: 0, reason: 'ghost', evidence: [], views: [] });
      return { byId, stats: { modelsRendered: 3, viewsRendered: 9 } };
    },
  });
  assert.equal(extra.sample.ok, false);
  assert.ok(/多出非请求候选/.test(extra.sample.error), extra.sample.error);

  const singleView = await runCase({
    hypothesisRender: (args) => {
      const byId = new Map();
      for (const cand of args.candidates) {
        byId.set(cand.id, {
          supported: true, score: 0.9, reason: 'single', evidence: ['active-0'],
          views: [{ photoId: 'active-0', state: 'supports', reason: 'x', measured: 4, comparison: { state: 'supports', reason: 'x', measured: 4 } }],
        });
      }
      return { byId, stats: { modelsRendered: 2, viewsRendered: 6 } };
    },
  });
  assert.equal(singleView.sample.ok, false);
  assert.ok(/单视角|少于两条/.test(singleView.sample.error), singleView.sample.error);

  const badCount = await runCase({ hypothesisRender: (args) => {
    const byId = new Map();
    for (const cand of args.candidates) byId.set(cand.id, args.scoreRoundHypothesis({ candidate: cand, grid: args.grid, model: args.model, catalog: args.catalog }));
    return { byId, stats: { modelsRendered: 1, viewsRendered: 1 } };
  } });
  assert.equal(badCount.sample.ok, false);
  assert.ok(/modelsRendered/.test(badCount.sample.error), badCount.sample.error);
});

test('24-E 漂移 / 复放错误 / 不同池 / 证据归因串组 → 样本失败', async () => {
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

  const shuffled = await runCase({
    replayPool: (rows, obsGrid) => (obsGrid.colorViews.length > ORIGINAL_VIEWS.length ? [...rows].reverse() : rows),
  });
  assert.equal(shuffled.sample.ok, false);
  assert.ok(/漂移|候选池|顺序/.test(shuffled.sample.error), shuffled.sample.error);

  const misrouted = await runCase({ misattribute: true });
  assert.equal(misrouted.sample.ok, false);
  assert.ok(/未登记的观测网格/.test(misrouted.sample.error), misrouted.sample.error);
});

test('24-E 预算：原视角 6 + 三张 = 9 超过 8 → 样本失败', async () => {
  const six = [
    ['front', [0, 0, 1]], ['side', [1, 0, 0]], ['back', [0, 0, -1]],
    ['top', [0, 1, 0]], ['diag', [0.7, 0, 0.7]], ['diag2', [-0.7, 0, 0.7]],
  ];
  const f = await runCase({ views: six });
  assert.equal(f.sample.ok, false);
  assert.ok(/超过 8|上限/.test(f.sample.error), f.sample.error);
});

// ─────────────────────────────────────────────────────────────────────────────
// 6) 零增益 / 不采纳收益 / 风险降级
// ─────────────────────────────────────────────────────────────────────────────

test('24-E 零增益：真值就是圆板时五配置选中同一候选、配对差为 0', async () => {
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
  for (const [name, pair] of Object.entries(f.report.summary.pairs)) {
    assert.equal(pair.paired, 1, `${name} 应有配对`);
    assert.equal(pair.selectedNetDeltaSum, 0, `${name} 净增差应为 0`);
  }
  assert.equal(s.risk.demoted, 0, '没有降级时风险量必须为 0');
});

test('24-E 不采纳收益：真值没有圆板、24-C 全降级时 guarded 退回普通候选净 0', async () => {
  const f = await runCase({ truth: baselineModel(), demoteIds: [...ROUND_IDS] });
  const s = f.sample;
  assert.equal(s.ok, true, s.error);
  assert.equal(s.configs.active.selectedId, 'c-round', 'active 应采纳圆板候选');
  assert.ok(s.configs.active.selectedNet < 0, `active 净增应为负（收到 ${s.configs.active.selectedNet}）`);
  assert.equal(s.configs.guarded.selectedId, 'c-old', 'guarded 应退回普通候选');
  assert.equal(s.configs.guarded.selectedNet, 0);
  const pair = f.report.summary.pairs.activeVsGuarded;
  assert.equal(pair.paired, 1);
  assert.ok(pair.selectedNetDeltaSum > 0, 'guarded 相对 active 应把净增追回来');
});

test('24-E 风险降级：命中真值拆正确/错误/不可核实，且不得改色号', async () => {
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
  for (const entry of s.risk.wrongDetails) assert.equal(entry.suggested, 4, '降级不得改色号');
  // contrast 的颜色没有受降级影响（串组回归：24-C 只作用于 guarded）。
  const contrastRound = s.configs.contrast.rows.find((r) => r.kind === 'round');
  for (const p of contrastRound.colors.parts) assert.equal(p.supported, true, 'contrast 的颜色支持不得被 24-C 污染');
  assert.notEqual(s.configs.guarded.selectedId, 'c-round', 'guarded 因颜色不再全部受支持应退回');
  assert.equal(s.configs.guarded.selectedNet, 0);
});

// ─────────────────────────────────────────────────────────────────────────────
// 6b) 24-C mixture 硬闸门（plate-not-in-model / 缺 mixture 不得当弃权）＋ 适用性分母
// ─────────────────────────────────────────────────────────────────────────────

test('24-E 24-C 回包：plate-not-in-model 必须失败，不得写成普通弃权', async () => {
  const f = await runCase({ mixtureMode: 'plate-not-in-model' });
  assert.equal(f.sample.ok, false);
  assert.ok(/plate-not-in-model/.test(f.sample.error), f.sample.error);
  assert.ok(/24-C mixture 诊断无效/.test(f.sample.error), f.sample.error);
  assert.ok(/不是弃权/.test(f.sample.error), '错误必须明确区别于弃权');
  // 不得降级成「无风险」：报告里该样本根本不是 ok。
  assert.equal(f.report.summary.failed.includes('fixture'), true);
  assert.equal(f.report.summary.configs.guarded.samples, 0);
});

test('24-E 24-C 回包：物理有效圆板缺逐视角 mixture 必须失败', async () => {
  const f = await runCase({ mixtureMode: 'missing' });
  assert.equal(f.sample.ok, false);
  assert.ok(/缺少 mixture/.test(f.sample.error), f.sample.error);
  assert.equal(f.report.summary.failed.includes('fixture'), true);
});

test('24-E mixture 分母：applicable:false 只计不适用、不计无风险；全不适用时风险率为 null', async () => {
  const f = await runCase({ mixtureMode: 'not-applicable' });
  const s = f.sample;
  assert.equal(s.ok, true, s.error);
  const ev = s.evidence.guarded;
  assert.equal(ev.mixtureObserved, 8, '8 颗各一个视角都必须计观测');
  assert.equal(ev.mixtureNotApplicable, 8, 'applicable:false 全部计不适用');
  assert.equal(ev.mixtureApplicable, 0);
  assert.equal(ev.mixtureClear, 0, '不适用绝不能同时计为无风险');
  assert.equal(ev.mixtureRisk, 0, '不适用绝不能同时计为风险');
  assert.equal(ev.mixtureRiskCandidates, 0);
  assert.equal(f.report.summary.configs.guarded.evidence.mixtureRiskRate, null, '分母 0 的风险率必须是 null 而不是 0');
  assert.ok(formatActiveRoundMarkdown(f.report).includes('null（分母 0）'));
  // 不适用不构成降级：选择与证据门槛不变。
  assert.equal(s.configs.guarded.selectedId, s.configs.active.selectedId);
  assert.equal(s.risk.demoted, 0);
});

test('24-E mixture 计数：只从新增件 colors.parts[].views[].mixture 计，evidence.views 的 mixture 不计', async () => {
  const clean = await runCase({ demoteIds: ['r0'] });
  const bait = await runCase({ demoteIds: ['r0'], evidenceMixture: true });
  assert.equal(clean.sample.ok, true, clean.sample.error);
  assert.equal(bait.sample.ok, true, bait.sample.error);
  const a = clean.sample.evidence.guarded;
  const b = bait.sample.evidence.guarded;
  assert.equal(a.mixtureObserved, 9, 'r0 两个视角 + 其余 7 颗各一个视角');
  assert.equal(a.mixtureRisk, 2, 'r0 的两个视角都是风险');
  assert.equal(a.mixtureClear, 7);
  assert.equal(a.mixtureApplicable, 9);
  assert.equal(b.mixtureObserved, a.mixtureObserved, '证据视图上的 mixture 不得被再计一次');
  assert.equal(b.mixtureRisk, a.mixtureRisk);
  assert.equal(b.mixtureClear, a.mixtureClear);
  assert.equal(b.mixtureApplicable, a.mixtureApplicable);
  assert.equal(b.mixtureRiskCandidates, a.mixtureRiskCandidates);
  assert.equal(bait.report.summary.configs.guarded.evidence.mixtureRiskRate, round4Ratio(2, 9));
});

function round4Ratio(a, b) {
  return Math.round((a / b) * 10000) / 10000;
}

test('24-E mixture 硬闸门单元：缺 colors / 缺 views / 缺 mixture / 无布尔 risk → 全部显式失败', () => {
  const base = (colors) => ({
    candidates: [{ id: 'c1', kind: 'round', physical: { valid: true }, addedIds: ['r0'], colors }],
  });
  const okView = { photoId: 'a1', mixture: { risk: false, applicable: true, reason: 'clear' } };
  assert.equal(assertGuardedMixtures(base({ parts: [{ id: 'r0', color: 4, views: [okView] }] }), { context: 'x' }), true);
  assert.equal(
    assertGuardedMixtures(base({ parts: [{ id: 'r0', color: 4, views: [{ photoId: 'a1', mixture: { applicable: false, reason: 'no-bg' } }] }] }), { context: 'x' }),
    true,
    'applicable:false 是合法的「真缺证据」',
  );
  assert.throws(() => assertGuardedMixtures(base(null), { context: 'x' }), /没有逐颗颜色回包/);
  assert.throws(() => assertGuardedMixtures(base({ parts: [{ id: 'r0', color: 4, views: [] }] }), { context: 'x' }), /缺少逐视角 mixture/);
  assert.throws(() => assertGuardedMixtures(base({ parts: [{ id: 'r0', color: 4, views: [{ photoId: 'a1' }] }] }), { context: 'x' }), /缺少 mixture/);
  assert.throws(
    () => assertGuardedMixtures(base({ parts: [{ id: 'r0', color: 4, views: [{ photoId: 'a1', mixture: { risk: false, applicable: true } }] }] }), { context: 'x' }),
    /reason 必须是非空字符串/,
  );
  assert.throws(
    () => assertGuardedMixtures(base({ parts: [{ id: 'r0', color: 4, views: [{ photoId: 'a1', mixture: { applicable: true, reason: 'x' } }] }] }), { context: 'x' }),
    /布尔 risk/,
  );
  assert.throws(
    () => assertGuardedMixtures(base({ parts: [{ id: 'r0', color: 4, views: [{ photoId: 'a1', mixture: { risk: true, applicable: true, reason: 'plate-not-in-model' } }] }] }), { context: 'x' }),
    /plate-not-in-model/,
  );
  // 非圆板 / 物理无效候选不检查（它们没有圆板颜色回包）。
  assert.equal(assertGuardedMixtures({ candidates: [{ id: 'c2', kind: 'multilayer', physical: { valid: true }, colors: null }] }, { context: 'x' }), true);
  assert.equal(assertGuardedMixtures(null, { context: 'x' }), true);
  assert.deepEqual([...MIXTURE_BAD_REASONS], ['plate-not-in-model']);
});

// ─────────────────────────────────────────────────────────────────────────────
// 7) 报告：结构 / 逐视角 comparison 与 mixture / 分母 null / 无重对象
// ─────────────────────────────────────────────────────────────────────────────

test('24-E 报告：JSON 覆盖必选键、逐视角 comparison/mixture、覆盖率、颜色与风险，分母空记 null', async () => {
  const f = await runCase({ demoteIds: ['r0'] });
  const report = f.report;
  assert.equal(report.schema, REPORT_SCHEMA);
  assert.deepEqual(Object.keys(report.samples), ['fixture']);
  const s = report.samples.fixture;
  assert.equal(s.ok, true, s.error);
  for (const key of ['id', 'legacyShots', 'shots', 'diagnostics', 'renderStats', 'configs']) {
    assert.ok(Object.hasOwn(s, key), `样本 JSON 缺必选键 ${key}`);
  }
  assert.equal(s.legacyShots.length, ACTIVE_BUDGET);
  assert.equal(s.shots.length, ACTIVE_BUDGET);
  assert.equal(s.renderStats.renderRoundCloseups.legacy, 3);
  assert.equal(s.renderStats.renderRoundCloseups.active, 3);
  assert.ok(Number.isSafeInteger(s.renderStats.modelsRendered));
  for (const key of CONFIG_KEYS) assert.ok(s.configs[key], `${key} 配置必须存在`);

  // rows 保留逐视角 comparison 与 mixture 以及全部旧诊断。
  const guardedRound = s.configs.guarded.rows.find((r) => r.kind === 'round');
  assert.ok(Array.isArray(guardedRound.evidence.views));
  assert.ok(guardedRound.evidence.views.some((v) => v.comparison));
  assert.ok(guardedRound.colors.parts.some((p) => p.views.some((v) => v.mixture)));
  assert.ok(guardedRound.parts && guardedRound.parts.added.length > 0, '旧诊断（逐件 parts）必须保留');
  assert.ok(guardedRound.metrics, '四指标必须逐候选保留');

  // 覆盖（候选单位）。
  assert.equal(s.coverage.validRounds, 1);
  assert.equal(s.coverage.active.coveredAny, 1);
  assert.equal(report.summary.coverage.activeCoverageAny, 1);

  // 无有效圆板的样本：分母为 0 时比率必须 null，而不是 0。
  const empty = await runCase({ candidates: (base) => [oldWinnerDef(base)] });
  const es = empty.report.samples.fixture;
  assert.equal(es.coverage.validRounds, 0);
  assert.equal(empty.report.summary.coverage.activeCoverageAny, null);
  assert.equal(empty.report.summary.configs.active.samples, 0);
  assert.equal(empty.report.summary.configs.active.color.coverage, null);
  assert.equal(empty.report.summary.pairs.legacyVsActive.selectedNetDeltaSum, null);

  // 报告不得携带整图 / 像素缓冲。
  const text = JSON.stringify(report);
  assert.equal(text.includes('"colorImg"'), false, 'JSON 不得包含像素缓冲');
  assert.equal(text.includes('"mask"'), false, 'JSON 不得包含掩膜缓冲');
  // 视角 / 候选单位必须显式声明。
  assert.equal(report.summary.units.coverage, 'candidates');
  assert.equal(ACTIVE_EVIDENCE_UNITS.comparisonSupports, 'views');
  assert.equal(ACTIVE_EVIDENCE_UNITS.comparisonMeasuredCandidates, 'candidates');
  assert.equal(ACTIVE_EVIDENCE_UNITS.mixtureRiskCandidates, 'candidates');
  const ev = report.summary.configs.contrast.evidence;
  for (const key of ['comparisonObserved', 'comparisonMeasured', 'comparisonSupports', 'comparisonContradicts', 'comparisonWeak', 'comparisonPlaceholder', 'comparisonMeasuredCandidates', 'comparisonTwoViewsCandidates', 'mixtureObserved', 'mixtureRisk', 'mixtureRiskCandidates']) {
    assert.ok(Number.isSafeInteger(ev[key]) && ev[key] >= 0, `汇总缺少整数计数 ${key}`);
  }
  assert.ok(ev.comparisonPlaceholder >= 3, '非特写原图必须计入占位（不制造票）');
  assert.equal(ev.comparisonMeasuredCandidates >= ev.comparisonTwoViewsCandidates, true);
  assert.ok(report.summary.configs.guarded.evidence.mixtureRisk >= 1);
});

test('24-E Markdown：明确模拟渲染局限、单位分开、双视角入框、颜色与降级拆分', async () => {
  const f = await runCase({ demoteIds: ['r0'] });
  const md = formatActiveRoundMarkdown(f.report);
  for (const needle of [
    '每配置汇总', '配对比较', '机位与覆盖', '真实特写与逐视角证据', '颜色建议', '材质风险降级', '离线口径与限制',
    '模拟渲染', '不是实拍', '两种单位不得相加或互相代替', '双视角入框',
  ]) assert.ok(md.includes(needle), `Markdown 缺少：${needle}`);
  // 分母为 0 时 Markdown 必须写 null（用无有效圆板的样本覆盖这条）。
  const emptyRun = await runCase({ candidates: (base) => [oldWinnerDef(base)] });
  const emptyMd = formatActiveRoundMarkdown(emptyRun.report);
  assert.ok(emptyMd.includes('null（分母 0）'), '分母 0 的比率必须写 null');
  for (const needle of ['内部观测视角', '内部实测视角', '内部确证视角', '内部反证视角', '内部实测候选(≥1)', '内部两非共线实测候选', '观测视角', '支持视角', '反证视角', '弱读视角', '占位视角', '适用视角', '不适用视角', '风险率']) {
    assert.ok(md.includes(needle), `Markdown 缺少单位列：${needle}`);
  }
  assert.equal(md.includes('降级正确'), true);
  assert.equal(md.includes('降级错误'), true);
  assert.equal(md.includes('不可核实'), true);
  const stdout = formatStdoutSummary(f.report);
  assert.ok(stdout.includes('Phase 24-E'));
  assert.ok(stdout.includes('legacy → active'));
});

test('24-E 落盘：writeReportFiles 只写指定文件', async () => {
  const f = await runCase();
  const jsonPath = path.join('out/phase24/e', 'tmp-active-round.json');
  const mdPath = path.join('out/phase24/e', 'tmp-active-round.md');
  try {
    const written = writeReportFiles(f.report, { json: jsonPath, md: mdPath, rootDir: ROOT });
    assert.equal(written.length, 2);
    const parsed = JSON.parse(fs.readFileSync(path.join(ROOT, jsonPath), 'utf8'));
    assert.equal(parsed.schema, REPORT_SCHEMA);
    assert.ok(fs.readFileSync(path.join(ROOT, mdPath), 'utf8').includes('Phase 24-E'));
  } finally {
    fs.rmSync(path.join(ROOT, jsonPath), { force: true });
    fs.rmSync(path.join(ROOT, mdPath), { force: true });
    if (fs.existsSync(TMP_DIR) && !fs.readdirSync(TMP_DIR).length) fs.rmdirSync(TMP_DIR);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// 8) 校验器 / 统计函数的单元测试
// ─────────────────────────────────────────────────────────────────────────────

test('24-E 校验器：24-A 计划必须三张、photoId 唯一、不同方向、zoom>1、覆盖只指有效候选', () => {
  const grid = makeGrid(baselineModel());
  const nominalCamera = ({ az, el }) => nominalCam({ dims: dimsOf(), az, el });
  const shot = (pose, mutate = (s) => s, photoId = null) => {
    const nominal = nominalCam({ dims: dimsOf(), az: pose.az, el: pose.el });
    return mutate({
      photoId: photoId ?? pose.photoId, az: pose.az, el: pose.el, size: ACTIVE_SIZE,
      cam: { ...nominal, hw: nominal.hw / 2, hh: nominal.hw / 2 }, zoom: 2, coveredIds: [],
    });
  };
  const ok = { shots: ACTIVE_POSES.map((p) => shot(p)), diagnostics: { applicable: true } };
  const out = validateActivePlan(ok, { grid, size: ACTIVE_SIZE, candidates: [], nominalCamera });
  assert.equal(out.shots.length, 3);
  assert.equal(out.shots[0].nominal.hw > 0, true);

  const dupId = { shots: ACTIVE_POSES.map((p, i) => shot(p, (s) => s, i === 1 ? ACTIVE_POSES[0].photoId : null)), diagnostics: {} };
  assert.throws(() => validateActivePlan(dupId, { grid, size: ACTIVE_SIZE, candidates: [], nominalCamera }), /photoId 重复/);

  const sameDir = { shots: ACTIVE_POSES.map((p) => shot({ az: 0, el: 0 }, (s) => s, `dup-${p.photoId}`)), diagnostics: {} };
  assert.throws(() => validateActivePlan(sameDir, { grid, size: ACTIVE_SIZE, candidates: [], nominalCamera }), /同方向/);

  const badZoom = { shots: ACTIVE_POSES.map((p) => shot(p, (s) => ({ ...s, zoom: 1 }))), diagnostics: {} };
  assert.throws(() => validateActivePlan(badZoom, { grid, size: ACTIVE_SIZE, candidates: [], nominalCamera }), /zoom/);

  const badCover = { shots: ACTIVE_POSES.map((p) => shot(p, (s) => ({ ...s, coveredIds: ['nope'] }))), diagnostics: {} };
  assert.throws(() => validateActivePlan(badCover, { grid, size: ACTIVE_SIZE, candidates: [], nominalCamera }), /物理有效 round/);

  assert.deepEqual(validateActivePlan({ shots: [], diagnostics: { applicable: false } }, { grid, size: ACTIVE_SIZE, candidates: [], nominalCamera }).shots, []);
});

test('24-E 校验器：24-D 回包必须逐候选覆盖、comparison 合法、计数真实', () => {
  const grid = makeGrid(baselineModel(), { views: [...ORIGINAL_VIEWS, ['active-0', [0, 0.5, 0.866]], ['active-1', [0.75, 0.5, -0.433]], ['active-2', [-0.75, 0.5, -0.433]]] });
  const candidates = [{ id: 'c1' }];
  const shots = [{ photoId: 'active-0' }, { photoId: 'active-1' }, { photoId: 'active-2' }];
  const entry = (over = {}) => ({
    supported: true, score: 0.9, reason: 'cf-supported', evidence: ['active-0', 'active-1'],
    views: [
      { photoId: 'active-0', state: 'supports', reason: 'cf', measured: 4, comparison: { state: 'supports', reason: 'cf', measured: 4 } },
      { photoId: 'front', state: 'unusable', reason: 'not-closeup', measured: 0, comparison: { state: 'unusable', reason: 'not-closeup' } },
    ],
    ...over,
  });
  const good = { byId: new Map([['c1', entry()]]), stats: { modelsRendered: 2, viewsRendered: 6 } };
  assert.equal(validateRoundRenders(good, { candidates, shots, context: 'x' }).byId.size, 1);

  assert.throws(() => validateRoundRenders({ byId: new Map(), stats: good.stats }, { candidates, shots, context: 'x' }), /缺少候选|覆盖/);
  assert.throws(
    () => validateRoundRenders({ byId: new Map([['c1', entry()], ['ghost', entry()]]), stats: good.stats }, { candidates, shots, context: 'x' }),
    /多出非请求候选/,
  );
  assert.throws(
    () => validateRoundRenders({ byId: new Map([['c1', entry({ evidence: ['active-0'] })]]), stats: good.stats }, { candidates, shots, context: 'x' }),
    /单视角|少于两条/,
  );
  assert.throws(
    () => validateRoundRenders({ byId: new Map([['c1', entry({ evidence: ['front', 'side'] })]]), stats: good.stats }, { candidates, shots, context: 'x' }),
    /非主动特写/,
  );
  assert.throws(
    () => validateRoundRenders({ byId: new Map([['c1', entry({ views: [{ photoId: 'active-0', state: 'supports' }] })]]), stats: good.stats }, { candidates, shots, context: 'x' }),
    /comparison/,
  );
  assert.throws(
    () => validateRoundRenders({ byId: new Map([['c1', entry()]]), stats: { modelsRendered: 1, viewsRendered: 1 } }, { candidates, shots, context: 'x' }),
    /modelsRendered/,
  );
});

test('24-E 分组一致性：contrast 改色 / guarded 改几何 / 升级支持 → 显式失败', () => {
  const evidence = { supported: true, score: 0.8, reason: 'ok', evidence: ['a', 'b'], views: [{ photoId: 'a', state: 'supports', measured: 3 }] };
  const decision = (colors, ev = evidence) => ({
    selectedId: null,
    stats: { attempted: 1, valid: 1, ordinary: 0, repair: 1, errors: [] },
    candidates: [{
      id: 'c1', kind: 'round', source: 'repair', model: { parts: [{ id: 'b', part: '3020', color: 4, at: [0, 0, 0] }] },
      removedIds: [], addedIds: ['r0'], physical: { valid: true, reasons: [] },
      colors: { parts: colors }, evidence: ev,
    }],
  });
  const entry = (over = {}) => ({ id: 'r0', color: 4, confidence: 0.9, supported: true, reason: 'c', evidence: [], ...over });
  const active = decision([entry()]);
  const contrast = decision([entry()]);
  const guarded = decision([entry({ supported: false, transparentAmbiguity: true })]);
  assert.equal(assertActiveGroupsConsistent({ decisions: { active, contrast, guarded }, context: 'x' }), true);

  const contrastColorChanged = decision([entry({ color: 9 })]);
  assert.throws(() => assertActiveGroupsConsistent({ decisions: { active, contrast: contrastColorChanged, guarded }, context: 'x' }), /颜色与 active/);

  const guardedGeometryDrift = decision([entry({ supported: false })], { ...evidence, score: 0.1 });
  assert.throws(() => assertActiveGroupsConsistent({ decisions: { active, contrast, guarded: guardedGeometryDrift }, context: 'x' }), /几何证据/);

  const upgraded = decision([entry({ supported: true, color: null })]);
  const unsupportedContrast = decision([entry({ supported: false, color: null })]);
  assert.throws(
    () => assertActiveGroupsConsistent({ decisions: { active: unsupportedContrast, contrast: unsupportedContrast, guarded: upgraded }, context: 'x' }),
    /升级/,
  );

  const droppedRow = decision([]);
  assert.throws(() => assertActiveGroupsConsistent({ decisions: { active, contrast, guarded: droppedRow }, context: 'x' }), /颜色行/);
});

test('24-E 同像素闸门：缓冲不同 / 追加机位不同 / 复用同一网格 → 失败', () => {
  const grid = makeGrid(baselineModel());
  const shots = ACTIVE_POSES.map((p) => {
    const nominal = nominalCam({ dims: dimsOf(), az: p.az, el: p.el });
    return { photoId: p.photoId, az: p.az, el: p.el, size: ACTIVE_SIZE, zoom: 2, cam: { ...nominal, hw: nominal.hw / 2, hh: nominal.hw / 2 }, coveredIds: [] };
  });
  const views = closeupViewsOf(shots);
  const derive = (list) => {
    const g = Object.create(grid);
    Object.defineProperty(g, 'colorViews', { value: [...grid.colorViews, ...list], enumerable: false });
    return g;
  };
  const active = derive(views.map((v) => ({ ...v })));
  const contrast = derive(views.map((v) => ({ ...v })));
  const guarded = derive(views.map((v) => ({ ...v })));
  assert.equal(assertSamePixels({ active, contrast, guarded }, { activeViews: views, context: 'x' }), true);

  const freshPixels = views.map((v) => ({ ...v, mask: new Uint8Array(v.mask.length).fill(1) }));
  const wrongPixels = derive(freshPixels);
  assert.throws(() => assertSamePixels({ active, contrast: wrongPixels, guarded }, { activeViews: views, context: 'x' }), /同像素|像素缓冲/);

  const otherIds = derive(views.map((v, i) => ({ ...v, photoId: `other-${i}` })));
  assert.throws(() => assertSamePixels({ active, contrast: otherIds, guarded }, { activeViews: views, context: 'x' }), /追加机位/);

  assert.throws(() => assertSamePixels({ active, contrast: active, guarded }, { activeViews: views, context: 'x' }), /同一个网格对象/);
});

test('24-E 统计：comparison 与 mixture 只计物理有效 round，占位不投票，单位分开', () => {
  const result = {
    views: [{ photoId: 'o1', dir: [0, 0, 1] }, { photoId: 'o2', dir: [1, 0, 0] }, { photoId: 'a1', dir: [0, 0.5, 0.866] }],
    rows: [
      {
        kind: 'round', physicalValid: true,
        evidence: { supported: true, views: [
          { photoId: 'o1', measured: 4, comparison: { state: 'unusable', reason: 'not-closeup', measured: 0 } },
          { photoId: 'a1', measured: 5, comparison: { state: 'supports', reason: 'cf', measured: 5 } },
        ] },
        colors: { parts: [
          { id: 'r0', color: 4, supported: false, views: [{ photoId: 'a1', mixture: { risk: true, applicable: true } }] },
          { id: 'r1', color: 4, supported: true, views: [{ photoId: 'a1', mixture: { risk: false, applicable: true } }] },
        ] },
      },
      { kind: 'round', physicalValid: false, evidence: { supported: false, views: [{ photoId: 'a1', measured: 4, comparison: { state: 'supports', reason: 'cf', measured: 4 } }] } },
      { kind: 'ordinary', physicalValid: true, evidence: { supported: false, views: [] } },
    ],
  };
  const s = comparisonStatsOf(result);
  assert.equal(s.comparisonPlaceholder, 1, '非特写原图是占位，不算观测');
  assert.equal(s.comparisonObserved, 1, '只有真实特写算观测（物理无效行不计）');
  assert.equal(s.comparisonMeasured, 1);
  assert.equal(s.comparisonSupports, 1);
  assert.equal(s.comparisonMeasuredCandidates, 1);
  assert.equal(s.comparisonTwoViewsCandidates, 0, '单视角实测不算双视角');
  assert.equal(s.mixtureObserved, 2);
  assert.equal(s.mixtureRisk, 1);
  assert.equal(s.mixtureClear, 1);
  assert.equal(s.mixtureRiskCandidates, 1);
});

// ─────────────────────────────────────────────────────────────────────────────
// 9) 运行级：模块缺失 / 未知模型 / 缺依赖 / 空集
// ─────────────────────────────────────────────────────────────────────────────

test('24-E 运行级：未知模型报错，模块缺失给 MODULE_MISSING，缺依赖点名', async () => {
  await assert.rejects(
    () => runActiveRoundEval({ models: ['nope'], catalog: CATALOG, deps: fixture().deps }),
    /未知模型/,
  );
  await assert.rejects(
    () => loadActiveModules({ dir: path.join(ROOT, 'out/phase24/e/definitely-missing') }),
    (err) => err.code === 'MODULE_MISSING' && /缺少 Phase 24 模块/.test(err.message),
  );
  const deps = fixture().deps;
  delete deps.compareRoundRenders;
  await assert.rejects(
    () => runActiveRoundEval({ specs: [specOf()], catalog: CATALOG, deps }),
    /compareRoundRenders/,
  );
  await assert.rejects(
    () => runActiveRoundEval({ models: [], catalog: CATALOG, deps: fixture().deps }),
    /空集|至少给一个/,
  );
});

test('24-E 常量与 CLI 帮助文本契约', async () => {
  assert.equal(ACTIVE_SIZE, 1280);
  assert.equal(ACTIVE_BUDGET, 3);
  assert.equal(MAX_ACTIVE_VIEWS, 8);
  assert.deepEqual([...CONFIG_KEYS], ['original', 'legacy', 'active', 'contrast', 'guarded']);
  assert.deepEqual([...ACTIVE_CONFIG_KEYS], ['legacy', 'active', 'contrast', 'guarded']);
  assert.equal(ACTIVE_MODULES.length, 4);
  assert.deepEqual(ACTIVE_MODULES.map((m) => m.export).sort(), ['compareRoundRenders', 'planActiveRoundShots', 'reviewRoundMaterial', 'scoreRoundHypothesis']);
  const mod = await import('../tools/eval-active-round.mjs');
  for (const needle of ['--suite', '--models', '--json', '--md', '--help']) assert.ok(mod.USAGE.includes(needle), `USAGE 缺少 ${needle}`);
  for (const needle of ['模拟', '不是实拍']) assert.ok(mod.LIMITS.some((l) => l.includes(needle)), `LIMITS 缺少 ${needle}`);
});

test('24-E evaluateSample 可直接调用并返回同一结构', async () => {
  const f = fixture();
  const sample = await evaluateSample({ spec: specOf(), catalog: CATALOG, d: f.deps });
  assert.equal(sample.ok, true);
  assert.equal(sample.id, 'fixture');
  assert.equal(sample.legacyShots.length, 3);
  assert.equal(sample.shots.length, 3);
  assert.deepEqual(sample.order.slice(0, 5), ['diagnose', 'freeze', 'planLegacy', 'closeupPlanLegacy', 'planActive']);
  assert.equal(sample.coverage.active.coveredAll, 1);
  assert.equal(sample.renderStats.compareRoundRenders.modelsRendered, 2);
});
