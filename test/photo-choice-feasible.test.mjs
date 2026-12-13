// Phase 17-E 接口 A —— `mode:'feasible'` 的真实可执行 A/B 出题通路。
//
// 只测这一件事：题目里的两个选项都是**同一份未提示拟合基线**上的真实方案，且替换真的可执行。
//   · 结构：每道题恰好 {region,views,original,alternative}，region 完全匹配原件的三轴 v2 闭区间，
//     视图 1~3 张、矩形都在原片未旋转画面内，roll 是实际施加的 90° 整数倍旋转；
//   · 可重放：对同一份基线重跑生产 `searchLocalSurfaces`，逐题仍 `accepted === 1`、
//     只换掉目标件、新增件逐字段相同；拆成多件时 `scoreBoundaryEvidence` 必须真的 supported；
//   · 不越界：新增件全部落在该题目区域内，替换前后占据逐格相等（不改外形、不顺手扩框）；
//   · 确定性：同一份基线两次规划逐字节相同；预算与题数上限、空结果的具名 code 都守得住。
//
// 关于夹具来源（诚实声明）：基线是**本次未提示拟合**自己的产物，不读真值模型、不读历史答案、
// 不看套装名。因此这里只断言「两个选项都是真实可执行方案」，不声称答案准确率。

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { mergeCatalogParts } from '../src/core/core.js';
import { partBoxes } from '../src/core/collision/boxes.js';
import { diagnosePhotoOnly } from '../src/core/convert/photo-baseline.js';
import { normalizeObservationRegion } from '../src/core/convert/vlm/observation-priors.js';
import { searchLocalSurfaces } from '../src/core/convert/choices/local-search.js';
import { scoreBoundaryEvidence } from '../src/core/convert/choices/boundary-evidence.js';
import { detectFeasibleChoices, planFeasibleChoices } from '../src/core/convert/choices/feasible.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PHOTOS = 'bench/fixtures/cottage.bench.photos.json';
const DIR = 'bench/fixtures/cottage-photos';
const DIMS_TEXT = '8x8x29';
const DIMS = { xStuds: 8, yPlates: 29, zStuds: 8 };
const PHOTO_SET = JSON.parse(fs.readFileSync(path.join(ROOT, PHOTOS), 'utf8'));
const POSES = new Map(PHOTO_SET.photos.map((p) => [p.id, { az: p.azimuth, el: p.elevation, roll: p.roll ?? 0 }]));

const CATALOG = {
  parts: mergeCatalogParts(
    JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts-ldraw.json'), 'utf8')).parts,
    JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts.json'), 'utf8')).parts,
  ),
  colors: JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/colors.json'), 'utf8')).colors,
};

const TMP_ROOT = path.join(ROOT, '.tmp');
fs.mkdirSync(TMP_ROOT, { recursive: true });
const TMP = fs.mkdtempSync(path.join(TMP_ROOT, 'photo-choice-feasible-'));
after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } });

/** 与 `scaffold_generate(partAccurate:true)` 同一条未提示拟合基线（只读输入）。 */
let baselineCache = null;
function baseline() {
  baselineCache ??= diagnosePhotoOnly({
    catalog: CATALOG,
    photoSet: PHOTO_SET,
    photoDir: path.join(ROOT, DIR),
    baseWidth: DIMS.xStuds,
    dims: DIMS_TEXT,
    diagnose: { bands: 5, noRender: true, partAccurate: true, dims: DIMS, dimsBase: 'auto' },
  }).then((r) => {
    const vh = r.diag?.visualHull;
    assert.equal(vh?.enabled, true, `未提示基线没有启用 Visual Hull：${vh?.reason}`);
    assert.equal(vh.degraded, false, '未提示基线不得是降级结果');
    assert.ok(vh.model?.parts?.length && vh.grid, '未提示基线必须产出模型与网格');
    return vh;
  });
  return baselineCache;
}

const plan = async (extra = {}) => {
  const vh = await baseline();
  return planFeasibleChoices({
    model: vh.model, grid: vh.grid, catalog: CATALOG, usableViews: vh.usableViews, photoPoses: POSES, ...extra,
  });
};

/** 一枚原件的整数格（与 boundary-evidence 同口径：半开盒向内取整）。 */
function cellsOf(part) {
  const cells = new Set();
  for (const b of partBoxes(part, CATALOG.parts[part.part])) {
    for (let y = Math.max(0, Math.ceil(b.y0 - 1e-6)); y < Math.min(DIMS.yPlates, Math.floor(b.y1 + 1e-6)); y++) {
      for (let z = Math.max(0, Math.ceil(b.z0 - 1e-6)); z < Math.min(DIMS.zStuds, Math.floor(b.z1 + 1e-6)); z++) {
        for (let x = Math.max(0, Math.ceil(b.x0 - 1e-6)); x < Math.min(DIMS.xStuds, Math.floor(b.x1 + 1e-6)); x++) {
          cells.add(`${x},${y},${z}`);
        }
      }
    }
  }
  return cells;
}

const plainShape = (part) => {
  const boxes = partBoxes(part, CATALOG.parts[part.part]);
  const box = { x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity, z0: Infinity, z1: -Infinity };
  for (const b of boxes) {
    box.x0 = Math.min(box.x0, b.x0); box.x1 = Math.max(box.x1, b.x1);
    box.y0 = Math.min(box.y0, b.y0); box.y1 = Math.max(box.y1, b.y1);
    box.z0 = Math.min(box.z0, b.z0); box.z1 = Math.max(box.z1, b.z1);
  }
  return box;
};

const FIELDS = ['region', 'views', 'original', 'alternative'];
const KINDS = new Set(['box', 'round', 'plate', 'tile']);

function assertCandidate(candidate, vh, poses = POSES) {
  assert.deepEqual(Object.keys(candidate).sort(), [...FIELDS].sort(), '私有候选只能有 region/views/original/alternative');
  const { region, views, original, alternative } = candidate;
  // region 必须是完全匹配该原件的三轴 v2 闭区间（或单整数）。
  const { box } = normalizeObservationRegion(region) ?? {};
  assert.ok(box, 'region 必须是合法的 v2 区域');
  const target = original.parts[0];
  assert.equal(original.parts.length, 1, 'A 只能是当下那一枚完整原件');
  const expect = plainShape(target);
  assert.deepEqual(box, {
    x0: expect.x0, x1: expect.x1, y0: expect.y0, y1: expect.y1, z0: expect.z0, z1: expect.z1,
  }, 'region 必须完全匹配该原件，不得缩框或扩框');
  // 两个选项都是该区域真实坐标零件，形状 kind 不同且都在四个族里。
  for (const option of [original, alternative]) {
    assert.ok(KINDS.has(option.kind), `${option.kind} 不在 box/round/plate/tile 之内`);
    assert.ok(option.parts.length >= 1);
    for (const part of option.parts) {
      assert.ok(CATALOG.parts[part.part], `未知件号 ${part.part}`);
      assert.ok(Array.isArray(part.at) && part.at.every(Number.isInteger), '零件落位必须是整数格');
      assert.equal(part.color, target.color, '替换必须同颜色');
    }
  }
  assert.notEqual(original.kind, alternative.kind, 'A/B 必须是不同的形状');
  // 新增件不得越出该区域（不许靠扩框把外围算进来）。
  const inside = cellsOf(target);
  for (const part of alternative.parts) {
    for (const cell of cellsOf(part)) assert.ok(inside.has(cell), `新增件 ${part.part} 越出了题目区域`);
  }
  const after = new Set(alternative.parts.flatMap((part) => [...cellsOf(part)]));
  assert.equal(after.size, inside.size, '替换前后占据必须逐格相等');
  // 视图：1~3 张，矩形都在原片未旋转画面内，roll 是施加的 90° 整数倍旋转。
  assert.ok(views.length >= 1 && views.length <= 3, '每题 1~3 个可见视图');
  const adopted = new Map((vh.usableViews ?? []).map((v) => [v.photoId, v.adoptedPose]));
  for (const view of views) {
    assert.equal(typeof view.photoId, 'string');
    for (const rect of [view.rectNorm, view.targetRectNorm]) {
      assert.equal(rect.length, 4);
      assert.ok(rect.every(Number.isFinite));
      assert.ok(rect[0] >= 0 && rect[0] < 1 && rect[1] >= 0 && rect[1] < 1);
      assert.ok(rect[2] > 0 && rect[2] <= 1 && rect[3] > 0 && rect[3] <= 1);
      assert.ok(rect[0] + rect[2] <= 1 + 1e-9 && rect[1] + rect[3] <= 1 + 1e-9, '矩形必须在画面内');
    }
    assert.equal(view.roll % 90, 0, `roll 必须是 90° 的整数倍，实际 ${view.roll}`);
    assert.ok(Number.isFinite(view.az) && Number.isFinite(view.el));
    const pose = adopted.get(view.photoId);
    assert.ok(pose, `视图 ${view.photoId} 必须是基线采用过的机位`);
    const declared = poses.get(view.photoId);
    assert.ok(declared, `视图 ${view.photoId} 必须出现在照片清单里`);
    for (const key of ['az', 'el', 'roll']) {
      assert.equal(view[key], declared[key], `${key} 必须沿用照片清单声明的机位`);
      assert.equal(view[key], pose[key], `${key} 必须与基线采用的机位一致`);
    }
  }
}

// ───────── 1) 参数与空结果：具名 code，不做任何多余工作 ─────────

test('参数非法与空结果各有具名 code，不伪造题目', async () => {
  const bad = await detectFeasibleChoices({ photoSet: PHOTO_SET, photoDir: DIR, dims: { xStuds: 1, yPlates: 5, zStuds: 5 }, catalog: CATALOG });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'choice-dims-invalid');
  assert.deepEqual(bad.stats, { baselineParts: 0, probed: 0, feasible: 0 });

  const badTasks = await detectFeasibleChoices({ photoSet: PHOTO_SET, photoDir: DIR, dims: DIMS, catalog: CATALOG, maxTasks: 13 });
  assert.equal(badTasks.code, 'choice-max-tasks-invalid');
  const noPhotos = await detectFeasibleChoices({ photoSet: {}, photoDir: DIR, dims: DIMS, catalog: CATALOG });
  assert.equal(noPhotos.code, 'choice-photos-invalid');
  for (const failed of [bad, badTasks, noPhotos]) {
    assert.deepEqual(failed.warnings, []);
    assert.equal(typeof failed.error, 'string');
  }

  assert.equal(planFeasibleChoices({}).code, 'choice-baseline-unavailable');
  assert.equal(planFeasibleChoices({ model: { parts: [] } }).code, 'choice-baseline-unavailable');
});

test('基线里没有可互换的普通件时明确报 choice-no-feasible-options', async () => {
  const vh = await baseline();
  // 只留斜面/侧装这类特殊件：它们不参与出题，也不该被凑成题目。
  const exotic = vh.model.parts.filter((p) => !['brick', 'plate', 'round', 'tile'].includes(CATALOG.parts[p.part]?.kind));
  assert.ok(exotic.length >= 1, '夹具里应至少有一枚特殊件');
  const result = planFeasibleChoices({ model: { ...vh.model, parts: exotic }, grid: vh.grid, catalog: CATALOG, usableViews: vh.usableViews });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'choice-no-feasible-options');
  assert.equal(result.stats.baselineParts, exotic.length);
  assert.equal(result.stats.feasible, 0);
  assert.ok(result.warnings.some((w) => w.code === 'choice-feasible-no-visible-part'));
});

// ───────── 2) 真实基线：每道题都可重放，且不引入无证据的新接缝 ─────────

test('同一份未提示基线：候选结构、可重放、无额外边界、确定性', async () => {
  const vh = await baseline();
  const first = await plan({ maxTasks: 6 });
  assert.equal(first.ok, true, `出题失败：${first.code} ${first.error}`);
  assert.ok(first.candidates.length >= 1 && first.candidates.length <= 6);
  assert.equal(typeof first.stats.baselineParts, 'number');
  assert.ok(first.stats.baselineParts === vh.model.parts.length);
  assert.ok(Number.isInteger(first.stats.probed) && first.stats.probed >= first.candidates.length);
  assert.ok(first.stats.probed <= 64, '一次请求最多 64 次探测');
  assert.ok(first.stats.feasible >= first.candidates.length);

  const seen = new Set();
  for (const candidate of first.candidates) {
    assertCandidate(candidate, vh);
    const target = candidate.original.parts[0];
    assert.equal(seen.has(target.id), false, '不得重复同一原件');
    seen.add(target.id);

    // 重放：同一份基线上再跑一次生产搜索，结果必须与题面一致。
    const evidence = candidate.views.map((v) => v.photoId);
    const replayed = searchLocalSurfaces({
      model: vh.model, catalog: CATALOG, grid: vh.grid,
      observations: {
        format: 'brickbuild-observations', version: '2.0', scope: 'local-surfaces',
        photos: evidence.map((id) => ({ id })),
        surfaces: [{ id: 'replay', kind: candidate.alternative.kind, confidence: 0.8, region: candidate.region, evidence }],
      },
    });
    const row = replayed.search.regions[0];
    assert.equal(replayed.search.accepted, 1, `${target.id} 的替换必须仍然可执行`);
    assert.equal(row.applied, true);
    assert.deepEqual(row.removedIds, [target.id], '只允许换掉目标件');
    const added = row.addedIds.map((id) => replayed.model.parts.find((p) => p.id === id));
    assert.deepEqual(
      added.map((p) => [p.part, p.at, p.rot ?? 0, p.color]),
      candidate.alternative.parts.map((p) => [p.part, p.at, p.rot ?? 0, p.color]),
      '题面里的更换件必须是搜索结果里的真实数组',
    );
    // 新增接缝：拆成多件时必须有真实照片证据，否则该题不得出现。
    if (candidate.alternative.parts.length > 1) {
      const visual = scoreBoundaryEvidence({ grid: vh.grid, catalog: CATALOG, removed: [target], added, evidence });
      assert.equal(visual.supported, true, `${target.id} 的拆件引入新接缝但照片不支持：${visual.reason}`);
    }
  }

  // 确定性：同一份基线两次规划必须逐字节相同。
  const second = await plan({ maxTasks: 6 });
  assert.equal(JSON.stringify(second), JSON.stringify(first), '同一份基线的规划必须确定');

  const small = await plan({ maxTasks: 2 });
  assert.equal(small.ok, true);
  assert.ok(small.candidates.length >= 1 && small.candidates.length <= 2, 'maxTasks 必须生效');
  assert.ok(small.stats.probed <= first.stats.probed, '题少不得反而多探测');
  for (const candidate of small.candidates) assertCandidate(candidate, vh);
});

// ───────── 3) 端到端：真实照片 → 基线 → 出题 ─────────

test('真实照片端到端出题：与非降级未提示基线一致', async () => {
  const result = await detectFeasibleChoices({
    photoSet: PHOTO_SET, photoDir: DIR, dims: DIMS, catalog: CATALOG, maxTasks: 6,
  });
  assert.equal(result.ok, true, `出题失败：${result.code} ${result.error}`);
  const vh = await baseline();
  assert.ok(result.candidates.length >= 1 && result.candidates.length <= 6);
  assert.equal(result.stats.baselineParts, vh.model.parts.length);
  assert.ok(result.stats.probed <= 64);
  for (const candidate of result.candidates) assertCandidate(candidate, vh);
  assert.ok(result.warnings.every((w) => typeof w.code === 'string' && typeof w.msg === 'string'));
});

test('只有一个视角时如实报告基线不可用，不出题', async () => {
  const single = path.join(TMP, 'single.photos.json');
  fs.writeFileSync(single, JSON.stringify({ ...PHOTO_SET, photos: PHOTO_SET.photos.slice(0, 1) }, null, 2));
  const result = await detectFeasibleChoices({
    photoSet: JSON.parse(fs.readFileSync(single, 'utf8')), photoDir: path.join(ROOT, DIR), dims: DIMS, catalog: CATALOG,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'choice-baseline-unavailable');
  assert.equal(result.stats.baselineParts, 0);
  assert.match(result.error, /基线/);
});

// ───────── 4) 慢例：灯笼 GT 实拍（要求至少两个非共线机位） ─────────

test('灯笼 GT 实拍 10x10x36：至少出一道可重放的真话题', { skip: process.env.BRICKKIT_SLOW_TESTS ? false : '设置 BRICKKIT_SLOW_TESTS=1 才跑（约 50s）' }, async () => {
  const photos = JSON.parse(fs.readFileSync(path.join(ROOT, 'examples/lantern.photos.gt.json'), 'utf8'));
  const { diag } = await diagnosePhotoOnly({
    catalog: CATALOG, photoSet: photos, photoDir: path.join(ROOT, 'examples/lantern-photos-gt'),
    baseWidth: 10, dims: '10x10x36',
    diagnose: { bands: 5, noRender: true, partAccurate: true, dims: { xStuds: 10, yPlates: 36, zStuds: 10 }, dimsBase: 'auto' },
  });
  const vh = diag.visualHull;
  assert.equal(vh?.enabled, true, `未提示基线不可用：${vh?.reason}`);
  const poses = new Map(photos.photos.map((p) => [p.id, { az: p.azimuth, el: p.elevation, roll: p.roll ?? 0 }]));
  const result = planFeasibleChoices({
    model: vh.model, grid: vh.grid, catalog: CATALOG, usableViews: vh.usableViews, photoPoses: poses, maxTasks: 6,
  });
  assert.equal(result.ok, true, `出题失败：${result.code} ${result.error}`);
  assert.ok(result.candidates.length >= 1, '灯笼实拍里应至少有一处可互换的完整普通件');
  assert.ok(result.stats.probed <= 64);
  for (const candidate of result.candidates) assertCandidate(candidate, vh, poses);
});
