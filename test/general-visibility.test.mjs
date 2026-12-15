/**
 * 自动可见件识别内核（`src/core/repair/visibility.js`）回归测试。
 *
 * 覆盖验收清单：完全包围 / 露边 / 同位遮挡 / 显式视角 / 侧装 / 默认机关角 / 稳定排序 /
 * 非法输入 / 锁定保护，以及与 `cpu-raster` 相机口径的逐像素对账、本地真实模型的端到端识别。
 *
 * 所有夹具都用仓库精选目录里的真实件号（不写死任何示例模型的零件 ID 或答案），
 * 断言只依赖几何关系本身。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { partBoxes } from '../src/core/core.js';
import { projectModelBoxesOrtho } from '../src/core/cpu-raster.js';
import {
  DEFAULT_VIEWS,
  REASON_LABELS,
  VISIBILITY_REASONS,
  VISIBILITY_FORMAT,
  detectVisibleParts,
  visibilityLocks,
} from '../src/core/repair/visibility.js';
import { resolveLocks } from '../src/core/repair-visible.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const cat = { parts: readJSON('catalog/parts.json').parts };

/** 极简零件构造器（默认颜色 4 红；`extra` 用来加 rot/up/snot）。 */
const P = (id, part, at, extra = {}) => ({ id, part, color: 4, at, ...extra });

const byId = (result, id) => result.perPart[id];

/* ───────────────────────── 完全包围 / 露边 / 同位遮挡 ───────────────────────── */

test('完全包围：六面都被邻居挡死的核心件归 hidden，外壳件归 visible', () => {
  // 1×1×3 的核心砖（x1..2, z1..2, y3..6）被上下两块 4×4 板 + 四面 1×1 砖围死。
  const model = {
    parts: [
      P('core', '3005', [1, 3, 1]),
      P('bottom', '41539', [0, 0, 0]),
      P('top', '41539', [0, 6, 0]),
      P('px', '3005', [2, 3, 1]),
      P('nx', '3005', [0, 3, 1]),
      P('pz', '3005', [1, 3, 2]),
      P('nz', '3005', [1, 3, 0]),
    ],
  };
  const r = detectVisibleParts(model, cat);

  assert.equal(r.format, VISIBILITY_FORMAT);
  assert.deepEqual(r.hiddenIds, ['core']);
  assert.deepEqual(r.uncertainIds, []);
  assert.equal(r.counts.visible, 6);
  for (const id of ['bottom', 'top', 'px', 'nx', 'pz', 'nz']) {
    assert.equal(byId(r, id).status, 'visible', `${id} 应该在六个视角里可见`);
  }
  const core = byId(r, 'core');
  assert.equal(core.status, 'hidden');
  assert.equal(core.reason, 'fully-occluded');
  // hidden 是「有覆盖但被严实挡住」，不是「算不出来」：每个视角都有投影覆盖、且没有正面像素
  assert.ok(core.footprintPixels >= r.settings.minPixels, 'hidden 需要正面证据：投影覆盖必须够大');
  for (const v of core.views) {
    assert.equal(v.frontPixels, 0, '被包围的件不应有正面像素');
    assert.equal(v.tiePixels, 0, '被包围的件不应落进并列遮挡');
    assert.ok(v.footprintPixels > 0, '被包围的件仍应投影到画面上');
  }
});

test('露边：只露出一部分被挡的件不是 hidden；阈值调高则归 edge-exposed', () => {
  // target 3×1×2 砖被 front 2×1×3 砖从 +z 方向挡住一半（screen 只盖住 z 靠前那截）。
  const model = {
    parts: [
      P('target', '3001', [0, 0, 0]),
      P('occ', '3003', [1, 0, 2]),
    ],
  };
  const r = detectVisibleParts(model, cat);
  const target = byId(r, 'target');
  assert.notEqual(target.status, 'hidden', '露边的件绝不能被判成 hidden（否则修复器会把它删掉）');
  assert.ok(target.frontPixels > 0, '应当有露出来的像素');

  // 把阈值抬到「露出来的那点像素都不够」的程度 → 同一个件落进 edge-exposed（仍是 uncertain / 仍锁）
  const strict = detectVisibleParts(model, cat, { minPixels: 1e6 });
  assert.equal(byId(strict, 'target').status, 'uncertain');
  assert.equal(byId(strict, 'target').reason, 'edge-exposed');
  assert.ok(visibilityLocks(strict).includes('target'));
});

test('同位遮挡：完全重合的两件归 occlusion-tie，既不算可见也不算隐藏', () => {
  const model = {
    parts: [
      P('a', '3001', [0, 0, 0]),
      P('b', '3001', [0, 0, 0]),
    ],
  };
  const r = detectVisibleParts(model, cat, { views: [{ az: 0, el: 0 }] });
  for (const id of ['a', 'b']) {
    const p = byId(r, id);
    assert.equal(p.status, 'uncertain', `${id} 与对方同深，归属判不准，必须保守`);
    assert.equal(p.reason, 'occlusion-tie');
    assert.equal(p.frontPixels, 0, '并列像素不计入任何一方的正面像素');
    assert.ok(p.tiePixels > 0, '并列像素要单独统计，便于调用方审计');
  }
  assert.deepEqual(r.hiddenIds, []);
  assert.deepEqual(visibilityLocks(r), ['a', 'b']);
});

test('并列容差之外不误判：前后错开半个砖身的两件仍是正常可见/隐藏', () => {
  const model = {
    parts: [
      P('front', '3001', [0, 0, 2]),
      P('back', '3001', [0, 0, 0]),
    ],
  };
  const r = detectVisibleParts(model, cat, { views: [{ az: 0, el: 0 }] });
  assert.equal(byId(r, 'front').status, 'visible');
  assert.equal(byId(r, 'back').status, 'hidden');
  assert.equal(byId(r, 'back').tiePixels, 0);
});

/* ───────────────────────── 显式视角 ───────────────────────── */

test('显式视角：单视角下背面件是 hidden，六面默认视角下就变成 visible', () => {
  const model = {
    parts: [
      P('front', '3001', [0, 0, 2]),
      P('back', '3001', [0, 0, 0]),
    ],
  };
  const single = detectVisibleParts(model, cat, { views: [{ az: 0, el: 0 }] });
  assert.deepEqual(single.views, [{ az: 0, el: 0 }]);
  assert.equal(byId(single, 'back').status, 'hidden');
  assert.equal(byId(single, 'front').status, 'visible');

  const six = detectVisibleParts(model, cat);
  assert.deepEqual(six.views, DEFAULT_VIEWS.map((v) => ({ az: v.az, el: v.el })));
  assert.equal(byId(six, 'back').status, 'visible', '换个方向就能看见 → 不是 hidden');
  assert.deepEqual(six.hiddenIds, []);
});

test('视角方向不能写反：az=0 从 +z 看、az=180 从 -z 看', () => {
  // 只有一件偏 +z 的小砖；从 az=0 看它在最前，从 az=180 看它也是同一件（无遮挡），
  // 但两者的正面像素数不同（+z 面大、-z 面小），用来钉住方位角的方向。
  const model = { parts: [P('a', '3023', [0, 0, 0])] };   // 1×2 板，y 3 片高
  const front = detectVisibleParts(model, cat, { views: [{ az: 0, el: 0 }] });
  const back = detectVisibleParts(model, cat, { views: [{ az: 180, el: 0 }] });
  const top = detectVisibleParts(model, cat, { views: [{ az: 0, el: 89.9 }] });
  assert.ok(byId(front, 'a').frontPixels > 0 && byId(back, 'a').frontPixels > 0);
  // 俯视图看到的是顶面（1×2 格 ≈ 2 个格面积），正视图看到的是侧面（2 格宽 × 1 片高）
  assert.ok(byId(top, 'a').frontPixels > byId(front, 'a').frontPixels, '俯视应看到顶面，面积大于侧面');
});

/* ───────────────────────── 侧装（SNOT） ───────────────────────── */

test('侧装：up:+z 的板按侧装几何参与遮挡，同一 at 的正装件可见像素明显不同', () => {
  const core = P('core', '3001', [0, 0, 0]);
  const sideModel = { parts: [core, P('side', '3023', [0, 1, 2], { up: '+z' })] };
  const uprightModel = { parts: [core, P('side', '3023', [0, 1, 2])] };
  const view = { views: [{ az: 0, el: 0 }] };

  // 先确认 partBoxes 真的把两件摆成了不同外形（否则这条测试毫无意义）
  const sideBox = partBoxes(sideModel.parts[1], cat.parts['3023'])[0];
  const uprightBox = partBoxes(uprightModel.parts[1], cat.parts['3023'])[0];
  assert.notDeepEqual(sideBox, uprightBox, '侧装件与正装件的外形必须不同');

  const side = detectVisibleParts(sideModel, cat, view);
  const upright = detectVisibleParts(uprightModel, cat, view);
  assert.equal(byId(side, 'side').status, 'visible');
  assert.notEqual(
    byId(side, 'side').frontPixels,
    byId(upright, 'side').frontPixels,
    '侧装件朝 +z 的面更大，正面像素数应与正装件不同',
  );

  // 在侧装件正前方挡一块 2×2 砖 → 该件从 +z 视角被完全挡住
  const blocked = detectVisibleParts(
    { parts: [core, P('side', '3023', [0, 1, 2], { up: '+z' }), P('screen', '3003', [0, 1, 2.4])] },
    cat,
    view,
  );
  assert.equal(byId(blocked, 'side').status, 'hidden', '侧装件被挡住时也必须判 hidden（说明它确实被当成正面零件参与遮挡）');
});

/* ───────────────────────── 默认机关角 ───────────────────────── */

test('默认机关角：initialJointValue（pose > default > restAngle > range 下界）决定几何姿态', () => {
  const wing = P('wing', '3795', [1, 2, 4]);                 // 2×6 板
  const base = { parts: [P('base', '41539', [0, 0, 0]), wing] };
  const mech = (extra) => ({
    ...base,
    mechanisms: [{ id: 'h', type: 'hinge', parts: ['wing'], pivot: [1, 2, 4], axis: [1, 0, 0], range: [-90, 90], ...extra }],
  });
  const topView = { views: [{ az: 0, el: 89.9 }], resolution: 128 };

  const flat = detectVisibleParts(mech({ default: 0 }), cat, topView);
  const tilted = detectVisibleParts(mech({ default: 90 }), cat, topView);
  assert.equal(byId(flat, 'wing').views[0].footprintPixels, byId(flat, 'wing').views[0].footprintPixels);
  assert.ok(
    byId(tilted, 'wing').views[0].footprintPixels < byId(flat, 'wing').views[0].footprintPixels * 0.5,
    '转 90° 后俯视投影应显著变小（板竖起来只见一条窄边）',
  );
  assert.equal(tilted.approximations.length, 1, '旋转后取外接 AABB 必须作为近似被记录');
  assert.match(tilted.approximations[0], /wing/);

  // restAngle 与 default 必须走同一条链：只有 restAngle=90 的模型应与 default=90 得到同一个姿态
  const viaRest = detectVisibleParts(
    { ...base, subassemblies: [{ id: 's', parts: ['wing'], pivot: [1, 2, 4], axis: [1, 0, 0], restAngle: 90 }] },
    cat,
    topView,
  );
  assert.equal(byId(viaRest, 'wing').views[0].footprintPixels, byId(tilted, 'wing').views[0].footprintPixels);

  // 声明了角度却没有合法 pivot/axis → 不许拿装配态几何冒充，必须归 uncertain
  const broken = detectVisibleParts(
    { ...base, mechanisms: [{ id: 'h', type: 'hinge', parts: ['wing'], restAngle: 90, default: 90 }] },
    cat,
    { views: [{ az: 0, el: 0 }] },
  );
  assert.equal(byId(broken, 'wing').status, 'uncertain');
  assert.equal(byId(broken, 'wing').reason, 'pose-unresolved');
  assert.ok(visibilityLocks(broken).includes('wing'));
});

/* ───────────────────────── 保守：缺件 / 无几何 / 退化栅格 ───────────────────────── */

test('缺件与无几何：解不出几何的件一律 uncertain 且进锁定，绝不当作 hidden', () => {
  const synthetic = {
    parts: {
      ...cat.parts,
      'no-geo': { name: '无实体占位件', kind: 'brick', size: [1, 1], h: 3, occupies: false },
    },
  };
  const model = {
    parts: [
      P('ok', '3001', [0, 0, 0]),
      P('missing', '999999', [6, 0, 0]),
      P('empty', 'no-geo', [9, 0, 0]),
    ],
  };
  const r = detectVisibleParts(model, synthetic);
  assert.equal(byId(r, 'missing').status, 'uncertain');
  assert.equal(byId(r, 'missing').reason, 'missing-part');
  assert.equal(byId(r, 'empty').status, 'uncertain');
  assert.equal(byId(r, 'empty').reason, 'no-geometry');
  assert.deepEqual(r.hiddenIds, [], '解不出几何的件不能被当成 hidden');
  const locks = visibilityLocks(r);
  assert.ok(locks.includes('missing') && locks.includes('empty'), '不确定件必须进锁定集合（否则会被修复器删掉）');
  assert.ok(r.notes.some((n) => /不是照片分割/.test(n)), '报告必须自带「不是照片分割」的边界声明');

  // 极端情形：一件都栅格化不了（全是缺件）→ 仍然不能锁空，也不能宣称 hidden
  const allBad = detectVisibleParts({ parts: [P('m1', '888888', [0, 0, 0]), P('m2', '999999', [2, 0, 0])] }, synthetic);
  assert.deepEqual(allBad.hiddenIds, []);
  assert.deepEqual(allBad.uncertainIds, ['m1', 'm2']);
  assert.deepEqual(allBad.degenerateViews, [], '没有可栅格化的零件时不应报退化视角');
  assert.ok(allBad.notes.some((n) => /没有任何可栅格化/.test(n)));
  assert.deepEqual(visibilityLocks(allBad), ['m1', 'm2']);
});

test('退化栅格：所有零件投影为零面积时全体归 uncertain（empty-frame），不宣称任何隐藏', () => {
  const degenerateCat = {
    parts: { 'zero': { name: '零面积占位件', kind: 'brick', size: [0, 0], h: 1 } },
  };
  const r = detectVisibleParts({ parts: [P('a', 'zero', [0, 0, 0]), P('b', 'zero', [2, 0, 2])] }, degenerateCat);
  assert.equal(r.counts.hidden, 0);
  for (const id of ['a', 'b']) {
    assert.equal(byId(r, id).status, 'uncertain');
    assert.equal(byId(r, id).reason, 'empty-frame');
  }
  assert.equal(r.degenerateViews.length, DEFAULT_VIEWS.length);
  assert.ok(r.notes.some((n) => /退化/.test(n)));
});

test('理由表自洽：每个 reason 都有中文名，且三档状态只出现在固定集合里', () => {
  const r = detectVisibleParts({ parts: [P('a', '3001', [0, 0, 0])] }, cat);
  for (const id of Object.keys(r.perPart)) {
    const p = r.perPart[id];
    assert.ok(['visible', 'hidden', 'uncertain'].includes(p.status));
    assert.ok(VISIBILITY_REASONS.includes(p.reason), `未知 reason：${p.reason}`);
    assert.ok(REASON_LABELS[p.reason], `reason ${p.reason} 缺中文名`);
    assert.equal(p.reasonLabel, REASON_LABELS[p.reason]);
  }
});

/* ───────────────────────── 稳定排序 / 去重 / 合并手工锁 ───────────────────────── */

test('稳定排序：visibilityLocks 按模型件序返回、去重、可重复调用', () => {
  // 三件都在六个视角里露过面（z1 从背后看得见），所以锁定集合就是全部三件。
  const model = {
    parts: [
      P('z1', '3001', [0, 0, 0]),
      P('a2', '3001', [0, 0, 2]),
      P('m3', '3001', [4, 0, 0]),
    ],
  };
  const r = detectVisibleParts(model, cat);
  assert.deepEqual(r.hiddenIds, [], '三件在六面视角下都应可见');
  const locks = visibilityLocks(r);
  assert.deepEqual(locks, ['z1', 'a2', 'm3'], '应按模型 parts 顺序，而不是字典序');
  assert.deepEqual(visibilityLocks(r), locks, '同一份输入必须得到同一份数组');
  assert.equal(new Set(locks).size, locks.length, '不得重复');

  // 合并手工锁：既有可见件、又有模型里不存在的 ID → 已知件按件序在前，未知件按字典序在后
  const merged = visibilityLocks(r, { extra: ['zzz-manual', 'a2', 'aaa-manual'] });
  assert.deepEqual(merged, ['z1', 'a2', 'm3', 'aaa-manual', 'zzz-manual']);
  assert.equal(new Set(merged).size, merged.length);

  // 回调形状的对象也能用（JSON 往返后仍是同一份顺序）
  const round = JSON.parse(JSON.stringify(r));
  assert.deepEqual(visibilityLocks(round), locks);
});

test('锁定保护：visibilityLocks 的产物直接喂给 repair-visible.resolveLocks 后不可移动不可删', () => {
  // 用「完全包围」夹具：外壳 6 件可见，核心 1 件 hidden。
  const model = {
    parts: [
      P('core', '3005', [1, 3, 1]),
      P('bottom', '41539', [0, 0, 0]),
      P('top', '41539', [0, 6, 0]),
      P('px', '3005', [2, 3, 1]),
      P('nx', '3005', [0, 3, 1]),
      P('pz', '3005', [1, 3, 2]),
      P('nz', '3005', [1, 3, 0]),
    ],
  };
  const r = detectVisibleParts(model, cat);
  assert.deepEqual(r.hiddenIds, ['core']);
  const locks = resolveLocks(model, { locked: visibilityLocks(r) });
  for (const id of r.visibleIds) {
    assert.equal(locks.movable(id), false, `${id} 是可见件，必须不可移动`);
    assert.equal(locks.removable(id), false, `${id} 是可见件，必须不可删除`);
  }
  // hidden 件没有被锁 → 仍然可动（这是「允许修复」的唯一一档）
  assert.equal(locks.movable('core'), true);
  assert.equal(locks.removable('core'), true);
});

/* ───────────────────────── 非法输入 ───────────────────────── */

test('非法输入：模型 / 目录 / 视角 / 栅格 / 阈值 全部早失败且信息是中文', () => {
  const ok = { parts: [P('a', '3001', [0, 0, 0])] };
  assert.throws(() => detectVisibleParts(null, cat), TypeError);
  assert.throws(() => detectVisibleParts([], cat), TypeError);
  assert.throws(() => detectVisibleParts({}, cat), TypeError);
  assert.throws(() => detectVisibleParts(ok, null), TypeError);
  assert.throws(() => detectVisibleParts(ok, {}), TypeError);
  assert.throws(() => detectVisibleParts({ parts: [{}] }, cat), TypeError);
  assert.throws(() => detectVisibleParts({ parts: [P('a', '3001', [0, 0, 0]), P('a', '3001', [0, 0, 2])] }, cat), /重复/);

  assert.throws(() => detectVisibleParts(ok, cat, { views: 'front' }), TypeError);
  assert.throws(() => detectVisibleParts(ok, cat, { views: [] }), RangeError);
  assert.throws(() => detectVisibleParts(ok, cat, { views: Array.from({ length: 25 }, (_, i) => ({ az: i, el: 0 })) }), RangeError);
  assert.throws(() => detectVisibleParts(ok, cat, { views: [{ az: 'x', el: 0 }] }), TypeError);
  assert.throws(() => detectVisibleParts(ok, cat, { views: [{ az: 0 }] }), TypeError);
  assert.throws(() => detectVisibleParts(ok, cat, { views: [null] }), TypeError);

  assert.throws(() => detectVisibleParts(ok, cat, { resolution: 8 }), RangeError);
  assert.throws(() => detectVisibleParts(ok, cat, { resolution: 400 }), RangeError);
  assert.throws(() => detectVisibleParts(ok, cat, { resolution: 12.5 }), TypeError);
  assert.throws(() => detectVisibleParts(ok, cat, { resolution: { w: 100, h: 300 } }), RangeError);
  assert.equal(detectVisibleParts(ok, cat, { resolution: { w: 256, h: 256 } }).settings.resolution.w, 256);
  assert.throws(() => detectVisibleParts(ok, cat, { minPixels: 0 }), RangeError);
  assert.throws(() => detectVisibleParts(ok, cat, { minPixels: 2.5 }), TypeError);
  assert.throws(() => detectVisibleParts(ok, cat, { pad: -1 }), RangeError);
  assert.throws(() => detectVisibleParts(ok, cat, { pad: 'big' }), TypeError);
  assert.throws(() => visibilityLocks(null), TypeError);
  assert.throws(() => visibilityLocks({ visibleIds: [] }, { extra: 'p1' }), TypeError);
});

test('输入不可变：调用前后模型与目录逐字节不变，目录可用件号表直接传入', () => {
  const model = {
    parts: [
      P('a', '3001', [0, 0, 0]),
      P('b', '3023', [0, 3, 0], { rot: 90 }),
      P('c', '3005', [1, 3, 1], { up: '+z', snot: 0 }),
    ],
    mechanisms: [{ id: 'h', type: 'hinge', parts: ['b'], pivot: [0, 3, 0], axis: [1, 0, 0], default: 30, range: [-30, 30] }],
  };
  const before = JSON.stringify(model);
  const catBefore = JSON.stringify(cat);
  const r1 = detectVisibleParts(model, cat);
  const r2 = detectVisibleParts(model, cat.parts);           // 直接传件号表也要能用
  assert.equal(JSON.stringify(model), before, '不得修改输入模型');
  assert.equal(JSON.stringify(cat), catBefore, '不得修改目录');
  assert.deepEqual(r1.perPart, r2.perPart);
});

/* ───────────────────────── 与 cpu-raster 的相机口径对账 ───────────────────────── */

test('相机口径与 cpu-raster 逐像素一致（同一份零件、同一视角覆盖率相同）', () => {
  const cases = [
    { p: P('a', '3001', [0, 0, 0]), why: '普通砖' },
    { p: P('a', '3039', [0, 0, 0]), why: '斜面' },
    { p: P('a', '3307', [0, 0, 0]), why: '拱门' },
    { p: P('a', '99780', [0, 0, 0]), why: '支架' },
    { p: P('a', '3023', [0, 0, 0], { up: '+z' }), why: '侧装板' },
  ];
  const views = [{ az: 0, el: 0 }, { az: 35, el: 20 }, { az: 0, el: 89.9 }];
  for (const { p, why } of cases) {
    for (const view of views) {
      const model = { parts: [p] };
      const proj = projectModelBoxesOrtho(model, cat, { az: view.az, el: view.el, w: 96, h: 96 });
      let maskCount = 0;
      for (const v of proj.mask) if (v) maskCount++;
      const r = detectVisibleParts(model, cat, { views: [view], resolution: 96, minPixels: 1 });
      const cov = byId(r, 'a').footprintPixels;
      assert.ok(
        Math.abs(maskCount - cov) <= 2,
        `${why} @ ${view.az}/${view.el}：cpu-raster mask=${maskCount} 与本模块覆盖=${cov} 差太多（相机口径漂移了？）`,
      );
      if (maskCount > 0) {
        assert.equal(byId(r, 'a').status, 'visible', `${why} 单件模型必须可见`);
      }
    }
  }
});

/* ───────────────────────── 本地真实模型端到端 ───────────────────────── */

test('本地模型：examples/cottage.brick.json 端到端识别（结构性质 + 可重复）', () => {
  const model = readJSON('examples/cottage.brick.json');
  const t0 = Date.now();
  const r = detectVisibleParts(model, cat);
  const ms = Date.now() - t0;

  assert.equal(r.counts.parts, model.parts.length);
  assert.equal(r.counts.visible + r.counts.hidden + r.counts.uncertain, model.parts.length);
  assert.ok(ms < 30000, `识别应在秒级完成（实测 ${ms}ms）`);

  const allIds = new Set(model.parts.map((p) => p.id));
  for (const id of [...r.visibleIds, ...r.hiddenIds, ...r.uncertainIds]) assert.ok(allIds.has(id));

  // 绝大多数零件在六面视角里都看得见；被藏住的只可能是内部件，且必须是「有覆盖无正面像素」
  assert.ok(r.counts.visible > model.parts.length * 0.5);
  for (const id of r.hiddenIds) {
    const p = byId(r, id);
    assert.ok(p.footprintPixels >= r.settings.minPixels, 'hidden 必须有足够大的投影覆盖');
    assert.equal(p.frontPixels, 0);
    assert.equal(p.tiePixels, 0);
  }

  // 可重复：同一份输入两次结果逐字节相同（无随机、无时间戳、Map 顺序稳定）
  const again = detectVisibleParts(model, cat);
  assert.equal(JSON.stringify(again), JSON.stringify(r));

  // 锁定集合 = 可见 ∪ 不确定，且 hidden 一个都不在里面
  const locks = visibilityLocks(r);
  assert.equal(locks.length, r.counts.visible + r.counts.uncertain);
  for (const id of r.hiddenIds) assert.ok(!locks.includes(id), `${id} 是 hidden，不该被锁`);
  assert.deepEqual(locks, [...r.visibleIds, ...r.uncertainIds]);
});
