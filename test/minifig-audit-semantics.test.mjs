// 人仔审计语义（2026-11-08 修正 + 同日独立评审二轮修正）：竖直人仔接合 ≠ 水平悬臂；
// gravity 判据 = 0.05 真实失稳断言下限 + 人仔/薄壳不确定带显式输出。
//
// 背景（证据链见 docs/minifig-audit-fix.md 与 docs/60239-minifig-audit-diagnosis.md）：
//   · 旧审计把「站立人仔的髋部双榫」当成「0 颗凸点的无锁止转动副 + 水平悬臂」报
//     cantilever-single-stud，又把薄壳头部/帽子的实心盒代理质心 0.073 格（0.58mm）越界报成
//     gravity-topple「真实重力下会倾覆」——两者都被本仓库的官方 .dat 几何核验与真实质量
//     分布推翻：人仔髋部是 2 颗榫同时就位的平动锁死紧配合（与「2 颗凸点扣合才算抗弯」
//     的既有口径是同一条物理事实），真实质心在腰带高度、足底支撑内 ~0.5 格。
//   · 中间一版曾把全局倾覆阈值放宽到 0.25 来消除人仔误报，被独立评审否决：普通板件的
//     0.167/0.250 格真实失稳被全局吞掉，且运行时输出与「质心安全」完全同形。现行口径：
//     普通分量越界 > 0.05 格即断言 gravity-topple（真实失稳边界）；人仔/薄壳分量
//     （质量代理误差 ~0.2 格）的越界 ∈ (0, 0.25] 改走显式不确定通道
//     （info `gravity-overhang-uncertain` + stats.gravityOverhangUncertain）——
//     不把未知当稳定，也不放宽全局阈值。
//   · 本文件钉住修正后的语义边界：
//     ① 连接器物理类别单元钉：lockingClutchStats 的计数口径（榫眼=锁死、bar/clip=不锁、
//        同一颗凸点多受体去重）；
//     ② 正例：站立人仔（4 个整体朝向）恰好不含倾覆断言、恰好含不确定标记；普通砖块零误报；
//     ③ 负例：灯笼四臂 / bar↔clip 悬挑 / 单凸点柱顶宽帽 / 逐层外挑真实倾覆 —— 全部仍检出；
//     ④ 重力边界：0.167 格真实失稳（含 -x/+z/-z 镜像）必报、0.250/0.389 上锚必报、
//        配重孪生不报；0.05 与 0.25 两个常量边界用纯函数钉死；人仔 0.073 格
//        （目录颈榫前偏 × 薄壳计重）只产生不确定标记，不得断言倾覆、也不得静默。
//   · 判据共用 lockingClutchStats（validate 的 studPairCount 与 assembly 审计 _studPairs
//     同一实现），不允许两条路径各写一套口径。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  validate,
  partConnectors,
  lockingClutchStats,
  gravityToppleFindings,
  mergeCatalogParts,
  FORMAT,
  VERSION,
} from '../src/core/core.js';
import { createBuilder } from '../src/core/builder.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const cat = {
  parts: mergeCatalogParts(readJSON('catalog/parts-ldraw.json').parts, readJSON('catalog/parts.json').parts),
  colors: readJSON('catalog/colors.json').colors,
};

/** 最小人仔链（腿→上身→头→帽），rot 为整体朝向；返回可 validate 的模型 */
function minifigModel(rot = 0) {
  const b = createBuilder({ catalog: cat, meta: { name: 'standing-minifig', front: '+x' } });
  b.add('73200', 272, { at: [14, 0, 1], rot, step: 1, accessory: true, id: 'leg' });
  b.add('76382', 212, { on: 'leg', stud: 0, receptor: 0, rot, step: 2, accessory: true, id: 'torso' });
  b.add('3626b', 14, { on: 'torso', stud: 0, receptor: 1, rot, step: 2, accessory: true, id: 'head' });
  b.add('11303', 272, { on: 'head', stud: 0, receptor: 1, rot, step: 2, accessory: true, id: 'hat' });
  return b.model();
}

/** 通用合成模型（与 physics-audit.test.mjs 同一口径） */
function model(parts, extra = {}) {
  return {
    format: FORMAT,
    version: VERSION,
    meta: { name: '人仔审计语义测试', front: '+z' },
    parts: parts.map((p) => ({ color: 4, step: 1, ...p })),
    ...extra,
  };
}

// ════════════════════════════════════════════════════════════════════════
// ① 连接器物理类别单元钉（lockingClutchStats 唯一实现的计数口径）
// ════════════════════════════════════════════════════════════════════════

test('髋部双榫 = 2 处平动锁死离合器；旧口径 antistudPairs 恒 0（悬臂误报的根源）', () => {
  const legs = { id: 'leg', part: '73200', at: [0, 0, 0], rot: 0, up: '+y' };
  const torso = { id: 'torso', part: '76382', at: [0, 6, 0], rot: 0, up: '+y' };
  const stats = lockingClutchStats(partConnectors(legs, cat.parts['73200']), partConnectors(torso, cat.parts['76382']));
  assert.equal(stats.lockingClutches, 2, `髋部两颗榫同时就位必须计 2，实际 ${stats.lockingClutches}`);
  assert.equal(stats.antistudPairs, 0, '旧口径（只数 top/side×antistud）对 minifig 榫恒为 0——这正是旧误报的来源');
});

test('头↔帽：同一颗顶凸点同时匹配 antistud 与 minifig socket 只计 1 处（按凸点实例去重）', () => {
  const head = { id: 'head', part: '3626b', at: [0, 0, 0], rot: 0, up: '+y' };
  const hat = { id: 'hat', part: '11303', at: [0, 3, 0], rot: 0, up: '+y' };
  const stats = lockingClutchStats(partConnectors(head, cat.parts['3626b']), partConnectors(hat, cat.parts['11303']));
  assert.equal(stats.lockingClutches, 1, `一处物理紧配合不得虚增为 2，实际 ${stats.lockingClutches}`);
  assert.equal(stats.antistudPairs, 1, 'antistud 侧旧口径不变');
});

test('bar↔clip（把柄↔夹板）不是平动锁死离合器：lockingClutches = 0', () => {
  // 与 physics-audit.test.mjs ⑤ 的悬挑模型同位（把柄板 + 反扣夹板真实咬合）
  const barp = { id: 'barp', part: '48336', at: [0, 3, 0], rot: 0, up: '+y' };
  const clip = { id: 'clip', part: '60470', at: [0, 3, 2], rot: 180, up: '+y' };
  const stats = lockingClutchStats(partConnectors(barp, cat.parts['48336']), partConnectors(clip, cat.parts['60470']));
  assert.equal(stats.lockingClutches, 0, `bar↔clip 可滑动、不锁平动，必须计 0，实际 ${stats.lockingClutches}`);
  assert.equal(stats.antistudPairs, 0);
});

// ════════════════════════════════════════════════════════════════════════
// ② 正例：竖直人仔接合与普通砖块零误报
// ════════════════════════════════════════════════════════════════════════

test('站立人仔（腿→上身→头→帽）：恰好不含倾覆/悬臂断言，恰好含不确定标记（四个整体朝向）', () => {
  for (const rot of [0, 90, 180, 270]) {
    const r = validate(minifigModel(rot), cat, { seamAudit: true, motionAudit: true });
    assert.deepEqual(r.errors.map((e) => e.code), [], `rot${rot} 不得有 error：${JSON.stringify(r.errors.map((e) => e.msg.slice(0, 60)))}`);
    // 不把「零 warning」当通过标准：逐 code 断言豁免的确切边界——
    // 髋部双榫不是悬臂（不得报 cantilever-single-stud）；薄壳代理的亚分辨率越界
    // 不是倾覆断言（不得报 gravity-topple），但它必须以不确定标记显式留痕，不得静默。
    assert.deepEqual(
      r.warnings.filter((w) => w.code === 'cantilever-single-stud').map((w) => w.msg),
      [], `rot${rot} 髋部双榫不是悬臂：${JSON.stringify(r.warnings.map((w) => w.msg.slice(0, 80)))}`
    );
    assert.deepEqual(
      r.warnings.filter((w) => w.code === 'gravity-topple').map((w) => w.msg),
      [], `rot${rot} 人仔代理质心的亚分辨率越界不得断言倾覆：${JSON.stringify(r.warnings.map((w) => w.msg.slice(0, 80)))}`
    );
    const marks = (r.info || []).filter((i) => i.code === 'gravity-overhang-uncertain');
    assert.equal(marks.length, 1, `rot${rot} 必须恰好含 1 条不确定标记（实测越界 0.073 格落在 (0, 0.25] 带），实际 ${(r.info || []).map((i) => i.code)}`);
    assert.ok(marks[0].overhangDist > 0 && marks[0].overhangDist <= 0.25,
      `rot${rot} 不确定标记必须带 (0, 0.25] 内的实测越界，实际 ${marks[0].overhangDist}`);
    assert.equal(marks[0].resolution, 0.05, '不确定标记必须携带真实失稳下限 0.05');
    assert.equal(marks[0].uncertainAbove, 0.25, '不确定标记必须携带不确定带上限 0.25');
    assert.deepEqual(marks[0].parts.slice().sort(), ['hat', 'head', 'leg', 'torso'], '不确定标记应指向人仔四件');
    assert.equal(r.stats.gravityOverhangUncertain, 1, `rot${rot} stats.gravityOverhangUncertain 应为 1`);
  }
});

test('普通砖块：多点扣合的砖上砖 / 竖直窄叠柱 零悬臂警告（原有正例口径不变）', () => {
  const brickOnPlate = model([
    { id: 'plate', part: '3958', at: [0, 0, 0] },
    { id: 'brick', part: '3001', at: [1, 1, 1] },
  ]);
  assert.deepEqual(
    validate(brickOnPlate, cat, { seamAudit: true }).warnings.filter((w) => w.code === 'cantilever-single-stud'),
    [],
    '8 颗凸点扣合（≥2 锁死离合器）不得报悬臂'
  );
  const column = model([
    { id: 'leg', part: '3005', at: [0, 0, 0] },
    { id: 'top', part: '3068b', at: [0, 3, 0] },
  ]);
  assert.deepEqual(
    validate(column, cat, { seamAudit: true }).warnings.filter((w) => w.code === 'cantilever-single-stud'),
    [],
    '重力沿凸点轴的竖直窄叠柱（跨度 2 < 3）不得报悬臂'
  );
});

// ════════════════════════════════════════════════════════════════════════
// ③ 负例：真实危险悬臂与真实倾覆必须仍检出（豁免不得泛化）
// ════════════════════════════════════════════════════════════════════════

test('灯笼 v10 四臂的单凸点悬臂仍检出（physics-audit ③ 同源负样本，自含钉）', () => {
  const v10 = readJSON('examples/fixtures/lantern.v10.seam-defects.brick.json');
  const r = validate(v10, cat, { seamAudit: true });
  const hits = r.warnings.filter((w) => w.code === 'cantilever-single-stud');
  assert.ok(hits.length > 0, 'v10 臂链的单凸点连接必须仍报 cantilever-single-stud');
  assert.ok(hits.some((w) => w.parts.includes('p038')), `p038 所在臂必须在内，实际 ${JSON.stringify(hits.map((w) => w.parts.slice(0, 3)))}`);
});

test('bar↔clip 悬挑 ≥2 件且跨度 ≥3 仍检出（可滑动转动副无锁止，不得因人仔修正被豁免）', () => {
  const m = model([
    { id: 'base', part: '3001', color: 72, at: [0, 0, 0] },
    { id: 'barp', part: '48336', color: 72, at: [0, 3, 0] },
    { id: 'clip', part: '60470', color: 72, at: [0, 3, 2], rot: 180 },
    { id: 'arm', part: '3710', color: 72, at: [0, 4, 2], rot: 90 },
  ]);
  const r = validate(m, cat, { seamAudit: true });
  const cant = r.warnings.filter((w) => w.code === 'cantilever-single-stud');
  assert.equal(cant.length, 1, `bar↔clip 悬挑必须恰好报 1 条，实际 ${JSON.stringify(r.warnings.map((w) => w.code))}`);
  assert.match(cant[0].msg, /无锁止转动副/, '消息必须指明无锁止转动副');
});

test('单凸点柱顶 3 格宽帽仍检出——豁免只适用于「≥2 处锁死离合器」，不适用于单离合器宽分支', () => {
  // 1×1 柱（3005 + 3062b）顶上居中一顶 1×3 板（3622）：分支 2 件、跨度 3 格，
  // 与灯笼臂同构（顶板只压 1 颗凸点），修正后人仔语义不得把这类结构一并放行。
  const m = model([
    { id: 'base', part: '3005', at: [0, 0, 0] },
    { id: 'mid', part: '3062b', at: [0, 3, 0] },
    { id: 'cap', part: '3622', at: [-1, 6, 0] },
  ]);
  const r = validate(m, cat, { seamAudit: true });
  const cant = r.warnings.filter((w) => w.code === 'cantilever-single-stud');
  assert.equal(cant.length, 1, `单凸点 + 跨度 3 格分支必须报 1 条，实际 ${JSON.stringify(r.warnings.map((w) => w.code + ':' + w.msg.slice(0, 40)))}`);
  assert.deepEqual(cant[0].parts.slice().sort(), ['cap', 'mid'], '分支应指向柱顶两件');
});

// ════════════════════════════════════════════════════════════════════════
// ④ gravity 边界带：0.05 真实失稳必报（含 -x/+z/-z 镜像）、配重孪生不报、
//    人仔/薄壳不确定带 (0, 0.25] 显式留痕——不放宽全局阈值、不静默吞未知
// ════════════════════════════════════════════════════════════════════════

/** 普通板件模型（builder 构建；边界家族与镜像/孪生共用） */
function plateModel(parts) {
  const b = createBuilder({ catalog: cat, meta: { name: 'gravity-boundary', front: '+z' } });
  for (const [no, at, rot] of parts) b.add(no, 4, { at, ...(rot ? { rot } : {}), step: 1 });
  b.assert();
  return b.model();
}

// 边界家族（全普通板件 3023/3710/3024/3004，无人仔、无薄壳 → 质量代理误差 ≪ 0.05 格，
// 即评审探针 .tmpwork/review-boundary-probe.mjs 的 M1-M4）：
//   底座 1×2 板（着地 → 支撑凸包单侧 2 格）+ 1×4 板 + 外挑 1×2 板 + 内侧 1×1 配重
//   → 实算质心越界 0.167 格（1.33mm，刚体必倾覆）。
//   镜像对：-x / +z / -z 三个方向同构孪生（评审指出此前全仓无任何 gravity 镜像用例）。
const BOUNDARY_PX = [['3023', [0, 0, 0]], ['3710', [0, 1, 0]], ['3023', [3, 2, 0]], ['3024', [1, 2, 0]]];
const BOUNDARY_MX = [['3023', [2, 0, 0]], ['3710', [0, 1, 0]], ['3023', [-1, 2, 0]], ['3024', [2, 2, 0]]];
const BOUNDARY_PZ = [['3023', [0, 0, 0], 90], ['3710', [0, 1, 0], 90], ['3023', [0, 2, 3], 90], ['3024', [0, 2, 1]]];
const BOUNDARY_MZ = [['3023', [0, 0, -2], 90], ['3710', [0, 1, -4], 90], ['3023', [0, 2, -5], 90], ['3024', [0, 2, -2]]];
// 配重孪生：同一骨架，把内侧 1×1 配重换成整压底座上方的 1×2 砖（3004）→ 质心回到支撑凸包内。
const BOUNDARY_TWIN = [['3023', [0, 0, 0]], ['3710', [0, 1, 0]], ['3023', [3, 2, 0]], ['3004', [0, 2, 0]]];

test('gravity-topple：0.167 格真实失稳边界（+x 及 -x/+z/-z 镜像）必报，配重孪生不报', () => {
  const gtDist = (r) => r.warnings.filter((w) => w.code === 'gravity-topple')
    .map((w) => Number(/外侧 ([\d.]+) 格/.exec(w.msg)?.[1]));
  for (const [dir, parts] of [['+x', BOUNDARY_PX], ['-x', BOUNDARY_MX], ['+z', BOUNDARY_PZ], ['-z', BOUNDARY_MZ]]) {
    assert.deepEqual(
      gtDist(validate(plateModel(parts), cat, { seamAudit: true })),
      [0.167],
      `${dir} 方向 0.167 格真实失稳必须恰好报 1 条（越界 0.167）——0.05..0.25 带内不得被全局阈值吞掉`
    );
  }
  // 配重孪生：质心回到支撑凸包内 → 无倾覆断言；普通板件代理可靠 → 也无不确定标记。
  const twin = validate(plateModel(BOUNDARY_TWIN), cat, { seamAudit: true });
  assert.deepEqual(
    twin.warnings.filter((w) => w.code === 'gravity-topple').map((w) => w.msg),
    [], '配重孪生质心在支撑内不得报倾覆'
  );
  assert.equal(
    (twin.info || []).filter((i) => i.code === 'gravity-overhang-uncertain').length, 0,
    '普通板件质量代理可靠，不得产生不确定标记（不确定带只属于人仔/薄壳分量）'
  );
});

test('gravity-topple：0.250 / 0.389 格上锚必报（此前被 0.25 全局阈值吞掉的边界带）', () => {
  const gtDist = (r) => r.warnings.filter((w) => w.code === 'gravity-topple')
    .map((w) => Number(/外侧 ([\d.]+) 格/.exec(w.msg)?.[1]));
  // 去掉配重：越界恰为 0.250（旧 0.25 阈值 + 严格比较下的漏报锚点）
  assert.deepEqual(
    gtDist(validate(plateModel([['3023', [0, 0, 0]], ['3710', [0, 1, 0]], ['3023', [3, 2, 0]]]), cat, { seamAudit: true })),
    [0.25], '0.250 格上锚必须报'
  );
  // 外挑配重（1×1 放到外侧）：越界 0.389，上锚
  assert.deepEqual(
    gtDist(validate(plateModel([['3023', [0, 0, 0]], ['3710', [0, 1, 0]], ['3023', [3, 2, 0]], ['3024', [3, 3, 0]]]), cat, { seamAudit: true })),
    [0.389], '0.389 格上锚必须报'
  );
});

test('gravity 常量钉（纯函数）：0.05 真实失稳下限与 0.25 人仔不确定带上限的两侧边界', () => {
  // 合成几何：a 着地 x∈[8,10]（z∈[8,10]），b 等体积悬挑 x∈[10+2d, 12+2d]
  // → 合成质心水平越界恰为 d。阈值漂移即失败：这是对 GRAVITY_TOPPLE_RESOLUTION=0.05
  // 与 GRAVITY_TOPPLE_PROXY_BOUND=0.25 的数值钉（评审指出常量此前未被任何测试钉住）。
  const box = (x0, x1, y0, y1, z0, z1) => ({ x0, x1, y0, y1, z0, z1 });
  const mk = (d) => {
    const boxesMap = new Map([['a', [box(8, 10, 0, 1, 8, 10)]], ['b', [box(10 + 2 * d, 12 + 2 * d, 1, 2, 8, 10)]]]);
    return {
      entries: [{ id: 'a', box: boxesMap.get('a')[0] }, { id: 'b', box: boxesMap.get('b')[0] }],
      boxesMap,
      adj: new Map([['a', new Set(['b'])], ['b', new Set(['a'])]]),
      groundY: 0,
    };
  };
  // 普通分量（可靠代理）：0.04 不报、0.06 报 → 下限钉在 0.05
  assert.deepEqual(gravityToppleFindings(mk(0.04)).topple, [], '越界 0.04（<0.05）不报');
  const g06 = gravityToppleFindings(mk(0.06));
  assert.deepEqual(g06.topple.map((f) => f.overhangDist), [0.06], '越界 0.06（>0.05）必须报');
  assert.equal(g06.topple[0].proxyReliable, true, '普通分量应标注代理可靠');
  // 人仔/薄壳分量（不可靠代理）：(0, 0.25] 全带宽走 uncertain——0.04/0.06/0.24 均不得断言倾覆；
  // 越界 0.26（>0.25）即使代理不可靠也断言倾覆 → 上限钉在 0.25
  for (const d of [0.04, 0.06, 0.24]) {
    const g = gravityToppleFindings({ ...mk(d), unreliableProxyIds: new Set(['b']) });
    assert.deepEqual(g.topple, [], `越界 ${d}（≤0.25）对人仔/薄壳分量不得断言倾覆`);
    assert.deepEqual(g.uncertain.map((f) => f.overhangDist), [d], `越界 ${d} 必须以不确定标记留痕`);
    assert.equal(g.uncertain[0].resolution, 0.05, '不确定条目必须携带真实失稳下限');
    assert.equal(g.uncertain[0].uncertainAbove, 0.25, '不确定条目必须携带不确定带上限');
  }
  const g26 = gravityToppleFindings({ ...mk(0.26), unreliableProxyIds: new Set(['b']) });
  assert.deepEqual(g26.uncertain, [], '越界 0.26 超出不确定带上限，不得归入 uncertain');
  assert.deepEqual(g26.topple.map((f) => f.overhangDist), [0.26], '越界 0.26 必须断言倾覆');
  assert.equal(g26.topple[0].proxyReliable, false, '断言应标注该分量代理不可靠');
});

test('gravity-topple：逐层外挑「梯子」塔仍检出，越界 2.294 格远超 0.05 断言下限', () => {
  const toppleModel = model([
    { id: 'base', part: '3004', color: 1, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
    { id: 'b1', part: '3001', color: 1, at: [0, 3, 0], rot: 0, up: '+y', step: 2 },
    { id: 'b2', part: '3001', color: 1, at: [2, 6, 0], rot: 0, up: '+y', step: 3 },
    { id: 'b3', part: '3001', color: 1, at: [4, 9, 0], rot: 0, up: '+y', step: 4 },
    { id: 'b4', part: '3001', color: 1, at: [4, 12, 0], rot: 0, up: '+y', step: 5 },
  ]);
  const r = validate(toppleModel, cat, { seamAudit: true });
  const gt = r.warnings.filter((w) => w.code === 'gravity-topple');
  assert.equal(gt.length, 1, `重心显著越界必须报 gravity-topple，实际 ${JSON.stringify(r.warnings.map((w) => w.code))}`);
  const dist = Number(/外侧 ([\d.]+) 格/.exec(gt[0].msg)?.[1]);
  assert.ok(dist > 2, `实测越界 ${dist} 必须远超 0.05 格真实失稳下限（排除代理噪声解释）`);

  // 配重/补柱后归零（与 physics-audit :532 同源反例）
  const balanced = structuredClone(toppleModel);
  balanced.parts.push(
    { id: 'leg1', part: '3004', color: 1, at: [6, 0, 0], rot: 0, up: '+y', step: 1 },
    { id: 'leg2', part: '3004', color: 1, at: [6, 3, 0], rot: 0, up: '+y', step: 2 },
    { id: 'leg3', part: '3004', color: 1, at: [6, 6, 0], rot: 0, up: '+y', step: 3 },
  );
  assert.equal(
    validate(balanced, cat, { seamAudit: true }).warnings.filter((w) => w.code === 'gravity-topple').length,
    0,
    '支撑凸包覆盖质心后不应再报'
  );
});

test('gravity-topple：站立人仔 0.073 格越界（目录颈榫前偏 × 薄壳计重）= 不确定标记，非倾覆断言亦非静默', () => {
  // 该越界由目录盒对人仔头部/帽子的前偏摆放（官方 .dat 核验 +1.0/+1.4 格）与薄壳实心化
  // 计重（3~7 倍高估）叠加产生；真实质心按官方几何/真实质量分布全部落回足底支撑内。
  // 人仔质量代理误差 ~0.2 格 > 越界本身 → 不断言倾覆；但「未知」不得静默——必须以
  // gravity-overhang-uncertain 留痕（四朝向的完整边界在 ② 正例钉住）。目录侧修正
  // 76382/11303 摆放（docs/minifig-audit-fix.md §7.1 移交项）后，越界归零、标记自然消失。
  const r = validate(minifigModel(0), cat, { seamAudit: true });
  assert.deepEqual(
    r.warnings.filter((w) => w.code === 'gravity-topple').map((w) => w.msg),
    [],
    '人仔代理质心的亚分辨率越界不得报倾覆'
  );
  const marks = (r.info || []).filter((i) => i.code === 'gravity-overhang-uncertain');
  assert.equal(marks.length, 1, '不得静默：必须恰好含 1 条不确定标记');
  assert.ok(marks[0].overhangDist > 0 && marks[0].overhangDist <= 0.25,
    `不确定标记必须带 (0, 0.25] 内的实测越界，实际 ${marks[0].overhangDist}`);
  assert.equal(r.stats.gravityOverhangUncertain, 1, 'stats.gravityOverhangUncertain 应为 1');
});
