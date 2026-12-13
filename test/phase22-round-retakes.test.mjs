// Phase 22-D：圆板补拍离线评测 CLI 的夹具测试。
//
// 全部夹具都是本文件注入的合成控制：基线 / 候选 / 参考模型 / 22-A 规划 / 22-B 原生视图 /
// 22-C 冻结与复放 / 隔离渲染均在进程内构造，零真值文件、零照片文件、零 out 读取。
// 22-A/22-B/22-C 尚未落地也不影响：测试直接注入符合契约的替身，验证的是**顺序、隔离、对齐、
// 错误口径与统计分母**，不是圆板检测或颜色准确率。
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
  runRoundRetakesEval, evaluateSample, loadRoundRetakeModules, assertNoReferenceLeak,
  validateRoundPlan, validateNativeViews, validateRenderedViews, assertReplayStability,
  photoManifestOf, roundEvidenceOf, formatRoundRetakeMarkdown, formatStdoutSummary, writeReportFiles,
  CONFIG_KEYS, RETAKE_CONFIG_KEYS, RENDER_SIZES, MAX_TOTAL_VIEWS, RETAKE_BUDGET,
} from '../tools/eval-round-retakes.mjs';
import { CATALOG } from './helpers/structure-fixture.mjs';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

const ORIGINAL_VIEWS = [['front', [0, 0, 1]], ['side', [1, 0, 0]], ['back', [0, 0, -1]]];
const P = (id, part, color, at) => ({ id, part, color, at: [...at], rot: 0, step: 1, status: 'inferred' });

const POSE = (photoId, az, el) => ({ photoId, az, el });
const FIXED_POSES = [POSE('retake-45-30', 45, 30), POSE('retake-165-30', 165, 30), POSE('retake-285-30', 285, 30)];
// 推荐组与固定组共享两个 photoId（同一位姿），另加一个新机位：跨组重复必须允许、渲染按并集去重。
const PLANNED_POSES = [POSE('retake-45-30', 45, 30), POSE('retake-165-30', 165, 30), POSE('retake-105-30', 105, 30)];
const UNION_IDS = ['retake-45-30', 'retake-165-30', 'retake-285-30', 'retake-105-30'];

/** 与 retake-visibility.makeRetakeCamera 同口径的方向（el 限幅 ±89.9）。 */
function dirOf(az, el) {
  const a = ((az % 360) * Math.PI) / 180;
  const e = (Math.max(-89.9, Math.min(89.9, el)) * Math.PI) / 180;
  return [Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)];
}

/** 基线：一块 2×4 底板 + 上方一块 2×4 板（顶板将被替换为 8 颗 1×1 圆板）。 */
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

const truthModel = () => ({
  format: 'brickbuild',
  parts: [P('B', '3020', 4, [0, 0, 0]), ...roundParts(4)],
});

function makeGrid(model) {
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
    value: ORIGINAL_VIEWS.map(([photoId, dir]) => ({ photoId, cam: { dir }, w: 320, h: 320 })),
    writable: true, configurable: true, enumerable: false,
  });
  return grid;
}

function dimsOfTruth(truth) {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const part of truth.parts) {
    for (const b of partBoxes(part, CATALOG.parts[part.part])) {
      lo[0] = Math.min(lo[0], b.x0); hi[0] = Math.max(hi[0], b.x1);
      lo[1] = Math.min(lo[1], b.y0); hi[1] = Math.max(hi[1], b.y1);
      lo[2] = Math.min(lo[2], b.z0); hi[2] = Math.max(hi[2], b.z1);
    }
  }
  return { xStuds: hi[0] - lo[0], yPlates: hi[1] - lo[1], zStuds: hi[2] - lo[2] };
}

function specOf(truth) {
  return {
    id: 'fixture', photos: 'fixture.photos.json', dir: 'fixture-photos',
    dims: dimsOfTruth(truth), truth: 'fixture.truth.json',
    nature: 'synthetic-photos', truthKind: 'declared-truth', note: '进程内合成控制',
  };
}

/** 8 颗 4073 覆盖原顶板占据的每一格；彩色版本只改颜色。 */
const roundCandidate = (base, {
  id = 'c-round', rawColor = 0, coloredColor = 4, physical = { valid: true, reasons: [] },
  supported = true, colored = true, colors = null, eligible = null,
} = {}) => {
  const added = roundParts(rawColor);
  const model = { format: 'brickbuild', parts: [base.parts[0], ...added] };
  return {
    id, kind: 'round', source: 'repair', model,
    removedIds: ['A'], addedIds: added.map((p) => p.id),
    physical: { valid: physical.valid, reasons: [...physical.reasons] },
    eligible: eligible === null ? physical.valid === true : eligible,
    evidence: { supported, score: supported ? 0.8 : 0, reason: supported ? 'synthetic-pixels' : 'synthetic-reject', evidence: ['front', 'side'] },
    colors: colors ?? {
      parts: added.map((p) => ({
        id: p.id, color: 4, confidence: 0.9, supported: true,
        reason: 'synthetic-color', evidence: ['front', 'side'],
      })),
    },
    coloredModel: colored ? { format: 'brickbuild', parts: [base.parts[0], ...roundParts(coloredColor)] } : null,
  };
};

/** 「旧赢家」：非圆板普通候选，模型与基线逐件相同（空差集），在原算法里被选中。 */
const oldWinnerCandidate = (base) => ({
  id: 'c-old', kind: 'multilayer', source: 'ordinary',
  model: { format: 'brickbuild', parts: base.parts.map((p) => ({ ...p })) },
  removedIds: [], addedIds: [],
  physical: { valid: true, reasons: [] },
  eligible: true,
  evidence: { supported: false, score: 0, reason: 'old-winner', evidence: [] },
  colors: null,
  coloredModel: null,
});

const viewIdsOf = (grid) => (Array.isArray(grid?.colorViews) ? grid.colorViews.map((v) => v.photoId) : []);
const dirsOf = (grid) => new Map((grid?.colorViews || []).map((v) => [v.photoId, v.cam?.dir]));

/** 从观测网格里挑两条非共线 photoId（22-A 的证据口径，|dot| <= 0.9）。 */
function pickNonCollinear(grid) {
  const views = Array.isArray(grid?.colorViews) ? grid.colorViews : [];
  for (let i = 0; i < views.length; i++) {
    for (let j = i + 1; j < views.length; j++) {
      const a = views[i].cam?.dir;
      const b = views[j].cam?.dir;
      if (!Array.isArray(a) || !Array.isArray(b)) continue;
      const dot = Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2]);
      if (dot <= 0.9 + 1e-9) return [views[i].photoId, views[j].photoId];
    }
  }
  throw new Error('fixture: 观测网格里找不到非共线双视角（夹具缺陷）');
}

function statsOf(rows) {
  return {
    attempted: rows.length,
    valid: rows.filter((r) => r.physical?.valid === true).length,
    ordinary: rows.filter((r) => r.source === 'ordinary').length,
    repair: rows.filter((r) => r.source === 'repair').length,
    errors: [],
  };
}

/** 22-B 的默认替身：派生网格（原型继承），原生分辨率提升到 640，附 sourceSize。 */
function defaultNative(grid, { w = 640, h = 640, sourceSize = [1024, 768] } = {}) {
  const derived = Object.create(grid);
  Object.defineProperty(derived, 'colorViews', {
    value: grid.colorViews.map((v) => ({ photoId: v.photoId, cam: { dir: [...v.cam.dir] }, w, h })),
    writable: true, configurable: true, enumerable: false,
  });
  return {
    grid: derived,
    details: grid.colorViews.map((v) => ({
      photoId: v.photoId, original: [320, 320], native: [w, h], sourceSize: [...sourceSize],
      changed: true, method: 'fixture-native',
    })),
  };
}

/** 默认渲染替身：按请求机位返回真实尺寸的图像/相机；记录入参。 */
function defaultRender(truth, log, renderArgs) {
  return async (args) => {
    log.push(`render:${args.size}`);
    renderArgs.push({
      size: args.size,
      keys: Object.keys(args).sort(),
      poses: args.poses.map((p) => p.photoId),
      modelIsTruth: args.model === truth,
    });
    return args.poses.map((pose) => ({
      photoId: pose.photoId, az: pose.az, el: pose.el, roll: 0,
      w: args.size, h: args.size,
      cam: { dir: dirOf(pose.az, pose.el) },
      mask: new Uint8Array(args.size * args.size).fill(1),
      colorImg: new Uint8Array(3 * args.size * args.size).fill(128),
      method: 'fixture-render',
    }));
  };
}

/**
 * 建一个完整可注入环境。
 *  - `candidates(base)`：冻结池候选（可含物理无效圆板 / 旧赢家）。
 *  - `plan`：对象或函数（22-A 回包）。
 *  - `selectFor(viewIds, candidateIds)`：复放时按观测网格选谁（默认第一个候选）。
 *  - `drift(grid, rows)`：复放时故意制造漂移（错误路径测试）。
 *  - `native` / `render`：覆盖 22-B / 渲染替身。
 */
function fixture({
  truth = truthModel(),
  candidates = (base) => [roundCandidate(base)],
  plan = { fixed: FIXED_POSES, planned: PLANNED_POSES, diagnostics: { applicable: true, reason: 'fixture' } },
  selectFor = null,
  drift = null,
  native = null,
  render = null,
  photos = null,
  evidenceViews = null,
  baseline = null,
} = {}) {
  const log = [];
  const replayGrids = [];
  const planArgs = [];
  const nativeArgs = [];
  const renderArgs = [];
  const base = baseline ?? baselineModel();
  const grid = makeGrid(base);
  const pool = candidates(base);

  const deps = {
    diagnoseSample: async () => {
      log.push('diagnose');
      return {
        visualHull: {
          enabled: true, degraded: false, model: base, grid, voxelCount: 1,
          dimsSource: 'declared', strategyUsed: 'fixture',
        },
      };
    },
    readTruth: () => { log.push('readTruth'); return truth; },
    readPhotos: (spec) => photos ?? ({ format: 'brickbuild-photos', photos: grid.colorViews.map((v) => ({ id: v.photoId, file: `${spec.id}-${v.photoId}.jpg` })) }),
    freezeRoundPool: (args) => {
      log.push('freeze');
      if (args.model !== base) throw new Error('fixture: freeze 收到不同模型');
      return {
        candidates: pool,
        replay: (observationGrid) => {
          log.push('replay');
          replayGrids.push(observationGrid);
          const rows = pool.map((cand) => ({
            ...cand,
            removedIds: [...cand.removedIds],
            addedIds: [...cand.addedIds],
            physical: { valid: cand.physical.valid, reasons: [...cand.physical.reasons] },
            evidence: { ...cand.evidence },
          }));
          const pair = pickNonCollinear(observationGrid);
          for (const row of rows) {
            if (row.kind !== 'round' || row.physical.valid !== true) continue;
            row.evidence = {
              ...row.evidence,
              evidence: pair.slice(),
              views: evidenceViews
                ? evidenceViews(observationGrid, row, pair)
                : [
                  { photoId: pair[0], state: row.evidence.supported ? 'supports' : 'contradicts', reason: 'fixture', measured: 4, support: 3, contra: 0 },
                  { photoId: pair[1], state: row.evidence.supported ? 'supports' : 'contradicts', reason: 'fixture', measured: 4, support: 3, contra: 0 },
                ],
            };
          }
          if (drift) drift(observationGrid, rows);
          const ids = rows.map((r) => r.id);
          const eligible = rows.filter((r) => r.eligible === true && r.physical.valid === true && r.kind !== 'variant').map((r) => r.id);
          const wanted = selectFor ? selectFor(viewIdsOf(observationGrid), ids) : (eligible[0] ?? null);
          const chosen = wanted === null ? null : rows.find((r) => r.id === wanted) ?? null;
          if (wanted !== null && !chosen) throw new Error(`fixture: 复放想选 ${wanted}，但候选里没有`);
          return {
            baseline: base,
            selected: chosen ? (chosen.coloredModel ?? chosen.model) : base,
            selectedId: chosen ? chosen.id : null,
            candidates: rows,
            stats: statsOf(rows),
          };
        },
      };
    },
    planRoundRetakes: (args) => {
      log.push('plan');
      planArgs.push(args);
      return typeof plan === 'function' ? plan(args) : plan;
    },
    loadNativeRoundViews: (args) => {
      log.push('native');
      nativeArgs.push(args);
      return native ? native(grid) : defaultNative(grid);
    },
    renderRetakeViews: render ? render(truth, log, renderArgs) : defaultRender(truth, log, renderArgs),
    makeRetakeCamera: ({ az, el }) => ({ cx: 0, cy: 0, cz: 0, dir: dirOf(az, el), u_axis: [0, 0, 0], v_axis: [0, 0, 0], hw: 1, hh: 1 }),
    compareLocalParts,
    evaluateAgainstGroundTruth,
  };
  return { deps, log, replayGrids, planArgs, nativeArgs, renderArgs, base, grid, pool, truth };
}

async function runCase(opts = {}) {
  const f = fixture(opts);
  const spec = specOf(opts.truth ?? truthModel());
  const report = await runRoundRetakesEval({ specs: [spec], catalog: CATALOG, deps: f.deps });
  return { ...f, report, sample: report.samples[spec.id] };
}

const lastIndexOf = (list, value) => {
  let at = -1;
  list.forEach((x, i) => { if (x === value) at = i; });
  return at;
};

// ─────────────────────────────────────────────────────────────────────────────
// 1) 正确顺序 + 真值隔离
// ─────────────────────────────────────────────────────────────────────────────

test('22-D 顺序：诊断/冻结/规划/原生/渲染/复放各就位，评分在全部决策之后', async () => {
  const f = await runCase();
  const s = f.sample;
  assert.equal(s.ok, true, s.error);
  const order = s.order;
  const at = (x) => order.indexOf(x);
  assert.equal(order.filter((x) => x === 'diagnose').length, 1, '诊断只做一次');
  assert.equal(order.filter((x) => x === 'freeze').length, 1, '候选冻结只做一次');
  assert.equal(order.filter((x) => x === 'plan').length, 1, '规划只做一次');
  assert.equal(order.filter((x) => x === 'native').length, 1, '原生视图只做一次');
  assert.equal(order.filter((x) => x.startsWith('render:')).length, 2, '两个分辨率各渲染一次');
  assert.ok(at('diagnose') < at('freeze'));
  assert.ok(at('freeze') < at('plan'));
  assert.ok(at('plan') < at('native'));
  assert.ok(at('native') < at('readTruth:render'));
  assert.ok(at('readTruth:render') < at('render:320'));
  assert.ok(at('render:320') < at('render:1280'));
  const lastReplay = Math.max(...CONFIG_KEYS.map((k) => at(`replay:${k}`)));
  assert.ok(at('render:1280') < lastReplay, '复放必须在渲染之后');
  for (const key of CONFIG_KEYS) {
    assert.ok(at(`score:${key}`) > lastReplay, `${key} 的评分必须在全部决策冻结之后`);
    assert.ok(at(`frozen:${key}`) > lastReplay, `${key} 只能用已冻结的决策`);
  }
  // 每个配置恰好一次复放（六次）。
  assert.equal(f.replayGrids.length, CONFIG_KEYS.length);
});

test('22-D 隔离：规划/原生/复放入参不含参考件，渲染只拿白名单且 model 就是参考件', async () => {
  const f = await runCase();
  assert.equal(f.sample.ok, true, f.sample.error);
  // 规划入参：恰好四个键，且只含物理有效 round 的白名单字段（无 evidence / colors / 分数 / 真值）。
  const planArgs = f.planArgs[0];
  assert.deepEqual(Object.keys(planArgs).sort(), ['candidates', 'catalog', 'grid', 'model']);
  assert.equal(planArgs.model === f.truth, false, '规划输入不得是参考模型');
  for (const cand of planArgs.candidates) {
    assert.equal(cand.kind, 'round');
    assert.equal(cand.physical.valid, true);
    assert.deepEqual(Object.keys(cand).sort(), ['addedIds', 'id', 'kind', 'model', 'physical', 'removedIds']);
  }
  // 原生入参：只含 grid/manifest/dir，且不是参考件。
  const nativeArgs = f.nativeArgs[0];
  assert.deepEqual(Object.keys(nativeArgs).sort(), ['dir', 'grid', 'manifest']);
  assert.equal(nativeArgs.grid === f.grid, true);
  assert.equal(nativeArgs.dir, path.resolve(ROOT, 'fixture-photos'));
  // 复放入参：只收到观测网格（单个位置参数），绝不等于参考模型。
  for (const g of f.replayGrids) assert.notEqual(g, f.truth);
  // 渲染入参：白名单键、model 必须是参考件（模拟场景）。
  assert.equal(f.renderArgs.length, 2);
  for (const args of f.renderArgs) {
    assert.deepEqual(args.keys, ['catalog', 'dims', 'makeRetakeCamera', 'model', 'poses', 'size']);
    assert.equal(args.modelIsTruth, true, '隔离渲染必须以参考模型为唯一场景');
  }
  // 参考件泄漏闸门本身：对象引用、路径字符串、被禁字段都拒绝。
  const truth = f.truth;
  assert.throws(() => assertNoReferenceLeak({ truth }, [truth], 'x'), (e) => /参考模型|被禁止的字段/.test(e.message));
  assert.throws(() => assertNoReferenceLeak({ p: 'a.truth.json' }, ['a.truth.json'], 'x'), (e) => e.message.includes('参考路径'));
  assert.throws(() => assertNoReferenceLeak({ nested: { reference: truth } }, [null], 'x'), (e) => e.message.includes('被禁止的字段'));
});

// ─────────────────────────────────────────────────────────────────────────────
// 2) 机位与视角对齐
// ─────────────────────────────────────────────────────────────────────────────

test('22-D 对齐：并集去重渲染、两分辨率同机位、补拍只追加到原图网格', async () => {
  const f = await runCase();
  assert.equal(f.sample.ok, true, f.sample.error);
  // 渲染：固定 ∪ 推荐按 photoId 去重，保留 fixed 优先顺序。
  for (const args of f.renderArgs) assert.deepEqual(args.poses, UNION_IDS);
  assert.equal(f.renderArgs[0].size, RENDER_SIZES.low);
  assert.equal(f.renderArgs[1].size, RENDER_SIZES.high);
  // 配置网格：原视角顺序不变，补拍只追加三张。
  const originalIds = f.grid.colorViews.map((v) => v.photoId);
  const byKey = Object.fromEntries(CONFIG_KEYS.map((k, i) => [k, f.replayGrids[i]]));
  assert.deepEqual(viewIdsOf(byKey.original), originalIds);
  assert.deepEqual(viewIdsOf(byKey.native), originalIds, '原生配置保持原照片顺序/标定');
  assert.equal(byKey.native === f.grid, false, '原生必须是派生网格，不得原地改');
  assert.deepEqual(viewIdsOf(byKey.fixed320), [...originalIds, ...FIXED_POSES.map((p) => p.photoId)]);
  assert.deepEqual(viewIdsOf(byKey.fixed1280), [...originalIds, ...FIXED_POSES.map((p) => p.photoId)]);
  assert.deepEqual(viewIdsOf(byKey.planned320), [...originalIds, ...PLANNED_POSES.map((p) => p.photoId)]);
  assert.deepEqual(viewIdsOf(byKey.planned1280), [...originalIds, ...PLANNED_POSES.map((p) => p.photoId)]);
  // 跨组共享 photoId：planned 里 retake-45-30 / retake-165-30 与固定组同 photoId 同方向，只渲染一次。
  const retakeIds = f.sample.views.retake.map((p) => p.photoId);
  assert.deepEqual(retakeIds, UNION_IDS);
  assert.equal(new Set(retakeIds).size, UNION_IDS.length, '渲染机位必须去重');
  // 同一机位在两个分辨率下相机方向一致。
  for (const pose of f.sample.views.retake) {
    assert.deepEqual(pose.dirHigh, pose.dir);
    assert.ok(Math.abs(Math.hypot(...pose.dir) - 1) < 1e-9, '机位方向必须是单位向量');
  }
  // 补拍不追加到 native 网格。
  assert.equal(viewIdsOf(byKey.native).length, originalIds.length);
  assert.equal(viewIdsOf(byKey.fixed320).length, originalIds.length + RETAKE_BUDGET);
  assert.ok(viewIdsOf(byKey.fixed320).length <= MAX_TOTAL_VIEWS);
});

// ─────────────────────────────────────────────────────────────────────────────
// 3) 重复 / 缺失 / 错误 必须显式失败
// ─────────────────────────────────────────────────────────────────────────────

test('22-D 规划重复机位 / 张数不符 / 撞原视角 / 无 diagnostics → 样本失败', async () => {
  const dup = await runCase({
    plan: { fixed: [FIXED_POSES[0], FIXED_POSES[0], FIXED_POSES[2]], planned: PLANNED_POSES, diagnostics: {} },
  });
  assert.equal(dup.sample.ok, false);
  assert.ok(dup.sample.error.includes('机位重复') || dup.sample.error.includes('重复'), dup.sample.error);

  const short = await runCase({ plan: { fixed: FIXED_POSES.slice(0, 2), planned: PLANNED_POSES, diagnostics: {} } });
  assert.equal(short.sample.ok, false);
  assert.ok(short.sample.error.includes('恰好 3 张'), short.sample.error);

  const collide = await runCase({
    plan: { fixed: [POSE('front', 0, 0), FIXED_POSES[1], FIXED_POSES[2]], planned: PLANNED_POSES, diagnostics: {} },
  });
  assert.equal(collide.sample.ok, false);
  assert.ok(collide.sample.error.includes('撞上原视角'), collide.sample.error);

  const noDiag = await runCase({ plan: { fixed: FIXED_POSES, planned: PLANNED_POSES } });
  assert.equal(noDiag.sample.ok, false);
  assert.ok(noDiag.sample.error.includes('diagnostics'), noDiag.sample.error);
});

test('22-D 原生视图缺失 / 顺序错 / 尺寸不合法 / 改动原网格 → 样本失败', async () => {
  const missing = await runCase({
    native: (grid) => {
      const out = defaultNative(grid);
      return { grid: out.grid, details: out.details.slice(0, -1) };
    },
  });
  assert.equal(missing.sample.ok, false);
  assert.ok(missing.sample.error.includes('details 应为'), missing.sample.error);

  const reorder = await runCase({
    native: (grid) => {
      const out = defaultNative(grid);
      return { grid: out.grid, details: [...out.details].reverse() };
    },
  });
  assert.equal(reorder.sample.ok, false);
  assert.ok(reorder.sample.error.includes('顺序'), reorder.sample.error);

  const badPixel = await runCase({
    native: (grid) => {
      const out = defaultNative(grid);
      return { grid: out.grid, details: out.details.map((d) => ({ ...d, native: [0, 640] })) };
    },
  });
  assert.equal(badPixel.sample.ok, false);
  assert.ok(badPixel.sample.error.includes('正整数像素边长'), badPixel.sample.error);

  const upscaledNative = await runCase({
    native: (grid) => {
      const out = defaultNative(grid, { w: 2000, h: 2000, sourceSize: [1024, 768] });
      return out;
    },
  });
  assert.equal(upscaledNative.sample.ok, false);
  assert.ok(upscaledNative.sample.error.includes('原生不得插值放大'), upscaledNative.sample.error);

  const wrongOriginal = await runCase({
    native: (grid) => {
      const out = defaultNative(grid);
      return { grid: out.grid, details: out.details.map((d) => ({ ...d, original: [640, 640] })) };
    },
  });
  assert.equal(wrongOriginal.sample.ok, false);
  assert.ok(wrongOriginal.sample.error.includes('与原网格工作图'), wrongOriginal.sample.error);

  const mutated = await runCase({
    native: (grid) => {
      // 原地改原网格的机位方向（不改 w/h）：必须被「原网格不可变」闸门抓住。
      const out = defaultNative(grid);
      grid.colorViews[1].cam.dir[0] = 0.5;
      return out;
    },
  });
  assert.equal(mutated.sample.ok, false);
  assert.ok(mutated.sample.error.includes('改动了原网格'), mutated.sample.error);
});

test('22-D 真实照片清单：只传照片白名单字段，capture.reference 不再被误拦', async () => {
  const manifest = {
    format: 'brickbuild-photos', version: '1.2',
    note: '灯笼实物真值照片集',
    capture: { device: 'Smartphone', reference: '麦当劳餐垫', frontMarker: '+z', lighting: '室内' },
    photos: ORIGINAL_VIEWS.map(([id], i) => ({
      id, file: `${id}.jpg`, sha256: '0'.repeat(64), kind: 'exterior',
      azimuth: 45 + i, elevation: 30, roll: 270, subject: [0.27, 0.26, 0.31, 0.51],
      foregroundMask: 'fg.png', whiteRescue: true, symmetricRescue: false,
      note: '单张说明', model: 'should-not-pass',
    })),
  };
  const f = await runCase({ photos: manifest });
  assert.equal(f.sample.ok, true, f.sample.error);
  const passed = f.nativeArgs[0].manifest;
  assert.deepEqual(Object.keys(passed).sort(), ['format', 'photos', 'version']);
  for (const p of passed.photos) {
    assert.deepEqual(Object.keys(p).sort(), [
      'azimuth', 'elevation', 'file', 'foregroundMask', 'id', 'kind', 'roll', 'sha256',
      'subject', 'symmetricRescue', 'whiteRescue',
    ]);
    assert.equal(Object.hasOwn(p, 'note'), false, 'note 必须被剔除');
    assert.equal(Object.hasOwn(p, 'model'), false, 'model 必须被剔除');
  }
  // 闸门本身仍然有效：真把参考路径/模型塞进去照样失败。
  assert.throws(() => assertNoReferenceLeak({ photos: [{ p: 'x.truth.json' }] }, ['x.truth.json'], 'x'), /参考路径/);
  assert.throws(() => assertNoReferenceLeak({ photos: [{ from: f.truth }] }, [f.truth], 'x'), /参考模型/);
  // photoManifestOf 自身：缺 id / 重复 id / 空清单显式失败。
  assert.throws(() => photoManifestOf({ photos: [{ file: 'a.jpg' }] }), /必须是非空字符串/);
  assert.throws(() => photoManifestOf({ photos: [{ id: 'a' }, { id: 'a' }] }), /photoId 重复/);
  assert.throws(() => photoManifestOf({ photos: [] }), /非空数组/);
});

test('22-D 跨组同 photoId 不同机位 → 显式失败（不能按并集去重）', async () => {
  const f = await runCase({
    plan: {
      fixed: FIXED_POSES,
      planned: [POSE('retake-45-30', 45, 45), PLANNED_POSES[1], PLANNED_POSES[2]],
      diagnostics: {},
    },
  });
  assert.equal(f.sample.ok, false);
  assert.ok(f.sample.error.includes('无法按并集去重'), f.sample.error);
});

test('22-D 渲染错误（数量不符 / 尺寸被放大 / 夹带模型）→ 样本失败', async () => {
  const partial = await runCase({
    render: (truth, log, renderArgs) => async (args) => {
      const views = await defaultRender(truth, log, renderArgs)(args);
      return views.slice(0, -1);
    },
  });
  assert.equal(partial.sample.ok, false);
  assert.ok(partial.sample.error.includes('不符'), partial.sample.error);

  const upscaled = await runCase({
    render: (truth, log, renderArgs) => async (args) => {
      const views = await defaultRender(truth, log, renderArgs)(args);
      return views.map((v) => ({ ...v, w: args.size * 2, h: args.size * 2 }));
    },
  });
  assert.equal(upscaled.sample.ok, false);
  assert.ok(upscaled.sample.error.includes('禁止放大插值'), upscaled.sample.error);

  const leaky = await runCase({
    render: (truth, log, renderArgs) => async (args) => {
      const views = await defaultRender(truth, log, renderArgs)(args);
      return views.map((v) => ({ ...v, model: args.model }));
    },
  });
  assert.equal(leaky.sample.ok, false);
  assert.ok(leaky.sample.error.includes('夹带了 model'), leaky.sample.error);
});

// ─────────────────────────────────────────────────────────────────────────────
// 4) 无物理有效圆板：不规划、不渲染，只跑 original/native
// ─────────────────────────────────────────────────────────────────────────────

test('22-D 无物理有效圆板：不调用规划与渲染，四补拍配置为 null 并说明理由', async () => {
  const invalid = (base) => [roundCandidate(base, {
    physical: { valid: false, reasons: ['fixture-overlap'] },
    supported: false, colored: false, colors: null,
  })];
  const f = await runCase({ candidates: invalid });
  assert.equal(f.sample.ok, true, f.sample.error);
  assert.equal(f.sample.applicability.applicable, false);
  assert.equal(f.sample.applicability.reason, 'no-physically-valid-round-candidate');
  assert.equal(f.log.includes('plan'), false, '无有效圆板不得调用规划');
  assert.equal(f.log.filter((x) => x.startsWith('render:')).length, 0, '无有效圆板不得渲染');
  assert.equal(f.log.includes('readTruth') && f.log.indexOf('readTruth') < lastIndexOf(f.log, 'replay'), false,
    '无渲染时真值只能出现在决策冻结之后');
  for (const key of RETAKE_CONFIG_KEYS) assert.equal(f.sample.configs[key], null, `${key} 必须为 null`);
  assert.ok(f.sample.configs.original);
  assert.ok(f.sample.configs.native);
  assert.equal(f.sample.plan.fixed.length, 0);
  assert.equal(f.sample.plan.planned.length, 0);
  assert.equal(f.report.summary.applicable, 0);
  assert.deepEqual(f.report.summary.inapplicable, ['fixture']);
  assert.equal(f.report.summary.failed.length, 0, '零圆板是正常结果，不是失败');
});

// ─────────────────────────────────────────────────────────────────────────────
// 5) 错回包 → 显式失败
// ─────────────────────────────────────────────────────────────────────────────

test('22-D 候选漂移（模型 / 候选集合）→ 样本失败，不当弃权', async () => {
  const driftModel = await runCase({
    drift: (grid, rows) => {
      if (!viewIdsOf(grid).includes('retake-105-30')) return;
      rows[0].model = { format: 'brickbuild', parts: [...rows[0].model.parts, P('zz', '4073', 4, [0, 2, 0])] };
    },
  });
  assert.equal(driftModel.sample.ok, false);
  assert.ok(driftModel.sample.error.includes('漂移'), driftModel.sample.error);

  const driftSet = await runCase({
    drift: (grid, rows) => {
      if (viewIdsOf(grid).includes('retake-105-30')) rows.pop();
    },
  });
  assert.equal(driftSet.sample.ok, false);
  assert.ok(driftSet.sample.error.includes('漂移'), driftSet.sample.error);
});

test('22-D 旧赢家漂移 / stats.errors / 缺 replay → 样本失败', async () => {
  const oldDrift = await runCase({
    candidates: (base) => [oldWinnerCandidate(base), roundCandidate(base)],
    selectFor: (viewIds, ids) => (ids.includes('c-old')
      ? (viewIds.includes('retake-105-30') ? ids.find((id) => id !== 'c-old') : 'c-old')
      : ids[0]),
  });
  assert.equal(oldDrift.sample.ok, false);
  assert.ok(oldDrift.sample.error.includes('旧赢家漂移'), oldDrift.sample.error);

  const withErrors = fixture();
  const originalFreeze = withErrors.deps.freezeRoundPool;
  withErrors.deps.freezeRoundPool = (args) => {
    const out = originalFreeze(args);
    return {
      candidates: out.candidates,
      replay: (grid) => {
        const bad = out.replay(grid);
        bad.stats.errors.push('synthetic-source-error');
        return bad;
      },
    };
  };
  const spec = specOf(truthModel());
  const report = await runRoundRetakesEval({ specs: [spec], catalog: CATALOG, deps: withErrors.deps });
  assert.equal(report.samples[spec.id].ok, false);
  assert.ok(report.samples[spec.id].error.includes('stats.errors 非空'), report.samples[spec.id].error);

  const noReplay = fixture();
  noReplay.deps.freezeRoundPool = () => ({ candidates: noReplay.pool });
  const report2 = await runRoundRetakesEval({ specs: [spec], catalog: CATALOG, deps: noReplay.deps });
  assert.equal(report2.samples[spec.id].ok, false);
  assert.ok(report2.samples[spec.id].error.includes('replay 必须是同步函数'), report2.samples[spec.id].error);
});

// ─────────────────────────────────────────────────────────────────────────────
// 6) 零增益与同预算配对（分母严格）
// ─────────────────────────────────────────────────────────────────────────────

test('22-D 零增益是正常结果：补拍不改变选择时配对差为 0', async () => {
  const f = await runCase();
  assert.equal(f.sample.ok, true, f.sample.error);
  const pair = f.report.summary.pairs.fixed320VsPlanned320;
  assert.equal(pair.paired, 1);
  assert.equal(pair.selectedNetDeltaSum, 0);
  assert.equal(pair.better, 0);
  assert.equal(pair.worse, 0);
  assert.equal(pair.same, 1);
  assert.equal(f.sample.configs.fixed320.selectedNet, f.sample.configs.planned320.selectedNet);
  assert.equal(f.report.summary.failed.length, 0);
});

test('22-D 同预算固定 vs 智能：只配对两侧都成功的样本，净增差如实为负', async () => {
  const f = await runCase({
    selectFor: (viewIds, ids) => (viewIds.includes('retake-105-30') ? null : ids[0]),
  });
  assert.equal(f.sample.ok, true, f.sample.error);
  assert.equal(f.sample.configs.fixed320.selectedNet, 8);
  assert.equal(f.sample.configs.planned320.selectedNet, 0, '智能组弃权时净增必须为 0');
  const pair = f.report.summary.pairs.fixed320VsPlanned320;
  assert.equal(pair.paired, 1);
  assert.equal(pair.selectedNetDeltaSum, -8);
  assert.deepEqual([pair.better, pair.same, pair.worse], [0, 0, 1]);
  // 每配置汇总的分母 = 该配置成功评分的样本数（这里都是 1）。
  assert.equal(f.report.summary.configs.fixed320.samples, 1);
  assert.equal(f.report.summary.configs.planned320.samples, 1);
});

// ─────────────────────────────────────────────────────────────────────────────
// 7) 报告契约（JSON 结构 / Markdown 必含项 / 只写指定文件）
// ─────────────────────────────────────────────────────────────────────────────

test('22-D 汇总不混算：池净正候选与选中净正分开记录', async () => {
  const f = await runCase({ selectFor: (viewIds, ids) => (viewIds.includes('retake-105-30') ? null : ids[0]) });
  const fixed = f.report.summary.configs.fixed320;
  const planned = f.report.summary.configs.planned320;
  assert.equal(fixed.poolNetPositive, 1, '固定配置池里有 1 个物理有效净正候选');
  assert.equal(fixed.adoptedNetPositive, 1);
  assert.equal(fixed.selectedNetSum, 8);
  assert.equal(planned.poolNetPositive, 1, '智能配置的候选池同样有净正候选');
  assert.equal(planned.adoptedNetPositive, 0, '但实际选中是弃权：选中净增为 0');
  assert.equal(planned.selectedNetSum, 0);
});

test('22-D 几何实测分开统计：单次弱证据也算实测，但不等于支持', async () => {
  const weak = await runCase({
    candidates: (base) => [roundCandidate(base, { supported: false, eligible: false })],
    evidenceViews: (grid, row, pair) => [{ photoId: pair[0], state: 'weak', reason: 'too-few-supporting-samples', measured: 3, support: 0, contra: 0 }],
  });
  assert.equal(weak.sample.ok, true, weak.sample.error);
  const e = roundEvidenceOf(weak.sample.configs.original);
  assert.equal(e.roundValid, 1);
  assert.equal(e.roundMeasured, 1, 'measured>0 的 weak 视角必须计入几何实测');
  assert.equal(e.roundMeasuredTwoViews, 0, '只有一台机位量到点，不是两非共线可测');
  assert.equal(e.roundSupported, 0, '弱证据不是支持');
  assert.equal(e.roundUnsupported, 1);
  assert.equal(e.roundContradicted, 0);
  // 汇总与 Markdown 同口径。
  assert.equal(weak.report.summary.configs.original.round.roundMeasured, 1);
  assert.equal(weak.report.summary.configs.original.round.roundSupported, 0);
  const md = formatRoundRetakeMarkdown(weak.report);
  assert.ok(md.includes('几何实测(≥1)'), 'Markdown 必须有几何实测列');
  assert.ok(md.includes('两非共线可测'), 'Markdown 必须有两非共线可测列');
});

test('22-D 真实可测但不支持：两非共线机位都测到点，仍计未受支持', async () => {
  const f = await runCase({
    candidates: (base) => [roundCandidate(base, { supported: false, eligible: false })],
    evidenceViews: (grid, row, pair) => [
      { photoId: pair[0], state: 'weak', reason: 'too-few-supporting-samples', measured: 5, support: 1, contra: 4 },
      { photoId: pair[1], state: 'weak', reason: 'too-few-supporting-samples', measured: 6, support: 2, contra: 4 },
    ],
  });
  assert.equal(f.sample.ok, true, f.sample.error);
  const e = roundEvidenceOf(f.sample.configs.original);
  assert.equal(e.roundMeasured, 1);
  assert.equal(e.roundMeasuredTwoViews, 1, '两台非共线机位都测到点');
  assert.equal(e.roundSupported, 0, '可测不等于受支持');
  assert.equal(e.roundUnsupported, 1);
});

test('22-D 强反证与实测分开：contradicts 计入实测与反证，不计入支持', async () => {
  const f = await runCase({
    candidates: (base) => [roundCandidate(base, { supported: false, eligible: false })],
    evidenceViews: (grid, row, pair) => [
      { photoId: pair[0], state: 'contradicts', reason: 'corner-filled', measured: 4, support: 0, contra: 4 },
      { photoId: pair[1], state: 'contradicts', reason: 'corner-filled', measured: 3, support: 0, contra: 3 },
    ],
  });
  assert.equal(f.sample.ok, true, f.sample.error);
  const e = roundEvidenceOf(f.sample.configs.original);
  assert.equal(e.roundMeasured, 1);
  assert.equal(e.roundMeasuredTwoViews, 1);
  assert.equal(e.roundContradicted, 1);
  assert.equal(e.roundSupported, 0);
  assert.equal(f.report.summary.configs.original.round.roundContradicted, 1);
});

test('22-D 报告契约：samples[id] 含 plan/nativeDetails/configs，各配置直接用 runSample 结构', async () => {
  const f = await runCase();
  assert.equal(f.sample.ok, true, f.sample.error);
  for (const key of ['id', 'plan', 'nativeDetails', 'configs']) assert.ok(Object.hasOwn(f.sample, key), `样本缺少 ${key}`);
  assert.deepEqual(Object.keys(f.sample.configs).sort(), [...CONFIG_KEYS].sort());
  const original = f.sample.configs.original;
  for (const key of ['rows', 'summary', 'views', 'baseline', 'selectedId', 'selectedNet', 'selectedMetrics', 'selectedParts', 'delta', 'stats', 'diagnosis', 'revalidation']) {
    assert.ok(Object.hasOwn(original, key), `configs.original 缺少 ${key}`);
  }
  assert.ok(original.summary.color, 'configs.*.summary.color 必须保留');
  assert.deepEqual(original.views.map((v) => v.photoId), ORIGINAL_VIEWS.map(([id]) => id));
  // nativeDetails 原样保留 22-B 的 sourceSize，不重算。
  for (const d of f.sample.nativeDetails) {
    assert.deepEqual(d.sourceSize, [1024, 768]);
    assert.deepEqual(d.original, [320, 320]);
  }
  // 决策摘要：六配置均有、候选 id 一致。
  assert.equal(Object.keys(f.sample.decisions).length, CONFIG_KEYS.length);
  const ids = new Set(f.sample.decisions.original.candidateIds);
  for (const key of CONFIG_KEYS) {
    assert.deepEqual(new Set(f.sample.decisions[key].candidateIds), ids);
  }
});

test('22-D Markdown 覆盖要求的口径项，并可只写指定文件', async () => {
  const f = await runCase();
  const md = formatRoundRetakeMarkdown(f.report);
  for (const needle of [
    '原图像素与实际机位', 'cam.dir', '原生分辨率', 'sourceSize', '补拍机位',
    '固定三张 @320', '固定三张 @1280', '智能三张 @320', '智能三张 @1280',
    '同预算', '同机位', '有效圆板', '几何可测', '支持', '反证', '颜色建议',
    '采纳', '净增', '模拟与实拍局限', '严禁插值放大',
  ]) {
    assert.ok(md.includes(needle), `Markdown 缺少「${needle}」`);
  }
  const stdout = formatStdoutSummary(f.report);
  assert.ok(stdout.includes('Phase 22-D'));
  assert.ok(stdout.includes('@1280 固定 vs 智能'));

  fs.mkdirSync(path.join(ROOT, 'out/phase22/d'), { recursive: true });
  const dir = fs.mkdtempSync(path.join(ROOT, 'out/phase22/d/tmp-report-'));
  try {
    const json = path.join(dir, 'report.json');
    const mdPath = path.join(dir, 'report.md');
    const written = writeReportFiles(f.report, { json, md: mdPath });
    assert.deepEqual(written.sort(), [json, mdPath].sort());
    assert.deepEqual(fs.readdirSync(dir).sort(), ['report.json', 'report.md']);
    const parsed = JSON.parse(fs.readFileSync(json, 'utf8'));
    assert.equal(parsed.schema, f.report.schema);
    assert.ok(fs.readFileSync(mdPath, 'utf8').includes('Phase 22-D'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// 8) 模块加载与参数
// ─────────────────────────────────────────────────────────────────────────────

test('22-D 模块加载：缺目录报 MODULE_MISSING，导出名不符原样抛错', async () => {
  const missingDir = path.join(ROOT, 'out/phase22/d/does-not-exist');
  await assert.rejects(loadRoundRetakeModules({ dir: missingDir }), (err) => {
    assert.equal(err.code, 'MODULE_MISSING');
    assert.ok(err.message.includes('round-retake-planner.mjs'));
    return true;
  });

  fs.mkdirSync(path.join(ROOT, 'out/phase22/d'), { recursive: true });
  const dir = fs.mkdtempSync(path.join(ROOT, 'out/phase22/d/tmp-module-'));
  try {
    fs.writeFileSync(path.join(dir, 'round-retake-planner.mjs'), 'export const notTheOne = 1;\n', 'utf8');
    await assert.rejects(loadRoundRetakeModules({ dir }), /没有导出函数 planRoundRetakes/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('22-D 参数：unknown --models / 空样本集合直接失败', async () => {
  const f = fixture();
  await assert.rejects(runRoundRetakesEval({ models: ['nope'], catalog: CATALOG, deps: f.deps }), /未知模型/);
  await assert.rejects(runRoundRetakesEval({ specs: [], catalog: CATALOG, deps: f.deps }), /空集/);
});

// ─────────────────────────────────────────────────────────────────────────────
// 9) 单元：校验函数本身（重复 / 缺失 / 对齐）
// ─────────────────────────────────────────────────────────────────────────────

test('22-D validate* 单元：规划/原生/渲染/复放漂移各自的失败口径', () => {
  const grid = makeGrid(baselineModel());
  // 规划：空或恰好三张；跨组重复 allowed，组内重复拒绝。
  const okPlan = validateRoundPlan({ fixed: FIXED_POSES, planned: PLANNED_POSES, diagnostics: {} }, { grid });
  assert.equal(okPlan.fixed.length, 3);
  const emptyPlan = validateRoundPlan({ fixed: [], planned: [], diagnostics: {} }, { grid });
  assert.equal(emptyPlan.fixed.length, 0);
  assert.throws(() => validateRoundPlan({ fixed: [], planned: PLANNED_POSES, diagnostics: {} }, { grid }), /同时为空/);
  // 原生：native > original 允许；顺序与 photoId 精确匹配。
  const native = defaultNative(grid);
  const checked = validateNativeViews(native, { grid, originalViews: grid.colorViews.map((v) => ({ photoId: v.photoId })) });
  assert.equal(checked.details[0].native[0], 640);
  assert.equal(checked.details[0].original[0], 320);
  // 渲染：方向必须与机位一致。
  const poses = [POSE('r1', 45, 30)];
  const goodViews = [{
    photoId: 'r1', w: 320, h: 320, cam: { dir: dirOf(45, 30) },
    mask: new Uint8Array(320 * 320), colorImg: new Uint8Array(3 * 320 * 320), method: 'fixture',
  }];
  assert.equal(validateRenderedViews(goodViews, { poses, size: 320 }).length, 1);
  assert.throws(() => validateRenderedViews([{ ...goodViews[0], cam: { dir: dirOf(90, 30) } }], { poses, size: 320 }), /视角错位/);
  // 复放漂移：候选集合变了必须失败。
  const pool = { candidates: [roundCandidate(baselineModel())], replay: () => ({}) };
  const base = {
    selectedId: null,
    candidates: [{ ...roundCandidate(baselineModel()) }],
    stats: { attempted: 1, valid: 1, ordinary: 0, repair: 1, errors: [] },
  };
  assert.equal(assertReplayStability({ pool, decisions: { original: base } }), true);
  const extra = { ...base, candidates: [...base.candidates, { ...roundCandidate(baselineModel(), { id: 'c2' }) }] };
  assert.throws(() => assertReplayStability({ pool, decisions: { original: base, fixed320: extra } }), /漂移/);
});
