import test from 'node:test';
import assert from 'node:assert/strict';

import { retakePoses, planRetakes, coverageFor } from '../tools/retake-planner.mjs';

/** 将 (az, el) 角度转为单位视线方向（标准球坐标）。 */
function dirFromAzEl(az, el) {
  const a = (az * Math.PI) / 180;
  const e = (el * Math.PI) / 180;
  const ce = Math.cos(e);
  return [ce * Math.sin(a), Math.sin(e), ce * Math.cos(a)];
}

/** 递归冻结对象，验证纯函数绝不修改入参。 */
function deepFreeze(obj) {
  if (obj && typeof obj === 'object') {
    Object.freeze(obj);
    for (const v of Object.values(obj)) deepFreeze(v);
  }
  return obj;
}

/** 构造含 3 个固定对照位及若干自定义机位的小样本辅助函数。 */
function makeBaseViewsAndPoses(extraPoses = [], existingViews = []) {
  const defaultFixed = [
    { photoId: 'retake-45-30', az: 45, el: 30, dir: dirFromAzEl(45, 30) },
    { photoId: 'retake-135-30', az: 135, el: 30, dir: dirFromAzEl(135, 30) },
    { photoId: 'retake-225-30', az: 225, el: 30, dir: dirFromAzEl(225, 30) },
  ];
  const poseItems = [...defaultFixed, ...extraPoses];
  const poses = poseItems.map(({ photoId, az, el }) => ({ photoId, az, el }));
  const views = [
    ...existingViews.map((v) => ({ photoId: v.photoId, dir: v.dir, existing: true })),
    ...poseItems.map((p) => ({
      photoId: p.photoId,
      dir: p.dir ?? dirFromAzEl(p.az, p.el),
      existing: false,
    })),
  ];
  return { views, poses };
}

/** 独立可重复伪随机生成器（LCG），仅用于生成测试夹具，绝不依赖真值或外部数据。 */
function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

// ── 1. retakePoses() 规范与排序 ─────────────────────────────────────────────

test('retakePoses 返回 72 个按 el 升序、az 升序排列的标准补拍机位且无状态污染', () => {
  const poses = retakePoses();
  assert.equal(poses.length, 72);

  const expected = [];
  for (const el of [15, 30, 45]) {
    for (let az = 0; az < 360; az += 15) {
      expected.push({ photoId: `retake-${az}-${el}`, az, el });
    }
  }
  assert.deepEqual(poses, expected);
  assert.equal(new Set(poses.map((p) => p.photoId)).size, 72);

  // 包含 3 个固定对照机位
  const ids = new Set(poses.map((p) => p.photoId));
  assert.ok(ids.has('retake-45-30'));
  assert.ok(ids.has('retake-135-30'));
  assert.ok(ids.has('retake-225-30'));

  // 修改返回值不得污染后续调用
  poses[0].az = 999;
  poses.pop();
  const fresh = retakePoses();
  assert.equal(fresh.length, 72);
  assert.equal(fresh[0].az, 0);
});

// ── 2. 独立方向、边界门槛、正背不互证、向量归一化 ────────────────────────────

test('coverageFor 严格校验独立方向 abs(dot)<=0.9、正背不互证及非单位向量归一', () => {
  const sExact = Math.sqrt(1 - 0.9 * 0.9);
  const sTooClose = Math.sqrt(1 - 0.9005 * 0.9005);
  const sNearOpp = Math.sqrt(1 - 0.95 * 0.95);

  const visibility = {
    views: [
      { photoId: 'orig-x', dir: [5, 0, 0], existing: true }, // 非单位向量 -> [1, 0, 0]
      { photoId: 'orig-opp', dir: [-3, 0, 0], existing: true }, // 正背 -> [-1, 0, 0]
      { photoId: 'orig-near-opp', dir: [-0.95, sNearOpp, 0], existing: true }, // |dot|=0.95 > 0.9
      { photoId: 'ret-exact', dir: [9, Math.sqrt(19), 0], existing: false }, // 归一后 |dot|=0.9 刚好达标
      { photoId: 'ret-too-close', dir: [0.9005, sTooClose, 0], existing: false }, // |dot|=0.9005 不达标
      { photoId: 'ret-orth', dir: [0, 3, 4], existing: false }, // 归一后 [0, 0.6, 0.8], |dot|=0
      { photoId: 'ret-tilt-p', dir: [0.95, sNearOpp, 0], existing: false }, // 与 orig-x 共线 (0.95)
      { photoId: 'ret-tilt-m', dir: [0.95, -sNearOpp, 0], existing: false }, // 与 orig-x 共线，但两补拍间 dot=0.805<=0.9
    ],
    candidates: [
      { id: 'c-opp', groups: [{ key: 'g1', visibleIn: ['orig-x', 'orig-opp'] }] },
      { id: 'c-near-opp', groups: [{ key: 'g1', visibleIn: ['orig-x', 'orig-near-opp'] }] },
      { id: 'c-exact', groups: [{ key: 'g1', visibleIn: ['orig-x', 'ret-exact'] }] },
      { id: 'c-too-close', groups: [{ key: 'g1', visibleIn: ['orig-x', 'ret-too-close'] }] },
      { id: 'c-orth', groups: [{ key: 'g1', visibleIn: ['orig-x', 'ret-orth'] }] },
      { id: 'c-two-retake-bridge', groups: [{ key: 'g1', visibleIn: ['orig-x', 'ret-tilt-p', 'ret-tilt-m'] }] },
    ],
  };

  // 原机位只有正背与近正背：全部不达标
  assert.deepEqual(coverageFor({ visibility, photoIds: [] }), {
    coveredIds: [],
    covered: 0,
    total: 6,
  });

  // |dot| = 0.9005 不得放宽门槛
  assert.deepEqual(coverageFor({ visibility, photoIds: ['ret-too-close'] }), {
    coveredIds: [],
    covered: 0,
    total: 6,
  });

  // |dot| = 0.9（含非单位向量归一）恰好达标
  assert.deepEqual(coverageFor({ visibility, photoIds: ['ret-exact'] }), {
    coveredIds: ['c-exact'],
    covered: 1,
    total: 6,
  });

  // 单个倾斜补拍与 orig-x 夹角不足（|dot|=0.95），不达标；两张相反倾斜补拍彼此 dot=0.805<=0.9，联合达标
  assert.equal(coverageFor({ visibility, photoIds: ['ret-tilt-p'] }).covered, 0);
  assert.deepEqual(coverageFor({ visibility, photoIds: ['ret-tilt-p', 'ret-tilt-m'] }), {
    coveredIds: ['c-two-retake-bridge'],
    covered: 1,
    total: 6,
  });

  // 正交补拍 + 精确边界补拍
  assert.deepEqual(coverageFor({ visibility, photoIds: ['ret-exact', 'ret-orth'] }), {
    coveredIds: ['c-exact', 'c-orth'],
    covered: 2,
    total: 6,
  });
});

// ── 3. 缺缝与同一视角不互证 ─────────────────────────────────────────────────

test('coverageFor 校验缺缝（空 groups / 空 visibleIn / 多组缺一组）与同一视角不互证', () => {
  const visibility = {
    views: [
      { photoId: 'e1', dir: [1, 0, 0], existing: true },
      { photoId: 'e2', dir: [0, 1, 0], existing: true },
      { photoId: 'r1', dir: [0, 0, 1], existing: false },
      { photoId: 'r-same-dir', dir: [2, 0, 0], existing: false },
    ],
    candidates: [
      { id: 'c-no-groups', groups: [] }, // 缺缝：永不达标但计入 total
      { id: 'c-empty-vis', groups: [{ key: 'g1', visibleIn: [] }] },
      { id: 'c-same-id-twice', groups: [{ key: 'g1', visibleIn: ['e1', 'e1'] }] }, // 同一视角重复不互证
      { id: 'c-same-dir-diff-id', groups: [{ key: 'g1', visibleIn: ['e1', 'r-same-dir'] }] }, // 同向不互证
      {
        id: 'c-partial-groups',
        groups: [
          { key: 'g1', visibleIn: ['e1', 'e2'] }, // 已满足
          { key: 'g2', visibleIn: ['r1', 'r1'] }, // 同一补拍重复仍不满足
        ],
      },
      {
        id: 'c-all-groups-ok',
        groups: [
          { key: 'g1', visibleIn: ['e1', 'e2'] },
          { key: 'g2', visibleIn: ['e1', 'r1'] },
        ],
      },
    ],
  };

  assert.deepEqual(coverageFor({ visibility, photoIds: [] }), {
    coveredIds: [],
    covered: 0,
    total: 6,
  });

  assert.deepEqual(coverageFor({ visibility, photoIds: ['r1', 'r-same-dir'] }), {
    coveredIds: ['c-all-groups-ok'],
    covered: 1,
    total: 6,
  });
});

// ── 4. 角度归一与固定对照（不受测量影响）────────────────────────────────────

test('planRetakes 支持方位角归一匹配固定对照，且固定对照绝不受可见性测量影响', () => {
  const views = [
    { photoId: 'orig-0', dir: [1, 0, 0], existing: true },
    { photoId: 'fix-a', dir: dirFromAzEl(45, 30), existing: false },
    { photoId: 'fix-b', dir: dirFromAzEl(135, 30), existing: false },
    { photoId: 'fix-c', dir: dirFromAzEl(225, 30), existing: false },
    { photoId: 'hot-1', dir: [0, 1, 0], existing: false },
    { photoId: 'hot-2', dir: [0, 0, 1], existing: false },
    { photoId: 'hot-3', dir: [0, 1, 1], existing: false },
  ];
  // 故意打乱 poses 顺序并使用未归一角度：405≡45, -225≡135, -135≡225
  const poses = [
    { photoId: 'hot-3', az: 720, el: 45 },
    { photoId: 'fix-c', az: -135, el: 30 },
    { photoId: 'hot-1', az: -90, el: 15 },
    { photoId: 'fix-a', az: 405, el: 30 },
    { photoId: 'hot-2', az: 360, el: 45 },
    { photoId: 'fix-b', az: -225, el: 30 },
  ];
  // 固定对照机位覆盖 0 候选，而 hot-1/2/3 各覆盖多个候选
  const visibility = {
    views,
    candidates: [
      { id: 'c1', groups: [{ key: 'g1', visibleIn: ['orig-0', 'hot-1'] }] },
      { id: 'c2', groups: [{ key: 'g1', visibleIn: ['orig-0', 'hot-1'] }] },
      { id: 'c3', groups: [{ key: 'g1', visibleIn: ['orig-0', 'hot-2'] }] },
      { id: 'c4', groups: [{ key: 'g1', visibleIn: ['orig-0', 'hot-3'] }] },
    ],
  };

  for (const budget of [1, 2, 3]) {
    const plan = planRetakes({ visibility, poses, budget });
    assert.deepEqual(plan.fixed, ['fix-a', 'fix-b', 'fix-c'].slice(0, budget));
    assert.equal(plan.recommended.length, budget);
    assert.equal(new Set(plan.recommended).size, budget);
    assert.equal(coverageFor({ visibility, photoIds: plan.fixed }).covered, 0);
    assert.ok(
      coverageFor({ visibility, photoIds: plan.recommended }).covered
        > coverageFor({ visibility, photoIds: plan.fixed }).covered,
    );
  }

  // 空候选时固定对照仍完全相同
  const emptyPlan = planRetakes({ visibility: { views, candidates: [] }, poses, budget: 3 });
  assert.deepEqual(emptyPlan.fixed, ['fix-a', 'fix-b', 'fix-c']);
  assert.equal(emptyPlan.recommended.length, 3);
  assert.equal(new Set(emptyPlan.recommended).size, 3);
});

// ── 5. 顺序与预算前缀收益 + 输入乱序不变性 ──────────────────────────────────

test('planRetakes 按预算前缀增益排序推荐序列，且结果对输入排列顺序严格不变', () => {
  const { views, poses } = makeBaseViewsAndPoses(
    [
      { photoId: 'p-gain3', az: 0, el: 15, dir: [0, 1, 0] },
      { photoId: 'p-gain2', az: 90, el: 15, dir: [0, 0, 1] },
      { photoId: 'p-gain1', az: 180, el: 15, dir: [0, 1, 1] },
    ],
    [{ photoId: 'orig', dir: [1, 0, 0] }],
  );
  const visibility = {
    views,
    candidates: [
      { id: 'a1', groups: [{ key: 'g', visibleIn: ['orig', 'p-gain3'] }] },
      { id: 'a2', groups: [{ key: 'g', visibleIn: ['orig', 'p-gain3'] }] },
      { id: 'a3', groups: [{ key: 'g', visibleIn: ['orig', 'p-gain3'] }] },
      { id: 'b1', groups: [{ key: 'g', visibleIn: ['orig', 'p-gain2'] }] },
      { id: 'b2', groups: [{ key: 'g', visibleIn: ['orig', 'p-gain2'] }] },
      { id: 'c1', groups: [{ key: 'g', visibleIn: ['orig', 'p-gain1'] }] },
    ],
  };

  deepFreeze(visibility);
  deepFreeze(poses);

  const plan = planRetakes({ visibility, poses, budget: 3 });
  assert.deepEqual(plan.recommended, ['p-gain3', 'p-gain2', 'p-gain1']);
  assert.equal(coverageFor({ visibility, photoIds: plan.recommended.slice(0, 1) }).covered, 3);
  assert.equal(coverageFor({ visibility, photoIds: plan.recommended.slice(0, 2) }).covered, 5);
  assert.equal(coverageFor({ visibility, photoIds: plan.recommended.slice(0, 3) }).covered, 6);

  // 倒序打乱 views / candidates / poses，输出必须逐项一致
  const shuffledVis = {
    views: [...visibility.views].reverse(),
    candidates: [...visibility.candidates].reverse(),
  };
  const shuffledPoses = [...poses].reverse();
  assert.deepEqual(
    planRetakes({ visibility: shuffledVis, poses: shuffledPoses, budget: 3 }),
    plan,
  );
});

// ── 6. hasGone 与 B5 对齐 + 次级排序偏好 ────────────────────────────────────

test('hasGone 计入全部几何覆盖与主目标，同覆盖数时次级优先无 hasGone 候选', () => {
  const { views, poses } = makeBaseViewsAndPoses(
    [
      { photoId: 'p-gone2', az: 0, el: 15, dir: [0, 1, 0] },
      { photoId: 'p-clean1', az: 90, el: 15, dir: [0, 0, 1] },
      { photoId: 'p-gone1', az: 180, el: 15, dir: [0, 1, 1] },
    ],
    [{ photoId: 'orig', dir: [1, 0, 0] }],
  );

  // 场景 A：p-gone2 覆盖 2 条 hasGone 候选，p-clean1 覆盖 1 条无 hasGone 候选 -> 主目标优先总数 2 > 1
  const visPrimary = {
    views,
    candidates: [
      { id: 'g1', hasGone: true, groups: [{ key: 'k', visibleIn: ['orig', 'p-gone2'] }] },
      { id: 'g2', hasGone: true, groups: [{ key: 'k', visibleIn: ['orig', 'p-gone2'] }] },
      { id: 'clean1', hasGone: false, groups: [{ key: 'k', visibleIn: ['orig', 'p-clean1'] }] },
    ],
  };
  assert.deepEqual(coverageFor({ visibility: visPrimary, photoIds: ['p-gone2'] }), {
    coveredIds: ['g1', 'g2'],
    covered: 2,
    total: 3,
  });
  assert.deepEqual(planRetakes({ visibility: visPrimary, poses, budget: 1 }).recommended, ['p-gone2']);

  // 场景 B：同为新增覆盖 1 条时，优先无 hasGone 的 p-clean1 而非 hasGone 的 p-gone1
  const visTie = {
    views,
    candidates: [
      { id: 'g1', hasGone: true, groups: [{ key: 'k', visibleIn: ['orig', 'p-gone1'] }] },
      { id: 'clean1', hasGone: false, groups: [{ key: 'k', visibleIn: ['orig', 'p-clean1'] }] },
    ],
  };
  assert.deepEqual(planRetakes({ visibility: visTie, poses, budget: 1 }).recommended, ['p-clean1']);

  // 场景 C：已被原机位覆盖的候选不计入新增增益（验证只算新增达标）
  const { views: vBase, poses: pBase } = makeBaseViewsAndPoses(
    [
      { photoId: 'p-redundant', az: 0, el: 15, dir: [0, 0, 1] },
      { photoId: 'p-new', az: 90, el: 15, dir: [0, 1, 1] },
    ],
    [
      { photoId: 'orig-x', dir: [1, 0, 0] },
      { photoId: 'orig-y', dir: [0, 1, 0] },
    ],
  );
  const visAlready = {
    views: vBase,
    candidates: [
      { id: 'already-1', groups: [{ key: 'k', visibleIn: ['orig-x', 'orig-y', 'p-redundant'] }] },
      { id: 'already-2', groups: [{ key: 'k', visibleIn: ['orig-x', 'orig-y', 'p-redundant'] }] },
      { id: 'need-new', groups: [{ key: 'k', visibleIn: ['orig-x', 'p-new'] }] },
    ],
  };
  assert.deepEqual(coverageFor({ visibility: visAlready, photoIds: [] }), {
    coveredIds: ['already-1', 'already-2'],
    covered: 2,
    total: 3,
  });
  assert.deepEqual(planRetakes({ visibility: visAlready, poses: pBase, budget: 1 }).recommended, ['p-new']);
});

// ── 7. 成对协同与三视角多组协同 ──────────────────────────────────────────────

test('planRetakes 发现单张零增益的两视角成对协同，并正确处理三视角多组协同与前缀排序', () => {
  // 2 视角成对协同 + 1 视角单独增益混合
  const { views, poses } = makeBaseViewsAndPoses(
    [
      { photoId: 'syn-a', az: 0, el: 15, dir: [1, 0, 0] },
      { photoId: 'syn-b', az: 90, el: 15, dir: [0, 1, 0] },
      { photoId: 'solo-c', az: 180, el: 15, dir: [0, 0, 1] },
    ],
    [{ photoId: 'orig-y', dir: [0, 1, 0] }],
  );
  // solo-c 与 orig-y 联合覆盖 1 个候选；syn-a 与 syn-b 各自单拍对 c-syn1..3 均为 0（无 orig-y 可见），但合拍覆盖 3 个
  const vis2 = {
    views,
    candidates: [
      { id: 'c-solo', groups: [{ key: 'g', visibleIn: ['orig-y', 'solo-c'] }] },
      { id: 'c-syn1', groups: [{ key: 'g', visibleIn: ['syn-a', 'syn-b'] }] },
      { id: 'c-syn2', groups: [{ key: 'g', visibleIn: ['syn-a', 'syn-b'] }] },
      { id: 'c-syn3', groups: [{ key: 'g', visibleIn: ['syn-a', 'syn-b'] }] },
    ],
  };

  // budget=1：solo-c 覆盖 1 > syn-a/b 的 0
  assert.deepEqual(planRetakes({ visibility: vis2, poses, budget: 1 }).recommended, ['solo-c']);
  // budget=2：{syn-a, syn-b} 覆盖 3 > 任何含 solo-c 的组合（最多 1）
  const p2 = planRetakes({ visibility: vis2, poses, budget: 2 });
  assert.deepEqual([...p2.recommended].sort(), ['syn-a', 'syn-b']);
  assert.equal(coverageFor({ visibility: vis2, photoIds: p2.recommended }).covered, 3);
  // budget=3（同时验证默认 budget=3）：{syn-a, syn-b, solo-c} 覆盖 4；
  // 前缀曲线 (0, 3, 4) 的前缀和 3 > (1, 1, 4) 的前缀和 2，因此成对协同优先排在前两位。
  const p3 = planRetakes({ visibility: vis2, poses });
  assert.deepEqual(p3.recommended.slice(0, 2).sort(), ['syn-a', 'syn-b']);
  assert.equal(p3.recommended[2], 'solo-c');
  assert.equal(coverageFor({ visibility: vis2, photoIds: p3.recommended }).covered, 4);

  // 若 solo-c 覆盖 2 条候选，则 (2, 2, 5) 的前缀和 4 > (0, 3, 5) 的前缀和 3，solo-c 应排首位
  const vis2SoloFirst = {
    views,
    candidates: [
      ...vis2.candidates,
      { id: 'c-solo-2', groups: [{ key: 'g', visibleIn: ['orig-y', 'solo-c'] }] },
    ],
  };
  const p3SoloFirst = planRetakes({ visibility: vis2SoloFirst, poses, budget: 3 });
  assert.equal(p3SoloFirst.recommended[0], 'solo-c');
  assert.deepEqual(p3SoloFirst.recommended.slice(1).sort(), ['syn-a', 'syn-b']);
  assert.equal(coverageFor({ visibility: vis2SoloFirst, photoIds: p3SoloFirst.recommended }).covered, 5);

  // 3 视角多组协同：任选 2 张覆盖均为 0，仅 3 张合拍同时满足 g1 与 g2
  const { views: v3, poses: poses3 } = makeBaseViewsAndPoses(
    [
      { photoId: 'tri-1', az: 0, el: 15, dir: [1, 0, 0] },
      { photoId: 'tri-2', az: 90, el: 15, dir: [0, 1, 0] },
      { photoId: 'tri-3', az: 180, el: 15, dir: [0, 0, 1] },
    ],
    [],
  );
  const vis3 = {
    views: v3,
    candidates: [
      {
        id: 'c-triple',
        groups: [
          { key: 'g1', visibleIn: ['tri-1', 'tri-2'] },
          { key: 'g2', visibleIn: ['tri-2', 'tri-3'] },
        ],
      },
    ],
  };
  assert.equal(coverageFor({ visibility: vis3, photoIds: ['tri-1', 'tri-2'] }).covered, 0);
  assert.equal(coverageFor({ visibility: vis3, photoIds: ['tri-2', 'tri-3'] }).covered, 0);
  assert.equal(coverageFor({ visibility: vis3, photoIds: ['tri-1', 'tri-3'] }).covered, 0);
  const plan3 = planRetakes({ visibility: vis3, poses: poses3, budget: 3 });
  assert.deepEqual([...plan3.recommended].sort(), ['tri-1', 'tri-2', 'tri-3']);
  assert.equal(coverageFor({ visibility: vis3, photoIds: plan3.recommended }).covered, 1);
  // 1 张时无单张覆盖，优先可参与最多可配对组的 tri-2（参与 g1 与 g2 共 2 组）
  assert.deepEqual(planRetakes({ visibility: vis3, poses: poses3, budget: 1 }).recommended, ['tri-2']);
});

// ── 8. 角度分散与公平性（零增益时不抱团、远离原机位共线）──────────────────────

test('零覆盖增益时按角度分散挑选互不共线且远离原机位的视角，避免正背抱团', () => {
  const views = [
    { photoId: 'orig-x', dir: [1, 0, 0], existing: true },
    { photoId: 'retake-45-30', dir: dirFromAzEl(45, 30), existing: false },
    { photoId: 'retake-135-30', dir: dirFromAzEl(135, 30), existing: false },
    { photoId: 'retake-225-30', dir: dirFromAzEl(225, 30), existing: false },
    { photoId: 'p-collinear', dir: [-0.99, 0.141, 0], existing: false }, // 几乎与 orig-x 正背
    { photoId: 'p-y', dir: [0, 1, 0], existing: false },
    { photoId: 'p-z', dir: [0, 0, 1], existing: false },
  ];
  const poses = [
    { photoId: 'retake-45-30', az: 45, el: 30 },
    { photoId: 'retake-135-30', az: 135, el: 30 },
    { photoId: 'retake-225-30', az: 225, el: 30 },
    { photoId: 'p-collinear', az: 180, el: 15 },
    { photoId: 'p-y', az: 0, el: 90 },
    { photoId: 'p-z', az: 0, el: 0 },
  ];
  const visibility = { views, candidates: [] };
  const p2 = planRetakes({ visibility, poses, budget: 2 });
  // p-y 与 p-z 彼此正交 (1-|dot|=1) 且均与 orig-x 正交 (1-|dot|=1)
  assert.deepEqual(p2.recommended, ['p-y', 'p-z']);
  assert.ok(!p2.recommended.includes('p-collinear'));
});

// ── 9. 无效输入 / 未知视角 / 重复 ID 显式拒绝 ────────────────────────────────

test('coverageFor 与 planRetakes 显式拒绝无效输入、未知视角、重复 id 与缺失固定对照', () => {
  const { views, poses } = makeBaseViewsAndPoses(
    [{ photoId: 'extra-1', az: 0, el: 15 }],
    [{ photoId: 'orig-1', dir: [1, 0, 0] }],
  );
  const validVis = {
    views,
    candidates: [{ id: 'c1', groups: [{ key: 'g1', visibleIn: ['orig-1', 'extra-1'] }] }],
  };

  // coverageFor 非法入参
  assert.throws(() => coverageFor(null));
  assert.throws(() => coverageFor({ visibility: null, photoIds: [] }));
  assert.throws(() => coverageFor({ visibility: validVis, photoIds: 'extra-1' }));
  assert.throws(() => coverageFor({ visibility: validVis, photoIds: ['unknown-view'] }));
  assert.throws(() => coverageFor({ visibility: validVis, photoIds: ['extra-1', 'extra-1'] }));
  assert.throws(() => coverageFor({ visibility: validVis, photoIds: ['orig-1'] })); // 原机位重复

  // visibility 结构错误：重复 view / 零向量 / 未知 visibleIn / 重复 candidate / 重复 group key / 非法 hasGone
  assert.throws(() => coverageFor({
    visibility: { views: [...views, views[0]], candidates: [] },
    photoIds: [],
  }));
  assert.throws(() => coverageFor({
    visibility: { views: [{ photoId: 'v0', dir: [0, 0, 0], existing: true }], candidates: [] },
    photoIds: [],
  }));
  assert.throws(() => coverageFor({
    visibility: { views: [{ photoId: 'v0', dir: [NaN, 1, 0], existing: true }], candidates: [] },
    photoIds: [],
  }));
  assert.throws(() => coverageFor({
    visibility: { views: [{ photoId: 'v0', dir: [1, 0, 0], existing: 'yes' }], candidates: [] },
    photoIds: [],
  }));
  assert.throws(() => coverageFor({
    visibility: {
      views,
      candidates: [{ id: 'c1', groups: [{ key: 'g1', visibleIn: ['orig-1', 'ghost'] }] }],
    },
    photoIds: [],
  }));
  assert.throws(() => coverageFor({
    visibility: {
      views,
      candidates: [
        { id: 'dup', groups: [] },
        { id: 'dup', groups: [] },
      ],
    },
    photoIds: [],
  }));
  assert.throws(() => coverageFor({
    visibility: {
      views,
      candidates: [{
        id: 'c1',
        groups: [
          { key: 'dup-g', visibleIn: ['orig-1'] },
          { key: 'dup-g', visibleIn: ['extra-1'] },
        ],
      }],
    },
    photoIds: [],
  }));
  assert.throws(() => coverageFor({
    visibility: {
      views,
      candidates: [{ id: 'c1', hasGone: 'true', groups: [] }],
    },
    photoIds: [],
  }));

  // planRetakes 非法 budget / 重复 poses / 未知视角 / 原机位混入 poses / 缺失或歧义固定对照
  for (const badBudget of [0, -1, 4, 1.5, '2', null, NaN]) {
    assert.throws(() => planRetakes({ visibility: validVis, poses, budget: badBudget }));
  }
  assert.throws(() => planRetakes(null));
  assert.throws(() => planRetakes({ visibility: validVis, poses: 'not-array', budget: 1 }));
  assert.throws(() => planRetakes({ visibility: validVis, poses: [poses[0], poses[0]], budget: 2 }));
  assert.throws(() => planRetakes({
    visibility: validVis,
    poses: [...poses, { photoId: 'unknown-pose', az: 90, el: 15 }],
    budget: 3,
  }));
  assert.throws(() => planRetakes({
    visibility: validVis,
    poses: [...poses, { photoId: 'orig-1', az: 90, el: 15 }],
    budget: 3,
  }));
  assert.throws(() => planRetakes({
    visibility: validVis,
    poses: poses.slice(0, 2), // 缺少第 3 个固定对照 (225, 30)
    budget: 3,
  }));
  assert.throws(() => planRetakes({
    visibility: validVis,
    poses: poses.slice(1), // 缺少第 1 个固定对照 (45, 30)
    budget: 1,
  }));
  assert.throws(() => planRetakes({
    visibility: {
      views: [...views, { photoId: 'dup-angle', dir: dirFromAzEl(45, 30), existing: false }],
      candidates: [],
    },
    poses: [...poses, { photoId: 'dup-angle', az: 405, el: 30 }], // 与 retake-45-30 同角冲突
    budget: 1,
  }));
  assert.throws(() => planRetakes({
    visibility: validVis,
    poses: poses.map((p, idx) => (idx === 3 ? { ...p, el: 95 } : p)),
    budget: 3,
  }));
});

// ── 10. 小规模穷举校验（用直接调用 coverageFor 的暴力预言机逐一核验）──────────

test('小规模随机构造样本上，planRetakes 在 budget=1/2/3 下与暴力穷举覆盖预言机完全一致', () => {
  const rng = makeRng(20261213);

  for (let trial = 0; trial < 8; trial++) {
    const existingViews = [
      { photoId: 'orig-0', dir: dirFromAzEl(0, 15) },
      { photoId: 'orig-1', dir: dirFromAzEl(180, -15) }, // 与 orig-0 接近正背
    ];
    const extraAngles = [
      [0, 30], [60, 15], [90, 45], [150, 15], [210, 45], [270, 30], [315, 15],
    ];
    const extraPoses = extraAngles.map(([az, el], i) => ({
      photoId: `cand-pose-${i}`,
      az,
      el,
      // 故意混入非单位长度向量验证归一一致性
      dir: dirFromAzEl(az, el).map((c) => c * (1 + i * 0.7)),
    }));
    const { views, poses } = makeBaseViewsAndPoses(extraPoses, existingViews);
    const allViewIds = views.map((v) => v.photoId);

    const candidates = [];
    for (let c = 0; c < 18; c++) {
      // 含空组、单组、双组、三组，以及一个 34 组候选覆盖 >32 位位图分支
      const groupCount = c === 0 ? 0 : c === 1 ? 34 : 1 + Math.floor(rng() * 3);
      const groups = [];
      for (let g = 0; g < groupCount; g++) {
        const visibleIn = [];
        for (const vid of allViewIds) {
          const prob = c === 1 ? 0.55 : 0.28;
          if (rng() < prob) visibleIn.push(vid);
        }
        groups.push({ key: `g-${g}`, visibleIn });
      }
      candidates.push({
        id: `cand-${c}`,
        hasGone: rng() < 0.3,
        groups,
      });
    }

    const visibility = { views, candidates };
    const baseCov = coverageFor({ visibility, photoIds: [] });
    const baseSet = new Set(baseCov.coveredIds);
    const isGoneById = new Map(candidates.map((c) => [c.id, c.hasGone]));

    const evalStats = (ids) => {
      const cov = coverageFor({ visibility, photoIds: ids });
      let gain = 0;
      let cleanGain = 0;
      for (const id of cov.coveredIds) {
        if (!baseSet.has(id)) {
          gain++;
          if (!isGoneById.get(id)) cleanGain++;
        }
      }
      return { gain, cleanGain };
    };

    const poseIds = poses.map((p) => p.photoId);
    const M = poseIds.length;

    for (const budget of [1, 2, 3]) {
      const plan = planRetakes({ visibility, poses, budget });
      assert.equal(plan.recommended.length, budget);
      assert.equal(new Set(plan.recommended).size, budget);
      assert.deepEqual(
        plan.fixed,
        ['retake-45-30', 'retake-135-30', 'retake-225-30'].slice(0, budget),
      );

      const recStats = evalStats(plan.recommended);
      const fixStats = evalStats(plan.fixed);
      assert.ok(recStats.gain >= fixStats.gain, '推荐方案主目标不得低于固定对照');

      // 暴力穷举全部有序 budget 元组，核验 (finalGain, nonGoneFinalGain, prefixGainSum, prefix1Gain) 全局最优
      let bestTuple = [-1, -1, -1, -1];
      const checkSeq = (seq) => {
        const full = evalStats(seq);
        let prefixSum = 0;
        let prefix1 = 0;
        if (budget >= 2) {
          const s1 = evalStats(seq.slice(0, 1));
          prefix1 = s1.gain;
          prefixSum += s1.gain;
        }
        if (budget === 3) {
          const s2 = evalStats(seq.slice(0, 2));
          prefixSum += s2.gain;
        }
        const tuple = [full.gain, full.cleanGain, prefixSum, prefix1];
        for (let k = 0; k < 4; k++) {
          if (tuple[k] !== bestTuple[k]) {
            if (tuple[k] > bestTuple[k]) bestTuple = tuple;
            return;
          }
        }
      };

      if (budget === 1) {
        for (let a = 0; a < M; a++) checkSeq([poseIds[a]]);
      } else if (budget === 2) {
        for (let a = 0; a < M; a++) {
          for (let b = 0; b < M; b++) {
            if (a !== b) checkSeq([poseIds[a], poseIds[b]]);
          }
        }
      } else {
        for (let a = 0; a < M; a++) {
          for (let b = 0; b < M; b++) {
            if (b === a) continue;
            for (let c = 0; c < M; c++) {
              if (c !== a && c !== b) checkSeq([poseIds[a], poseIds[b], poseIds[c]]);
            }
          }
        }
      }

      let recPrefixSum = 0;
      let recPrefix1 = 0;
      if (budget >= 2) {
        recPrefix1 = evalStats(plan.recommended.slice(0, 1)).gain;
        recPrefixSum += recPrefix1;
      }
      if (budget === 3) {
        recPrefixSum += evalStats(plan.recommended.slice(0, 2)).gain;
      }
      assert.deepEqual(
        [recStats.gain, recStats.cleanGain, recPrefixSum, recPrefix1],
        bestTuple,
        `trial=${trial}, budget=${budget} 必须匹配暴力穷举最优四元组`,
      );
    }
  }
});

// ── 11. 72 机位完整网格性能与一致性校验 ─────────────────────────────────────

test('标准 72 机位完整网格上精确三视角求解在轻量时间内完成且与 coverageFor 一致', () => {
  const rng = makeRng(1802026);
  const poses = retakePoses();
  const views = [
    { photoId: 'orig-front', dir: dirFromAzEl(0, 0), existing: true },
    { photoId: 'orig-back', dir: dirFromAzEl(180, 0), existing: true },
    ...poses.map((p) => ({
      photoId: p.photoId,
      dir: dirFromAzEl(p.az, p.el),
      existing: false,
    })),
  ];

  const candidates = [];
  for (let c = 0; c < 120; c++) {
    const groupCount = 1 + (c % 3);
    const groups = [];
    for (let g = 0; g < groupCount; g++) {
      const centerAz = Math.floor(rng() * 24) * 15;
      const visibleIn = [];
      if (rng() < 0.35) visibleIn.push('orig-front');
      if (rng() < 0.25) visibleIn.push('orig-back');
      for (const p of poses) {
        const diff = Math.min(Math.abs(p.az - centerAz), 360 - Math.abs(p.az - centerAz));
        if (diff <= 45 && rng() < 0.45) visibleIn.push(p.photoId);
      }
      groups.push({ key: `g${g}`, visibleIn });
    }
    candidates.push({ id: `cand-${c}`, hasGone: c % 5 === 0, groups });
  }

  const visibility = { views, candidates };
  const t0 = performance.now();
  const plan = planRetakes({ visibility, poses, budget: 3 });
  const elapsedMs = performance.now() - t0;

  assert.equal(plan.recommended.length, 3);
  assert.equal(new Set(plan.recommended).size, 3);
  assert.deepEqual(plan.fixed, ['retake-45-30', 'retake-135-30', 'retake-225-30']);

  const baseCov = coverageFor({ visibility, photoIds: [] });
  const rec1 = coverageFor({ visibility, photoIds: plan.recommended.slice(0, 1) });
  const rec2 = coverageFor({ visibility, photoIds: plan.recommended.slice(0, 2) });
  const rec3 = coverageFor({ visibility, photoIds: plan.recommended });
  const fix3 = coverageFor({ visibility, photoIds: plan.fixed });

  assert.ok(baseCov.covered <= rec1.covered);
  assert.ok(rec1.covered <= rec2.covered);
  assert.ok(rec2.covered <= rec3.covered);
  assert.ok(rec3.covered >= fix3.covered);
  assert.ok(elapsedMs < 2000, `72 机位三视角精确求解耗时过长: ${elapsedMs.toFixed(1)}ms`);
});
