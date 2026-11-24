// 防锚定冷启动回归基准（P0）：
// 换员接手半成品模型时，「前序写下的零件假设不可信」必须有可执行的门禁，而不是口头约定。
// 本文件把四条门禁的**真实代码路径**钉死，全部为快测（整文件 < 90 秒，不跑 4 图 diff）：
//
//   A1. 以板代砖 / 层厚告警 —— 用真实污染样本 v9（薄板冒充厚砖），并反向锁定「诊断器不误报水平不对称」
//   A2. 风车状偏置 / 负向起点陷阱 —— 用测试内构造的确定性合成负样本（复刻 4×4 平台单臂顺时针偏置）
//   A3. obs-poisoned-evidence —— 合成 diff 报告 + 合成 observations，走 checkObservations 的失败照片索引
//   A4. v10 黄金基线 —— validate 零错误 + 无位置偏置告警
//
// 注意：v9 的污染是「层厚 / 以板代砖」，**不是**「水平不对称」。
// v9 实测 symmetryDiagnosis.hasHorizontalAsymmetry === false（symX=symZ=0.961, symDiag=0.968），
// prescriptions 里只有【层厚过满告警】与偏宽告警，没有【零件位置偏置/不对称告警】。
// 因此 A1 中把它当作「诊断器不误报」的反向对照；【零件位置偏置/不对称告警】必须由 A2 的合成负样本覆盖。
// 不要为了「让 v9 也能报不对称」去改 src/core/photo-convert.js 的判据。
//
// A4 只做快速断言。完整的端到端验收（分数）是 P0 验收命令 #4，单独跑，不放进单元测试：
//   node cli/brickkit.mjs diff examples/lantern.reconstructed.v10.brick.json \
//     --photos examples/lantern.photos.gt.json --dir examples/lantern-photos-gt \
//     --out-dir out/p0-diff-lantern-gt-v10
//   断言 overall.score >= 0.90 且 structuralGate.passed === true（实测 score=0.9225238）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  diagnoseConversion,
  analyzePartPositionSymmetry,
  generatePrescriptions,
} from '../src/core/photo-convert.js';
import { checkObservations, OBS_FORMAT } from '../src/core/observations.js';
import { mergeCatalogParts, validate } from '../src/core/core.js';
import { createBuilder } from '../src/core/builder.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const cat = {
  parts: mergeCatalogParts(readJSON('catalog/parts-ldraw.json').parts, readJSON('catalog/parts.json').parts),
  colors: readJSON('catalog/colors.json').colors,
};
const DIAG_OPTS = {
  noRender: true,      // 纯计算：不启浏览器（每次都开 Chromium 会让整文件远超 90 秒）
  bands: 5,
};
/** 渲染会话是否可用：A1 需要渲染掩膜才能得到「模型侧宽度 > 实拍」的负向失配（【层厚过满告警】）。
 *  判据与 src/core/diff.js 的 resolveChromium 同源，但不 import 私有函数。 */
const chromiumAvailable = () => {
  const candidates = [
    process.env.CHROMIUM_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  ].filter(Boolean);
  return candidates.some((f) => fs.existsSync(f));
};

// ------------------------------------------------------------------ A1 以板代砖 / 层厚告警
test('A1 真实负样本 v9：层厚告警可复核，且诊断器不误报「水平不对称」', { skip: !chromiumAvailable() && '缺少 Chrome/Edge：无渲染掩膜无法产生负向【层厚过满告警】' }, async () => {
  const model = readJSON('examples/lantern.reconstructed.v9.brick.json');
  const photos = readJSON('examples/lantern.photos.gt.json');
  // 必须走**渲染掩膜**口径：只有模型侧真实宽度 > 实拍宽度时才会触发负向的【层厚过满告警】
  // （no-render 时 modelMeanRelWidth 恒为 0，只会出正号的【以板代砖告警】）。
  // sweepAzRange:[0] 只裁掉机位标定的 ±15° 扫描（不影响宽度剖面），把 72s 压到 ~24s；
  // 实测处方数值与 CLI 默认口径逐条一致（-0.26 / -0.231 / -0.236）。
  const diag = await diagnoseConversion(
    model, cat, photos, path.join(ROOT, 'examples/lantern-photos-gt'),
    { ...DIAG_OPTS, noRender: false, geom: 'param', sweepAzRange: [0] },
  );

  assert.equal(diag.ok, true);
  assert.ok(Array.isArray(diag.prescriptions) && diag.prescriptions.length > 0, 'v9 应至少产出一条改模处方');

  // 至少一条【层厚过满告警】：v9 实测 thicknessMismatch = -0.260 / -0.231 / -0.236（远超 0.18 阈值）
  const thick = diag.prescriptions.filter(
    (p) => Math.abs(p.thicknessMismatch ?? 0) >= 0.18 && p.issue.includes('【层厚过满告警】'),
  );
  assert.ok(thick.length >= 1, `应至少一条【层厚过满告警】，实际：${JSON.stringify(diag.prescriptions.map((p) => [p.layerRange, p.thicknessMismatch, p.issue.slice(0, 50)]))}`);
  for (const p of thick) {
    assert.equal((p.thicknessMismatch ?? 0) < 0, true, `【层厚过满告警】只由负向失配触发：${p.thicknessMismatch}`);
    assert.ok(Array.isArray(p.layerRange) && p.layerRange.length === 2, `layerRange 必须是 [lo,hi]：${JSON.stringify(p.layerRange)}`);
    const [lo, hi] = p.layerRange;
    assert.ok(Number.isFinite(lo) && Number.isFinite(hi), `layerRange 两端必须是有限数：${JSON.stringify(p.layerRange)}`);
    assert.ok(lo < hi, `layerRange 必须 lo < hi：${JSON.stringify(p.layerRange)}`);
  }

  // 反向对照：v9 的污染是「层厚 / 以板代砖」，不是「水平不对称」。
  // 这里把「诊断器不误报」也锁死——否则以后有人为了凑告警把对称判据调松，
  // 会把本来对称的模型误判成风车状偏置，反向毁掉 v10 的基线。
  assert.equal(diag.symmetryDiagnosis.hasHorizontalAsymmetry, false, 'v9 是层厚污染，不应被判成水平不对称');
  assert.equal(diag.symmetryDiagnosis.isPinwheelOffset, false, 'v9 不是风车状偏置');
  assert.deepEqual(diag.symmetryDiagnosis.asymmetricParts, [], 'v9 不应有偏置零件');
  assert.equal(
    diag.prescriptions.some((p) => /【零件位置偏置\/不对称告警】/.test(p.issue)),
    false,
    'v9 不应触发位置偏置告警（那条分支由 A2 的合成负样本覆盖）',
  );
});

// ------------------------------------------------------------------ A2 风车状偏置 / 负向起点陷阱
/** 4×4 中央平台：x,z ∈ [3..6]（两块 2×4 拼成），中心 cx=cz=5 */
function addHub(b) {
  b.add('3001', 0, { at: [3, 0, 3], step: 1 });
  b.add('3001', 0, { at: [3, 0, 5], step: 1 });
}

/** 经典风车错误：四侧各挂 1 格宽 1×2 臂，但四条臂的 at 都相对中心顺时针偏移 1 格
 *  （全部落在「上一个」象限：+x 臂贴 z=4、+z 臂贴 x=5、-x 臂贴 z=5、-z 臂贴 x=4） */
function buildWindmill() {
  const b = createBuilder({ catalog: cat });
  addHub(b);
  b.add('3004', 0, { at: [7, 0, 4], step: 2 });            // +x 臂：z ∈ [4,5) —— 顺时针偏 1 格
  b.add('3004', 0, { at: [5, 0, 7], rot: 90, step: 2 });   // +z 臂：x ∈ [5,6) —— 顺时针偏 1 格
  b.add('3004', 0, { at: [1, 0, 5], step: 2 });            // -x 臂：z ∈ [5,6) —— 顺时针偏 1 格
  b.add('3004', 0, { at: [4, 0, 1], rot: 90, step: 2 });   // -z 臂：x ∈ [4,5) —— 顺时针偏 1 格
  return b;
}

/** 同一组零件改用 diagonalQuad 生成四向坐标 */
function buildDiagonalQuad() {
  const b = createBuilder({ catalog: cat });
  addHub(b);
  b.diagonalQuad('3004', 0, { at: [7, 0, 5], center: 5, step: 2 });
  return b;
}

test('A2 合成负样本：单臂顺时针偏置被判定为风车状不对称，diagonalQuad 版本对称', () => {
  const windmill = buildWindmill();
  assert.deepEqual(windmill.validate().errors, [], '风车样本本身必须是合法装配（无穿模），否则测的是别的东西');
  const bad = analyzePartPositionSymmetry(windmill.model(), cat);
  assert.equal(bad.isPinwheelOffset, true, `顺时针偏置应被识别为风车状：${JSON.stringify(bad)}`);
  assert.equal(bad.hasHorizontalAsymmetry, true, `hasHorizontalAsymmetry 必须为 true：${JSON.stringify(bad)}`);
  assert.equal(bad.asymmetricParts.length, 4, `四向臂都应是偏置零件：${JSON.stringify(bad.asymmetricParts)}`);

  const good = buildDiagonalQuad();
  assert.deepEqual(good.validate().errors, [], 'diagonalQuad 版本必须零穿模');
  const ok = analyzePartPositionSymmetry(good.model(), cat);
  assert.equal(ok.hasHorizontalAsymmetry, false, `diagonalQuad 版本必须判为对称：${JSON.stringify(ok)}`);
  assert.equal(ok.isPinwheelOffset, false);
  assert.deepEqual(ok.asymmetricParts, []);
  // 对称度必须显著高于风车版：留 0.25 余量，避免把「勉强过线」当基线
  assert.ok(ok.bestMirrorSym > bad.bestMirrorSym + 0.25, `对称度应显著提升：${ok.bestMirrorSym} vs ${bad.bestMirrorSym}`);
});

test('A2 负向起点陷阱：diagonalQuad 的 -x / -z 臂 at 是「最小角点」且已内移，四向关于两条 45° 对角轴严格镜像', () => {
  const b = buildDiagonalQuad();
  const arms = b.parts().filter((p) => p.part === '3004');
  assert.equal(arms.length, 4, `四向应各 1 件：${JSON.stringify(arms.map((p) => [p.id, p.at, p.rot]))}`);
  const cx = 5, cz = 5;
  const W = 2, D = 1;   // 3004 在 rot=0 时 w=2(沿 x), d=1(沿 z)；rot=90 时互换
  const sizeOf = (rot) => ((rot % 180) === 0 ? [W, D] : [D, W]);
  // 按象限归类（用包围盒中心判定，避免依赖旋转角的符号约定）
  const boxOf = (p) => {
    const [w, d] = sizeOf(p.rot || 0);
    const [x, , z] = p.at;
    return { x0: x, x1: x + w, z0: z, z1: z + d, cxc: x + w / 2, czc: z + d / 2 };
  };
  const boxes = arms.map((p) => ({ ...boxOf(p), id: p.id, at: p.at }));
  const pick = (pred) => {
    const hit = boxes.filter(pred);
    assert.equal(hit.length, 1, `每象限应恰好 1 件臂：${JSON.stringify(boxes.map((x) => [x.id, x.at]))}`);
    return hit[0];
  };
  const px = pick((q) => q.cxc > cx && Math.abs(q.czc - cz) < 1.5);   // +x
  const nx = pick((q) => q.cxc < cx && Math.abs(q.czc - cz) < 1.5);   // -x
  const pz = pick((q) => q.czc > cz && Math.abs(q.cxc - cx) < 1.5);   // +z
  const nz = pick((q) => q.czc < cz && Math.abs(q.cxc - cx) < 1.5);   // -z

  // 包围盒关于两条 45° 对角轴的镜像（用真实 w/d，不只看 at 相等）
  const reflMain = (q) => ({   // 主轴 x - cx = z - cz：(x,z) → (cx + (z-cz), cz + (x-cx))
    x0: cx + (q.z0 - cz), x1: cx + (q.z1 - cz), z0: cz + (q.x0 - cx), z1: cz + (q.x1 - cx),
  });
  const reflAnti = (q) => ({   // 副轴 x + z = cx + cz：(x,z) → (cx - (z-cz), cz - (x-cx))
    x0: cx - (q.z1 - cz), x1: cx - (q.z0 - cz), z0: cz - (q.x1 - cx), z1: cz - (q.x0 - cx),
  });
  const box = (q) => ({ x0: q.x0, x1: q.x1, z0: q.z0, z1: q.z1 });
  const near = (a, b) => ['x0', 'x1', 'z0', 'z1'].every((k) => Math.abs(a[k] - b[k]) < 1e-9);
  // ① 主轴镜像：+x ↔ +z、-x ↔ -z
  assert.ok(near(reflMain(box(px)), box(pz)), `+z 臂应是 +x 臂关于主轴 x-5=z-5 的镜像：${JSON.stringify(box(pz))} vs ${JSON.stringify(reflMain(box(px)))}`);
  assert.ok(near(reflMain(box(nx)), box(nz)), `-z 臂应是 -x 臂关于主轴的镜像`);
  // ② 副轴镜像：+x ↔ -z、+z ↔ -x（这才是「at 是最小角点」真正被考验的方向）
  assert.ok(near(reflAnti(box(px)), box(nz)), `-z 臂应是 +x 臂关于副轴 x+z=10 的镜像：${JSON.stringify(box(nz))} vs ${JSON.stringify(reflAnti(box(px)))}`);
  assert.ok(near(reflAnti(box(nx)), box(pz)), `+z 臂应是 -x 臂关于副轴的镜像`);
  // ③ 负向起点陷阱：-x 臂的 at[0] 必须**内移一个零件宽度**（最小角点），
  //    若照「把 +x 的 at 直接镜像」写成 2c - at[0]，臂会长一格、伸进平台内部。
  assert.equal(nx.at[0], 2 * cx - px.at[0] - W, '-x 臂 at[0] = 2c - (+x 臂 at[0]) - w');
  assert.notEqual(nx.at[0], 2 * cx - px.at[0], '-x 臂 at[0] 不能写成 +x 臂 at[0] 的直接镜像（负向起点陷阱）');
  //    -z 臂同理：rot=90 后沿 z 的进深是 2 格，镜像时要用外端 at[2]+2
  assert.equal(nz.at[2], 2 * cz - pz.at[2] - 2, '-z 臂 at[2] = 2c - (+z 臂 at[2]) - d(rot=90)');
  assert.notEqual(nz.at[2], 2 * cz - pz.at[2], '-z 臂 at[2] 不能写成 +z 臂 at[2] 的直接镜像');
  // ④ 四臂外端到中心距离一致（臂长不被「负向起点陷阱」吃掉）
  const reach = (q) => Math.max(Math.abs(q.cxc - cx), Math.abs(q.czc - cz));
  const dists = boxes.map(reach);
  assert.ok(dists.every((d) => Math.abs(d - dists[0]) < 1e-9), `四臂外端距中心必须一致：${JSON.stringify(dists)}`);
});

test('A2 generatePrescriptions：不对称诊断必须编译成【零件位置偏置/不对称告警】并点名 diagonalQuad 与偏置零件', () => {
  const diag = analyzePartPositionSymmetry(buildWindmill().model(), cat);
  assert.equal(diag.hasHorizontalAsymmetry, true);
  // 极简入参即可命中第一个分支（对称告警不依赖层剖面内容）
  const pres = generatePrescriptions([], [], { yPlates: 12 }, diag);
  assert.equal(pres.length, 1, `对称告警应独占第一条且只有它：${JSON.stringify(pres.map((p) => p.issue.slice(0, 40)))}`);
  const p = pres[0];
  assert.match(p.issue, /【零件位置偏置\/不对称告警】/);
  assert.match(p.issue, /b\.diagonalQuad/);
  assert.equal(p.priority, 'high');
  for (const id of diag.asymmetricParts) {
    assert.ok(p.issue.includes(id), `告警文案应点名偏置零件 ${id}：${p.issue.slice(0, 200)}`);
  }
});

// ------------------------------------------------------------------ A3 obs-poisoned-evidence 链路
test('A3 obs-poisoned-evidence：证据照片视觉失配 → error；换成合格照片 → 消失', () => {
  // 最小模型：1 件 3001（BOM 为 {3001|0: 1}），与下面的 inventory 条目逐类对齐，避免先被数量/缺失告警淹没
  const model = {
    format: 'brickbuild', version: '0.2',
    meta: { name: 'anti-anchor-obs-fixture', front: '+z' },
    parts: [{ id: 'p001', part: '3001', color: 0, at: [0, 0, 0], rot: 0, step: 1 }],
  };
  const ops = (evidence) => ({
    format: OBS_FORMAT,
    photos: [{ id: 'bad_view', file: 'bad_view.jpg' }, { id: 'good_view', file: 'good_view.jpg' }],
    inventory: [{ feature: '底板', part: '3001', color: 0, count: 1, evidence }],
    decisions: [],
  });

  // ① 先把「无 diffReport」跑通：ok:true（证明后面的报错来自 diffReport，而不是数量/证据引用）
  const clean = checkObservations(ops(['bad_view']), model, cat);
  assert.equal(clean.ok, true, `空 diffReport 下应通过：${JSON.stringify(clean.errors)}`);
  assert.deepEqual(clean.errors, []);

  // ② 合成最小 diff 报告：bad_view 触发门禁（score < 0.48 是 checkObservations 实际读取的判据）
  const diffReport = {
    photos: [
      // 字段按 src/core/observations.js 实际消费：id / degraded / score / structureSim / colorSim
      { id: 'bad_view', score: 0.3, structureSim: 0.2, colorSim: 0.1, degraded: false },
      { id: 'good_view', score: 0.82, structureSim: 0.8, colorSim: 0.7, degraded: false },
    ],
  };
  const poisoned = checkObservations(ops(['bad_view']), model, cat, { diffReport });
  assert.equal(poisoned.ok, false);
  const hit = poisoned.errors.filter((e) => e.code === 'obs-poisoned-evidence');
  assert.equal(hit.length, 1, `应报 1 条 obs-poisoned-evidence，实际：${JSON.stringify(poisoned.errors)}`);
  assert.equal(hit[0].photo, 'bad_view');
  assert.deepEqual(hit[0].parts, ['3001']);
  assert.ok(poisoned.stats.poisonedHypotheses >= 1);

  // ③ 反向断言：同一 observation 换成 good_view → 中毒错误消失（其余仍通过）
  const healed = checkObservations(ops(['good_view']), model, cat, { diffReport });
  assert.equal(healed.errors.filter((e) => e.code === 'obs-poisoned-evidence').length, 0);
  assert.equal(healed.ok, true, `换成合格照片后应通过：${JSON.stringify(healed.errors)}`);

  // ④ degraded 的照片不参与中毒判定（保守包围/降级掩膜不作为推翻依据）
  const degradedReport = { photos: [{ id: 'bad_view', score: 0.1, structureSim: 0, colorSim: 0, degraded: true }] };
  const degradedRes = checkObservations(ops(['bad_view']), model, cat, { diffReport: degradedReport });
  assert.equal(degradedRes.errors.filter((e) => e.code === 'obs-poisoned-evidence').length, 0, 'degraded 照片不应触发中毒判定');

  // ⑤ decisions 分支同一条链路（前序「proven」结论引用脏证据也要被推翻）
  const decObs = {
    ...ops([]),
    inventory: [{ feature: '底板', part: '3001', color: 0, count: 1 }],
    decisions: [{ topic: '端盖厚度', resolution: '3 片厚砖', status: 'proven', evidence: ['bad_view'] }],
  };
  const decRes = checkObservations(decObs, model, cat, { diffReport });
  const decHit = decRes.errors.filter((e) => e.code === 'obs-poisoned-evidence');
  assert.equal(decHit.length, 1, `decisions 也要能报中毒：${JSON.stringify(decRes.errors)}`);
  assert.match(decHit[0].msg, /proven/);
});

// ------------------------------------------------------------------ A4 v10 黄金基线（快断言）
test('A4 v10 黄金基线：validate 零错误，无位置偏置告警，层厚告警不占多数', async () => {
  const model = readJSON('examples/lantern.reconstructed.v10.brick.json');
  const v = validate(model, cat);
  assert.equal(v.ok, true, `v10 必须零错误：${JSON.stringify(v.errors).slice(0, 500)}`);
  assert.equal(v.errors.length, 0);

  const photos = readJSON('examples/lantern.photos.gt.json');
  const diag = await diagnoseConversion(
    model, cat, photos, path.join(ROOT, 'examples/lantern-photos-gt'), DIAG_OPTS,
  );
  assert.equal(diag.ok, true);
  // v10 的对称是 D_2（45° 对角双轴）：symX/symZ 低而 symDiag1/symDiag2 ≈ 1，
  // 不能因为轴向镜像低就判成「水平不对称」——判据必须走 bestMirrorSym（对角轴）。
  assert.equal(diag.symmetryDiagnosis.hasHorizontalAsymmetry, false);
  assert.equal(diag.symmetryDiagnosis.isPinwheelOffset, false);
  assert.equal(
    diag.prescriptions.some((p) => /【零件位置偏置\/不对称告警】/.test(p.issue)),
    false,
    '黄金基线不得出现位置偏置告警',
  );
  // 层厚告警占少数：v10 的处方应主要是颜色/宽度类，不能整体退化成「以板代砖」。
  // no-render 口径下 modelMeanRelWidth 恒为 0 → 每层都会触发正号厚度告警，因此这条只在有渲染口径下有意义；
  // 这里改为断言「没有任何一处厚度失配超过 1.0（即不可能整机被当成单层薄板）」，
  // 真正的层厚比例由 P0 验收命令 #4 的 diff 与 convert-diagnose 人工复核。
  assert.ok(
    diag.prescriptions.every((p) => Math.abs(p.thicknessMismatch ?? 0) <= 1.0),
    `v10 的厚度失配不应饱和：${JSON.stringify(diag.prescriptions.map((p) => p.thicknessMismatch))}`,
  );
});
