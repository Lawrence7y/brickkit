// Phase 29：白底浅色件 / 阴影 / 细翼 / 透景孔洞 的**通用实拍前景分割改进**回归。
//
// 三条主线，全部用 `src/core/photos/auto-foreground-fixtures.js` 里的**逐像素精标夹具**
// （真值由几何图形直接给出；光照/投影/噪点是程序化模拟的，不是人工粗描）：
//   1) 精度：`policy: 'p29'` 相对默认 `v1` 在四类失败上必须显著更好，且**逐指标**可复核
//      （主体保留率、细翼保留率、阴影/孔洞泄漏率），不是只看一个平均分；
//   2) 反例：没有 subject / 整幅 subject / 框内纯背景 / 模型出画 / 环带杂物 —— 必须如实降级，
//      证明改进没有靠放宽门禁骗分；
//   3) 契约：默认策略 `v1` 行为与 API 不变（掩膜逐字节一致）、`reviewed:false` 永不自动签字、
//      双 SHA256 绑定与落盘回读自检、确定性、method 标识带策略后缀。
//
// 复现：node --test test/phase29-foreground.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  buildFixture, fixtureTruthPng, measureFixture, TARGET_KINDS, T5_KINDS, NEGATIVE_KINDS,
} from '../src/core/photos/auto-foreground-fixtures.js';
import {
  extractAutoForeground, generateAutoForegroundMasks,
  AUTO_FOREGROUND_POLICY_V1, AUTO_FOREGROUND_POLICY_P29,
  AUTO_FOREGROUND_METHOD, AUTO_FOREGROUND_MASK_PATH,
  AUTO_FOREGROUND_METHOD_P29, AUTO_FOREGROUND_MASK_PATH_P29,
  AUTO_FOREGROUND_P29_DEFAULTS,
} from '../src/core/photos/auto-foreground.js';
import {
  boxCoverage, rescueThinRidges, maskIoU,
} from '../src/core/photos/auto-foreground-region.js';
import { loadExternalPhotoMask } from '../src/core/external-photo-mask.js';

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const workDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bk-p29-'));

/** 夹具的分割高度：T5 副本沿用 T5 原始口径 160，其余 1:1（= 精标真值分辨率）。 */
const heightFor = (fixture) => (fixture.kind.startsWith('t5-') ? 160 : fixture.h);

const cache = new Map();
/** 同一夹具 + 策略只跑一次（测试文件内共享，避免重复分割）。 */
async function run(kind, policy) {
  const key = `${kind}|${policy}`;
  if (cache.has(key)) return cache.get(key);
  const fx = await buildFixture(kind);
  const res = await extractAutoForeground(fx.png, { height: heightFor(fx), subject: fx.subject, policy });
  const measured = measureFixture(res.mask, res.w, res.h, fx);
  const out = { fx, res, m: measured };
  cache.set(key, out);
  return out;
}

// ───────────────────────── 一、四类失败的精标精度 ─────────────────────────

test('[P29-Q1] 白底浅色件：v1 只剩深色锚点（IoU 0.06 却报 conf=1.0），p29 必须救回主体与细翼', async () => {
  const before = await run('white-light', AUTO_FOREGROUND_POLICY_V1);
  const after = await run('white-light', AUTO_FOREGROUND_POLICY_P29);
  // 先钉住"改前确实是坏的"（否则下面的改进无从谈起）
  assert.ok(before.m.iou <= 0.2, `v1 对白底浅色件应接近失效，实际 IoU ${before.m.iou}`);
  assert.ok(before.m.probes.body <= 0.2, `v1 主体保留率应很低，实际 ${before.m.probes.body}`);
  assert.ok(before.res.confidence >= 0.9 && before.res.degraded === false,
    `v1 在这个失败场景上仍报高置信不降级（这正是要修的诚实性问题）：conf=${before.res.confidence} degraded=${before.res.degraded}`);

  assert.ok(after.m.iou >= 0.9, `p29 IoU 应 ≥ 0.90，实际 ${after.m.iou}`);
  assert.ok(after.m.probes.body >= 0.9, `p29 主体保留率应 ≥ 0.90，实际 ${after.m.probes.body}`);
  assert.ok(after.m.probes.leftWing >= 0.9 && after.m.probes.rightWing >= 0.9,
    `p29 两条 2px 浅色细翼都应保住：${after.m.probes.leftWing}/${after.m.probes.rightWing}`);
  assert.ok(after.m.probes.shadowOnly <= 0.05, `软底影不得被判成前景，实际泄漏 ${after.m.probes.shadowOnly}`);
  assert.ok(after.res.stats.thinRescue.added > 0, '细翼救援必须真的贡献像素（stats.thinRescue.added > 0）');
  // 机制层面：屏障阈值必须按证据强度压低，而不是沿用全局 Otsu
  assert.ok(after.res.stats.priorCut < before.res.stats.barrierCut,
    `p29 的屏障阈值（${after.res.stats.priorCut}）应低于 v1 的全局 Otsu（${before.res.stats.barrierCut}）`);
});

test('[P29-Q2] 阴影：投影里的深色件与中灰主体都必须保住，投影本身不得变前景', async () => {
  const before = await run('shadow-dark', AUTO_FOREGROUND_POLICY_V1);
  const after = await run('shadow-dark', AUTO_FOREGROUND_POLICY_P29);
  assert.ok(before.m.iou <= 0.6, `v1 应丢失主体下段，实际 IoU ${before.m.iou}`);
  assert.ok(before.m.probes.body <= 0.35, `v1 中灰主体保留率应很低，实际 ${before.m.probes.body}`);

  assert.ok(after.m.iou >= 0.8, `p29 IoU 应 ≥ 0.80，实际 ${after.m.iou}`);
  assert.ok(after.m.probes.body >= 0.8, `p29 中灰主体保留率应 ≥ 0.80，实际 ${after.m.probes.body}`);
  assert.ok(after.m.probes.darkPart >= 0.95, `投影里的深色件必须保住，实际 ${after.m.probes.darkPart}`);
  assert.ok(after.m.probes.lightRail >= 0.9, `浅色横梁必须保住，实际 ${after.m.probes.lightRail}`);
  assert.ok(after.m.probes.shadowOnly <= 0.05, `纯投影区不得被判成前景，实际 ${after.m.probes.shadowOnly}`);
});

test('[P29-Q3] 细翼：2px 与 1px 浅色细翼必须保住，2px 竖向透景缝不得被糊上', async () => {
  const before = await run('thin-wing', AUTO_FOREGROUND_POLICY_V1);
  const after = await run('thin-wing', AUTO_FOREGROUND_POLICY_P29);
  assert.ok(before.m.probes.wing2 <= 0.1 && before.m.probes.wing1 <= 0.1,
    `v1 的两条浅色细翼应基本丢失：${before.m.probes.wing2}/${before.m.probes.wing1}`);

  assert.ok(after.m.iou >= 0.99, `p29 IoU 应 ≥ 0.99，实际 ${after.m.iou}`);
  assert.ok(after.m.probes.wing2 >= 0.9 && after.m.probes.wing1 >= 0.9,
    `p29 细翼保留率应 ≥ 0.9：${after.m.probes.wing2}/${after.m.probes.wing1}`);
  assert.ok(after.m.probes.slit <= 0.05, `2px 透景缝不得被判成前景，实际泄漏 ${after.m.probes.slit}`);
});

test('[P29-Q4] 透景孔洞：镂空框（粗框中心落在孔里）必须救回框体且不填孔', async () => {
  const before = await run('see-through', AUTO_FOREGROUND_POLICY_V1);
  const after = await run('see-through', AUTO_FOREGROUND_POLICY_P29);
  assert.ok(before.m.iou <= 0.6, `v1 应几乎失效，实际 IoU ${before.m.iou}`);
  assert.ok(before.m.probes.frame <= 0.3, `v1 框体保留率应很低，实际 ${before.m.probes.frame}`);
  assert.ok(before.res.reasons.some((r) => r.code === 'foreground-model-degenerate'),
    'v1 应如实报 foreground-model-degenerate');

  assert.ok(after.m.iou >= 0.85, `p29 IoU 应 ≥ 0.85，实际 ${after.m.iou}`);
  // `frame` 探针是**框的包围矩形**（含三个孔），所以它不是“框体保留率”，而是“矩形内前景覆盖率”：
  // 真值在该矩形里只覆盖 ~0.396；注意这是**真值覆盖率，不是上限**（预测可以把孔像素也算进前景而超过它）。
  // 这里用真值算出该覆盖率做参照，避免把 0.401 误读成 100% 框体保留。
  const fixture = after.fx;
  const [fx0, fy0, fx1, fy1] = fixture.probes.frame;
  let truthOn = 0;
  let truthTot = 0;
  for (let y = fy0; y < fy1; y++) {
    for (let x = fx0; x < fx1; x++) { truthTot++; truthOn += fixture.truth[y * fixture.w + x] ? 1 : 0; }
  }
  const frameTruthCoverage = truthOn / truthTot;
  assert.ok(Math.abs(frameTruthCoverage - 0.396) < 0.01,
    `夹具自检：frame 探针的真值覆盖率应约 0.396，实际 ${frameTruthCoverage.toFixed(4)}`);
  assert.ok(after.m.probes.frame >= 0.9 * frameTruthCoverage,
    `p29 应把框体基本检出（阈值 = 0.9 × 真值覆盖率 ${frameTruthCoverage.toFixed(3)}），实际 ${after.m.probes.frame}`);
  // 真值覆盖率不是数学上限：孔像素被误判时覆盖率会略高于它，这里只做“别离谱”的护栏
  assert.ok(after.m.probes.frame <= frameTruthCoverage + 0.05,
    `覆盖率不应远超真值覆盖率（多出的只会是孔洞误判），实际 ${after.m.probes.frame} vs 真值 ${frameTruthCoverage.toFixed(3)}`);
  for (const hole of ['hole1', 'hole2', 'hole3']) {
    assert.ok(after.m.probes[hole] <= 0.1, `透景孔 ${hole} 不得被填死，实际泄漏 ${after.m.probes[hole]}`);
  }
  assert.ok(after.res.stats.evidence && after.res.stats.evidence.widen.applied === true,
    '框中心没有可分离颜色证据时必须触发扩样（stats.evidence.widen.applied）');
});

test('[P29-Q5] 四类目标均值：p29 相对 v1 必须有整体提升，且不允许任何一类倒退', async () => {
  const rows = [];
  for (const kind of TARGET_KINDS) {
    const before = await run(kind, AUTO_FOREGROUND_POLICY_V1);
    const after = await run(kind, AUTO_FOREGROUND_POLICY_P29);
    rows.push({ kind, v1: before.m.iou, p29: after.m.iou });
  }
  const mean = (arr) => arr.reduce((a, v) => a + v, 0) / arr.length;
  const v1Mean = mean(rows.map((r) => r.v1));
  const p29Mean = mean(rows.map((r) => r.p29));
  assert.ok(p29Mean >= 0.9, `四类均值应 ≥ 0.90，实际 ${p29Mean.toFixed(3)}`);
  assert.ok(p29Mean - v1Mean >= 0.3, `均值提升应 ≥ 0.30，实际 ${(p29Mean - v1Mean).toFixed(3)}`);
  for (const r of rows) {
    assert.ok(r.p29 >= r.v1 - 1e-9, `${r.kind} 不允许倒退：v1 ${r.v1} → p29 ${r.p29}`);
  }
});

// ───────────────────────── 二、反例：门禁不许被放宽 ─────────────────────────

test('[P29-N1] 反例：缺 subject / 整幅 subject 必须保持对应降级码，p29 不得凭空"修好"', async () => {
  for (const [kind, code] of [['neg-no-subject', 'subject-missing'], ['neg-full-frame', 'subject-full-frame']]) {
    const r = await run(kind, AUTO_FOREGROUND_POLICY_P29);
    assert.equal(r.res.degraded, true, `${kind} 必须降级`);
    assert.ok(r.res.reasons.some((x) => x.code === code), `${kind} 必须报 ${code}，实际 ${r.res.reasons.map((x) => x.code)}`);
    assert.ok(r.res.confidence <= 0.5, `${kind} 置信度必须被压低，实际 ${r.res.confidence}`);
  }
});

test('[P29-N2] 反例：粗框只框住背景 → 新增 subject-box-empty 闸门必须触发并降级', async () => {
  const r = await run('neg-all-background', AUTO_FOREGROUND_POLICY_P29);
  assert.equal(r.res.degraded, true);
  const codes = r.res.reasons.map((x) => x.code);
  assert.ok(codes.includes('subject-box-empty'), `必须报 subject-box-empty，实际 ${codes.join(',')}`);
  assert.ok(codes.includes('foreground-collapsed'), `原有 foreground-collapsed 不得丢失，实际 ${codes.join(',')}`);
  assert.ok(r.res.stats.boxCoverage != null && r.res.stats.boxCoverage < AUTO_FOREGROUND_P29_DEFAULTS.boxCoverageMin,
    `框内覆盖率必须被如实记录：${r.res.stats.boxCoverage}`);
  assert.ok(r.res.confidence <= 0.3, `置信度必须被压到 ≤0.3，实际 ${r.res.confidence}`);
});

test('[P29-N3] 反例：模型出画 → 必须报 foreground-touches-border 且 crop.suspect', async () => {
  const r = await run('neg-border-crop', AUTO_FOREGROUND_POLICY_P29);
  assert.equal(r.res.degraded, true);
  assert.ok(r.res.reasons.some((x) => x.code === 'foreground-touches-border'),
    `必须报 foreground-touches-border，实际 ${r.res.reasons.map((x) => x.code)}`);
  assert.equal(r.res.crop.suspect, true);
  assert.ok(r.res.crop.sides.includes('right'), `裁切侧应为右侧，实际 ${r.res.crop.sides.join('/')}`);
});

test('[P29-N4] 反例：环带杂物不得触发假警报（没坏就不许报坏）', async () => {
  const r = await run('neg-cluttered-ring', AUTO_FOREGROUND_POLICY_P29);
  assert.equal(r.res.degraded, false, `这张图应判为可用，实际 reasons=${r.res.reasons.map((x) => x.code)}`);
  assert.ok(r.m.iou >= 0.95, `主体必须完整，实际 IoU ${r.m.iou}`);
});

// ───────────────────────── 三、T5 已有场景：不许倒退 ─────────────────────────

test('[P29-T1] T5 多色背景场景（同几何副本）：p29 不得比 v1 差', async () => {
  const before = await run('t5-multi-bg', AUTO_FOREGROUND_POLICY_V1);
  const after = await run('t5-multi-bg', AUTO_FOREGROUND_POLICY_P29);
  // 强颜色证据 → 沿用原有颜色模型，只多一层细脊救援；不应改变结论
  assert.ok(after.m.iou >= before.m.iou - 0.02, `IoU 不得倒退超过 0.02：${before.m.iou} → ${after.m.iou}`);
  assert.ok(after.m.probes.hole <= before.m.probes.hole + 0.03,
    `内部孔洞泄漏不得变差：${before.m.probes.hole} → ${after.m.probes.hole}`);
  assert.equal(after.res.stats.evidence.strongEvidence, true, '该场景应被判为"颜色证据充分"');
});

test('[P29-T2] T5 浅色对浅色场景（同几何副本）：v1 会丢细翼，p29 必须保住', async () => {
  const before = await run('t5-light-on-light', AUTO_FOREGROUND_POLICY_V1);
  const after = await run('t5-light-on-light', AUTO_FOREGROUND_POLICY_P29);
  assert.ok(before.m.probes.leftWing <= 0.1, `v1 应丢左翼，实际 ${before.m.probes.leftWing}`);
  assert.ok(after.m.iou >= before.m.iou + 0.08, `p29 IoU 应比 v1 高 ≥0.08：${before.m.iou} → ${after.m.iou}`);
  assert.ok(after.m.probes.leftWing >= 0.8 && after.m.probes.rightWing >= 0.8,
    `p29 细翼保留率应 ≥0.8：${after.m.probes.leftWing}/${after.m.probes.rightWing}`);
  assert.ok(after.m.probes.hole <= before.m.probes.hole,
    `孔洞泄漏不得变差：${before.m.probes.hole} → ${after.m.probes.hole}`);
});

// ───────────────────────── 四、契约：默认策略不变 + 掩膜契约不变 ─────────────────────────

test('[P29-C1] 默认策略 = v1：显式 policy:v1 与不传 policy 的掩膜必须逐字节一致', async () => {
  const fx = await buildFixture('thin-wing');
  const implicit = await extractAutoForeground(fx.png, { height: 160, subject: fx.subject });
  const explicit = await extractAutoForeground(fx.png, { height: 160, subject: fx.subject, policy: AUTO_FOREGROUND_POLICY_V1 });
  assert.equal(implicit.policy, AUTO_FOREGROUND_POLICY_V1, '不传 policy 时必须是 v1');
  assert.equal(sha256(Buffer.from(implicit.mask)), sha256(Buffer.from(explicit.mask)), '默认策略不得被 p29 污染');
  assert.equal(implicit.maskPath, AUTO_FOREGROUND_MASK_PATH);
  assert.equal(implicit.report.method, AUTO_FOREGROUND_METHOD);
  assert.equal(implicit.stats.priorCut, null, 'v1 不产出 p29 诊断字段');
  assert.equal(implicit.stats.thinRescue, null);
  // 未知策略名不得静默切到 p29
  const bogus = await extractAutoForeground(fx.png, { height: 160, subject: fx.subject, policy: 'p99' });
  assert.equal(bogus.policy, AUTO_FOREGROUND_POLICY_V1, '未知策略必须落到默认 v1');
});

test('[P29-C2] p29 的 maskPath / method / report 必须带策略后缀，便于 provenance 追溯', async () => {
  const r = await run('see-through', AUTO_FOREGROUND_POLICY_P29);
  assert.equal(r.res.policy, AUTO_FOREGROUND_POLICY_P29);
  assert.equal(r.res.maskPath, AUTO_FOREGROUND_MASK_PATH_P29);
  assert.equal(r.res.report.method, AUTO_FOREGROUND_METHOD_P29);
  assert.equal(r.res.report.policy, AUTO_FOREGROUND_POLICY_P29);
  assert.ok(typeof r.res.report.policyVersion === 'string' && r.res.report.policyVersion.length > 0);
  assert.ok(r.res.report.policyParams && r.res.report.policyParams.strongSep === AUTO_FOREGROUND_P29_DEFAULTS.strongSep,
    '报告必须回指本策略的参数，便于复核');
});

test('[P29-C3] 批量生成：p29 产物仍 reviewed:false、双 SHA 绑定、落盘回读像素一致、不改传入清单', async () => {
  const dir = workDir();
  const outDir = path.join(dir, 'masks');
  const fx = await buildFixture('white-light');
  fs.writeFileSync(path.join(dir, 'p1.png'), fx.png);
  const set = {
    format: 'brickbuild-photos', version: '0.2',
    photos: [{ id: 'p1', file: 'p1.png', kind: 'exterior', azimuth: 0, elevation: 5, subject: fx.subject }],
  };
  const res = await generateAutoForegroundMasks(set, {
    dir, outDir, height: 160, writeOverlay: false, policy: AUTO_FOREGROUND_POLICY_P29,
  });
  assert.equal(res.failed.length, 0, `不应失败：${JSON.stringify(res.failed)}`);
  const rec = res.generated[0];
  const patch = res.updatedPhotosSet.photos[0].foregroundMask;
  assert.equal(patch.reviewed, false, '严禁自动 reviewed:true（与 v1 同一条红线）');
  assert.equal(patch.method, AUTO_FOREGROUND_METHOD_P29, 'p29 掩膜的 method 必须带 +p29 后缀');
  assert.equal(patch.source, 'auto-foreground');
  assert.equal(patch.sha256, sha256(fs.readFileSync(path.join(outDir, patch.file))));
  assert.equal(patch.photoSha256, sha256(fx.png));
  assert.equal(rec.selfCheck.ok, true);
  assert.equal(rec.selfCheck.pixelDiff, 0);
  const back = await loadExternalPhotoMask(fx.png, patch, outDir, { height: 160 });
  assert.equal(back.maskPath, 'external-mask-png');
  assert.equal(back.degraded, true, 'reviewed:false 的掩膜读取侧必须降权');
  assert.equal(set.photos[0].foregroundMask, undefined, '不得就地修改传入清单');
});

test('[P29-C4] 确定性：p29 同一张图两次运行必须产出逐字节相同的掩膜', async () => {
  const fx = await buildFixture('shadow-dark');
  const a = await extractAutoForeground(fx.png, { height: fx.h, subject: fx.subject, policy: AUTO_FOREGROUND_POLICY_P29 });
  const b = await extractAutoForeground(fx.png, { height: fx.h, subject: fx.subject, policy: AUTO_FOREGROUND_POLICY_P29 });
  assert.equal(sha256(Buffer.from(a.mask)), sha256(Buffer.from(b.mask)));
  assert.equal(a.stats.thinRescue.added, b.stats.thinRescue.added);
});

// ───────────────────────── 五、机制单元：细脊救援与框覆盖率 ─────────────────────────

test('[P29-U1] rescueThinRidges：只保留"薄脊"，成片背景块整组回退、且不越过总量上限', () => {
  const w = 40, h = 30, n = w * h;
  const baseLab = () => {
    const lab = new Float64Array(n * 3);
    for (let i = 0; i < n; i++) { lab[i * 3] = 90; lab[i * 3 + 1] = 0; lab[i * 3 + 2] = 0; }  // 背景 L=90
    return lab;
  };
  const barrier = new Float32Array(n).fill(10);      // 全部"被边界包围"
  const rect = { x0: 0, y0: 0, x1: w - 1, y1: h - 1 };
  // 已有前景：左下 20×20（400 px），保证救援的"相对上限"有一合理基数
  const seedFg = () => {
    const m = new Uint8Array(n);
    for (let y = 10; y < 30; y++) for (let x = 0; x < 20; x++) m[y * w + x] = 1;
    return m;
  };

  // 1) 薄脊：一行 L=80（与背景差 10 ΔE），横跨 30 px → 厚度≈0.95，应整条救回
  const lab1 = baseLab();
  for (let x = 3; x < 33; x++) lab1[(5 * w + x) * 3] = 80;   // y=5：在已有前景块之外
  const mask1 = seedFg();
  const r1 = rescueThinRidges(mask1, { lab: lab1, w, h, barrier, cut: 5, rect, margin: 3, windowR: 3 });
  assert.equal(r1.added, 30, `薄脊 30 px 应全部救回，实际 ${r1.added}`);
  assert.ok(mask1[5 * w + 3] === 1 && mask1[5 * w + 32] === 1);

  // 2a) 成片块：10×10 的 L=80 方块。块内部窗口自身就是中位色 → 与背景差 ≈0，
  //     所以它天然不是候选；只可能有极薄的边缘带，必须仍判成 0 增量（不许灌成大块）。
  const lab2 = baseLab();
  for (let y = 0; y < 10; y++) for (let x = 20; x < 30; x++) lab2[(y * w + x) * 3] = 80;
  const mask2 = seedFg();
  const r2 = rescueThinRidges(mask2, { lab: lab2, w, h, barrier, cut: 5, rect, margin: 3, windowR: 3, maxShare: 0.3 });
  assert.equal(r2.added, 0, `成片块不得被当成细脊，实际加入 ${r2.added}`);
  assert.equal(mask2[5 * w + 25], 0, '成片块内部像素不得被翻转');
  const flipped2 = r2.candidates - r2.reverted;
  assert.ok(flipped2 <= 2, `成片块最多只允许极薄的边缘带通过，实际 ${flipped2}`);

  // 2b) 厚度闸门本身：把上限调到 0.1，薄脊也必须被整组回退（证明闸门真的在起作用）
  const mask2b = seedFg();
  const r2b = rescueThinRidges(mask2b, { lab: lab1, w, h, barrier, cut: 5, rect, margin: 3, windowR: 3, maxThickness: 0.1 });
  assert.equal(r2b.added, 0, '厚度超限时必须整组回退');
  assert.equal(r2b.reverted, 30, `回退像素数应等于薄脊长度，实际 ${r2b.reverted}`);
  assert.equal(mask2b[5 * w + 20], 0, '被回退的像素不得留下');

  // 3) 总量上限：超过 maxShare 时整组不执行并报 capped（不偷偷截断）
  const mask3 = new Uint8Array(n);
  for (let i = 0; i < 4; i++) mask3[i] = 1;          // 已有前景极小 → 上限 = max(24, 4×share)
  const r3 = rescueThinRidges(mask3, { lab: lab1, w, h, barrier, cut: 5, rect, margin: 3, windowR: 3, maxShare: 0.01 });
  assert.equal(r3.capped, true, '超限必须报 capped');
  assert.equal(r3.added, 0, 'capped 时不得部分执行');
  assert.ok(r3.candidates > 24, `候选数应超过上限，实际 ${r3.candidates}`);
});

test('[P29-U2] boxCoverage：整幅 subject 返回 null（不做 0/0 伪装），且只统计框内', () => {
  const w = 10, h = 10;
  const mask = new Uint8Array(w * h);
  for (let x = 0; x < 5; x++) mask[x] = 1;           // 第一行左半 = 前景（5 px）
  assert.equal(boxCoverage(mask, w, h, { x0: 0, y0: 0, x1: 9, y1: 9 }, { fullFrame: true }), null);
  assert.equal(boxCoverage(mask, w, h, { x0: 0, y0: 0, x1: 9, y1: 0 }), 0.5, '第一行 5/10');
  assert.equal(boxCoverage(mask, w, h, { x0: 5, y0: 1, x1: 9, y1: 9 }), 0, '框外前景不计');
  assert.equal(boxCoverage(mask, w, h, { x0: 0, y0: 0, x1: 9, y1: 9 }), 0.05, '整幅时按普通矩形统计');
});

test('[P29-U3] maskIoU 对尺寸不一致返回 null（避免把不同分辨率的掩膜硬算成 0）', () => {
  assert.equal(maskIoU(new Uint8Array(4), new Uint8Array(9)), null);
  assert.equal(maskIoU(new Uint8Array(4), new Uint8Array(4)), null, '空集返回 null');
});

// ───────────────────────── 六、CLI：显式策略接入（默认参数不变） ─────────────────────────

test('[P29-CLI1] tools/auto-foreground.mjs --policy p29：产物 method 带后缀、reviewed 仍为 false、源文件不动', async () => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const CLI = path.join(ROOT, 'tools', 'auto-foreground.mjs');
  const dir = workDir();
  const photoDir = path.join(dir, 'photos');
  fs.mkdirSync(photoDir);
  const fx = await buildFixture('white-light');
  fs.writeFileSync(path.join(photoDir, 'a.png'), fx.png);
  const manifest = path.join(dir, 'photos.json');
  fs.writeFileSync(manifest, `${JSON.stringify({
    format: 'brickbuild-photos', version: '0.2',
    photos: [{ id: 'a', file: 'a.png', kind: 'exterior', azimuth: 0, elevation: 5, subject: fx.subject }],
  }, null, 2)}\n`);
  const manifestSha = sha256(fs.readFileSync(manifest));
  const photoSha = sha256(fs.readFileSync(path.join(photoDir, 'a.png')));
  const outDir = path.join(dir, 'masks');
  const outManifest = path.join(dir, 'p29.photos.json');
  const report = path.join(dir, 'report.json');

  const runCli = (extra) => spawnSync(process.execPath, [CLI, manifest, '--dir', photoDir, '--out-dir', outDir,
    '--out-manifest', outManifest, '--report', report, '--height', '160', '--no-overlay', ...extra],
  { cwd: ROOT, encoding: 'utf8', timeout: 120000 });

  const r = runCli(['--policy', 'p29', '--quiet']);
  assert.equal(r.status, 0, `p29 运行应成功：stdout=${r.stdout}\nstderr=${r.stderr}`);
  const out = JSON.parse(fs.readFileSync(outManifest, 'utf8'));
  assert.equal(out.photos[0].foregroundMask.reviewed, false, '严禁自动 reviewed:true');
  assert.equal(out.photos[0].foregroundMask.method, AUTO_FOREGROUND_METHOD_P29, 'method 必须带 +p29 后缀');
  const rep = JSON.parse(fs.readFileSync(report, 'utf8'));
  assert.equal(rep.policy, 'p29');
  assert.equal(rep.method, AUTO_FOREGROUND_METHOD_P29);
  assert.equal(rep.params.policy, 'p29');
  assert.equal(rep.counts.reviewedTrue, 0, '报告必须声明自动签字次数为 0');
  assert.equal(sha256(fs.readFileSync(manifest)), manifestSha, '源清单不得被改写');
  assert.equal(sha256(fs.readFileSync(path.join(photoDir, 'a.png'))), photoSha, '源照片不得被改写');

  // 非法策略必须退出 2（用法错误），不得静默按默认跑
  const bad = runCli(['--policy', 'p99']);
  assert.equal(bad.status, 2, `非法 --policy 必须退出 2：status=${bad.status} stdout=${bad.stdout}`);
  assert.match(bad.stderr, /--policy/);
});

// ───────────────────────── 七、只读对照工具 tools/phase29-compare.mjs ─────────────────────────

/**
 * 造一个临时工作目录：photos/ + refs/ + photos.json。
 * 参考掩膜用夹具的**精标真值**（`fixtureTruthPng`）写成 PNG，`reviewed:true / method:coarse-polygon`，
 * 这样可以同时验证“参考掩膜的 reviewed 与分割自身的 degraded 是两件事”。
 */
async function makeCompareFixture() {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-p29-cmp-'));
  const photoDir = path.join(dir, 'photos');
  const refDir = path.join(dir, 'refs');
  fs.mkdirSync(photoDir);
  fs.mkdirSync(refDir);

  const specs = [
    { id: 'p1', kind: 'white-light', ref: true },
    { id: 'p2', kind: 'neg-cluttered-ring', ref: true },
    { id: 'p3', kind: 'neg-border-crop', ref: false },
  ];
  const photos = [];
  for (const spec of specs) {
    const fx = await buildFixture(spec.kind);
    fs.writeFileSync(path.join(photoDir, `${spec.id}.png`), fx.png);
    photos.push({ id: spec.id, file: `${spec.id}.png`, kind: 'exterior', azimuth: 0, elevation: 5, subject: fx.subject });
    if (spec.ref) {
      const refName = `${spec.id}.ref.png`;
      fs.writeFileSync(path.join(refDir, refName), await fixtureTruthPng(fx));
      photos[photos.length - 1].foregroundMask = {
        file: refName, reviewed: true, method: 'coarse-polygon',
        sha256: sha256(fs.readFileSync(path.join(refDir, refName))),
        photoSha256: sha256(fx.png),
      };
    }
  }
  // p4：声明了参考掩膜但文件不在 → 必须只报 ref-missing 警告，不能算失败
  const fx4 = await buildFixture('white-light');
  fs.writeFileSync(path.join(photoDir, 'p4.png'), fx4.png);
  photos.push({
    id: 'p4', file: 'p4.png', kind: 'exterior', azimuth: 0, elevation: 5, subject: fx4.subject,
    foregroundMask: { file: 'missing-ref.png', reviewed: true, method: 'coarse-polygon' },
  });

  const manifest = path.join(dir, 'photos.json');
  fs.writeFileSync(manifest, `${JSON.stringify({ format: 'brickbuild-photos', version: '0.2', photos }, null, 2)}\n`);
  const runTool = (extra) => spawnSync(process.execPath,
    [path.join(ROOT, 'tools', 'phase29-compare.mjs'), manifest, '--dir', photoDir, '--ref-dir', refDir, ...extra],
    { cwd: ROOT, encoding: 'utf8', timeout: 180000 });
  return { dir, photoDir, refDir, manifest, runTool };
}

test('[P29-TOOL1] phase29-compare：只读、逐图 v1/p29 指标、参考掩膜 reviewed 与降级原因相互独立', async () => {
  const fx = await makeCompareFixture();
  const before = fs.readdirSync(fx.photoDir).sort();
  const photoSha = sha256(fs.readFileSync(path.join(fx.photoDir, 'p1.png')));
  const r = fx.runTool(['--height', '160', '--deterministic']);
  assert.equal(r.status, 0, `工具应成功：stderr=${r.stderr}`);
  const lines = r.stdout.trim().split('\n');
  assert.equal(lines.length, 1, '默认必须只打一行 JSON');
  const j = JSON.parse(lines[0]);
  assert.equal(j.schema, 'phase29-compare/1');
  assert.equal(j.photos.length, 4);
  assert.equal(j.counts.processed, 4);
  assert.equal(j.failed.length, 0);

  // 参考掩膜：p1/p2 有，p3 没有，p4 声明了但文件缺失 → 只警告
  assert.equal(j.summary.withReference, 2, `只应有 2 张算得出 iouVsReference，实际 ${j.summary.withReference}`);
  assert.ok(j.warnings.some((w) => w.code === 'ref-missing' && w.id === 'p4'), '缺失参考掩膜必须报 ref-missing');
  for (const id of ['p1', 'p2']) {
    const row = j.photos.find((p) => p.id === id);
    assert.equal(row.referenceMask && row.referenceMask.reviewed, true, `${id} 的参考掩膜应标记 reviewed:true`);
    assert.equal(row.referenceMask && row.referenceMask.method, 'coarse-polygon');
    assert.ok(row.referenceMask && typeof row.referenceMask.sha256 === 'string' && row.referenceMask.sha256.length === 64);
  }
  assert.equal(j.photos.find((p) => p.id === 'p3').referenceMask, null, '没声明参考掩膜 → referenceMask=null');
  // p4 声明了参考掩膜但文件缺失：不允许“假装修过”，必须是 null + ref-missing 警告
  const p4 = j.photos.find((p) => p.id === 'p4');
  assert.equal(p4.referenceMask, null);
  assert.equal(p4.p29.iouVsReference, null);
  // 有参考掩膜的两张：掩膜 sha 与 IoU 都必须给出，且 p29 在白底浅色件上明显更好
  const p1 = j.photos.find((p) => p.id === 'p1');
  assert.ok(p1.v1.iouVsReference != null && p1.p29.iouVsReference != null);
  assert.ok(p1.p29.iouVsReference > p1.v1.iouVsReference + 0.3,
    `p1（白底浅色件）p29 应大幅优于 v1：${p1.v1.iouVsReference} → ${p1.p29.iouVsReference}`);
  assert.ok(typeof p1.p29.maskSha256 === 'string' && p1.p29.maskSha256.length === 64, '必须给出掩膜 sha256 以便复核重复性');
  // `degraded` 是分割自身 reasons 决定的，与参考掩膜的 reviewed 无关：
  //   p1（white-light）p29 降级=true，p2（环带杂物）p29 降级=false，但两者参考掩膜都是 reviewed:true
  const p2 = j.photos.find((p) => p.id === 'p2');
  assert.equal(p1.p29.degraded, true, `p1 应因 color-separation-weak 降级，实际 reasons=${p1.p29.reasons}`);
  assert.equal(p2.p29.degraded, false, `p2 不应降级，实际 reasons=${p2.p29.reasons}`);
  assert.ok(Array.isArray(p1.p29.reasons) && p1.p29.reasons.includes('color-separation-weak'));
  assert.ok(j.summary.wins + j.summary.losses + j.summary.ties === j.summary.withReference,
    `wins+losses+ties 应等于 withReference：${JSON.stringify(j.summary)}`);
  // 只读：照片目录一个文件都不许多出来，照片字节不变
  assert.deepEqual(fs.readdirSync(fx.photoDir).sort(), before, '工具不得在照片目录写任何文件');
  assert.equal(sha256(fs.readFileSync(path.join(fx.photoDir, 'p1.png'))), photoSha, '照片字节不得变化');
  assert.ok(!r.stdout.includes('base64'), '输出不得内嵌图像数据');
  // 输出只含 basename：`sourceManifest`/`photoDir`/`refDir`/`photos[].file` 都不许带本机绝对路径
  assert.equal(j.sourceManifest, path.basename(fx.manifest), '清单字段必须是 basename');
  assert.equal(j.photoDir, path.basename(fx.photoDir), '照片目录字段必须是 basename');
  assert.equal(j.refDir, path.basename(fx.refDir), '参考掩膜目录字段必须是 basename');
  assert.ok(j.photos.every((p) => !path.isAbsolute(p.file) && !p.file.includes('/') && !p.file.includes('\\')),
    `photos[].file 必须是 basename，实际 ${JSON.stringify(j.photos.map((p) => p.file))}`);
  assert.ok(!/[A-Za-z]:[\\/]/.test(r.stdout), 'stdout 不得包含 Windows 绝对路径');
  assert.ok(!r.stdout.includes(fx.dir), 'stdout 不得包含临时目录的绝对路径');
});

test('[P29-TOOL2] phase29-compare：--deterministic 下同一输入两次运行逐字节相同', async () => {
  const fx = await makeCompareFixture();
  const a = fx.runTool(['--height', '160', '--deterministic']);
  const b = fx.runTool(['--height', '160', '--deterministic']);
  assert.equal(a.status, 0, `第一次应成功：${a.stderr}`);
  assert.equal(b.status, 0, `第二次应成功：${b.stderr}`);
  assert.equal(a.stdout, b.stdout, '两次 stdout 必须逐字节相同（含逐图 maskSha256）');
  const j = JSON.parse(a.stdout);
  assert.ok(!('generatedAt' in j), '--deterministic 不应输出时间戳');
  assert.ok(!('v1TotalMs' in j.summary) && !('p29TotalMs' in j.summary), '--deterministic 不应输出耗时');
  assert.ok(j.photos.every((p) => !('elapsedMs' in p.v1) && !('elapsedMs' in p.p29)), '逐图也不应输出耗时');
});

test('[P29-TOOL3] phase29-compare：参数门禁、--photo-ids 过滤与 --pretty 输出', async () => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const tool = path.join(ROOT, 'tools', 'phase29-compare.mjs');
  const fx = await makeCompareFixture();
  const missingDir = spawnSync(process.execPath, [tool, fx.manifest], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(missingDir.status, 2, '缺 --dir 必须退出 2');
  assert.match(missingDir.stderr, /--dir/);
  const missingManifest = spawnSync(process.execPath, [tool, 'nope.json', '--dir', fx.photoDir], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(missingManifest.status, 2, '清单不存在必须退出 2');
  assert.match(missingManifest.stderr, /源清单不存在/);

  const filtered = fx.runTool(['--height', '160', '--photo-ids', 'p2', '--pretty', '--deterministic']);
  assert.equal(filtered.status, 0, `过滤运行应成功：${filtered.stderr}`);
  const j = JSON.parse(filtered.stdout);
  assert.equal(j.counts.processed, 1);
  assert.equal(j.photos[0].id, 'p2');
  assert.ok(filtered.stdout.includes('\n  "schema"'), '--pretty 应输出缩进 JSON');
});

test('[P29-TOOL4] phase29-compare：--proposed-subject 只记录 subjectSource，不隐藏 null 回落', async () => {
  const fx = await makeCompareFixture();
  const r = fx.runTool(['--height', '160', '--proposed-subject', '--photo-ids', 'p1', '--deterministic']);
  assert.equal(r.status, 0, `应成功：${r.stderr}`);
  const j = JSON.parse(r.stdout);
  const row = j.photos[0];
  assert.equal(j.subjectMode, 'proposed');
  assert.ok(['proposed', 'proposed-null', 'manifest'].includes(row.subjectSource),
    `subjectSource 必须是三态之一，实际 ${row.subjectSource}`);
  if (row.subjectSource === 'proposed') {
    assert.ok(Array.isArray(row.subject) && row.subject.length === 4, '提议框必须是 4 元组');
  } else {
    assert.ok(Array.isArray(row.subject) && row.subject.length === 4, 'proposed-null 时必须落回清单 subject');
  }
});

test('[P29-TOOL5] phase29-compare：坏参考/坏照片混入时仍输出 JSON、结构化失败、汇总只取有限配对', async () => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const tool = path.join(ROOT, 'tools', 'phase29-compare.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-p29-mixed-'));
  const photoDir = path.join(dir, 'photos');
  const refDir = path.join(dir, 'refs');
  fs.mkdirSync(photoDir);
  fs.mkdirSync(refDir);

  /** 写一张夹具照片 + （可选）一份参考掩膜；refMode: 'ok' | 'corrupt' | 'missing' | 'none' */
  const addPhoto = async (id, kind, refMode) => {
    const fx = await buildFixture(kind);
    fs.writeFileSync(path.join(photoDir, `${id}.png`), fx.png);
    const entry = { id, file: `${id}.png`, kind: 'exterior', azimuth: 0, elevation: 5, subject: fx.subject };
    if (refMode === 'ok' || refMode === 'corrupt') {
      const name = `${id}.ref.png`;
      fs.writeFileSync(path.join(refDir, name), refMode === 'ok' ? await fixtureTruthPng(fx) : Buffer.from('this is not a png'));
      entry.foregroundMask = { file: name, reviewed: true, method: 'coarse-polygon' };
    } else if (refMode === 'missing') {
      entry.foregroundMask = { file: `${id}.nope.png`, reviewed: true, method: 'coarse-polygon' };
    }
    return entry;
  };

  const photos = [];
  photos.push(await addPhoto('ok1', 'white-light', 'ok'));
  photos.push(await addPhoto('ok2', 'neg-cluttered-ring', 'ok'));
  photos.push(await addPhoto('noref1', 'neg-no-subject', 'missing'));
  photos.push(await addPhoto('badref1', 'white-light', 'corrupt'));
  // 坏照片：字节不是图片 → 两策略都应在 extract 阶段结构化失败，但整批仍要出 JSON
  fs.writeFileSync(path.join(photoDir, 'badphoto.png'), Buffer.from('definitely not a png'));
  photos.push({ id: 'badphoto', file: 'badphoto.png', kind: 'exterior', azimuth: 0, elevation: 5, subject: [0.1, 0.1, 0.8, 0.8] });

  const manifest = path.join(dir, 'photos.json');
  fs.writeFileSync(manifest, `${JSON.stringify({ format: 'brickbuild-photos', version: '0.2', photos }, null, 2)}\n`);
  const runTool = (extra) => spawnSync(process.execPath,
    [tool, manifest, '--dir', photoDir, '--ref-dir', refDir, ...extra],
    { cwd: ROOT, encoding: 'utf8', timeout: 180000 });

  const r = runTool(['--height', '160']);
  // 关键：整批仍要打出可解析 JSON（坏参考不允许把整批吞掉）
  assert.equal(r.stdout.trim().split('\n').length, 1, '即使有坏参考/坏照片，也必须只打一行 JSON');
  const j = JSON.parse(r.stdout);
  assert.equal(r.status, 1, '有结构化失败时必须 exit 1');
  assert.equal(j.schema, 'phase29-compare/1');
  assert.equal(j.counts.processed, 5);

  const byId = (id) => j.photos.find((p) => p.id === id);
  // 坏参考：结构化失败 + 该图 IoU 置空，但分割指标仍然在
  assert.ok(j.failed.some((f) => f.id === 'badref1' && f.code === 'ref-corrupt'),
    `坏参考必须进 failed[]（code=ref-corrupt），实际 ${JSON.stringify(j.failed)}`);
  const bad = byId('badref1');
  assert.equal(bad.referenceMask, null, '坏参考不得被当可用参考');
  assert.equal(bad.v1.iouVsReference, null);
  assert.equal(bad.p29.iouVsReference, null);
  assert.ok(typeof bad.v1.maskSha256 === 'string' && Number.isFinite(bad.v1.fgRatio), '坏参考不影响分割本身');
  // 坏照片：两策略都在 extract 阶段失败（无 maskSha256），并且不污染汇总
  const badPhoto = byId('badphoto');
  assert.ok(j.failed.filter((f) => f.id === 'badphoto' && f.code === 'extract-failed').length === 2,
    `坏照片应有两个 extract-failed，实际 ${JSON.stringify(j.failed.filter((f) => f.id === 'badphoto'))}`);
  assert.ok(!('maskSha256' in badPhoto.v1) && !('maskSha256' in badPhoto.p29));
  // 缺失参考：只许一条 warning，不许每个策略各报一遍
  const missingWarns = j.warnings.filter((w) => w.id === 'noref1' && w.code === 'ref-missing');
  assert.equal(missingWarns.length, 1, `缺失参考只应有一条 warning，实际 ${missingWarns.length}`);
  // 汇总只取“两策略 IoU 都是有限数”的配对
  assert.equal(j.summary.withReference, 2, `只应有 2 对有限 IoU，实际 ${j.summary.withReference}`);
  assert.ok(Number.isFinite(j.summary.v1MeanIoU) && Number.isFinite(j.summary.p29MeanIoU));
  assert.equal(j.summary.wins + j.summary.losses + j.summary.ties, 2);
  // 耗时跳过失败项：合计必须等于逐图有限耗时之和（不能是 NaN）
  assert.ok(Number.isFinite(j.summary.v1TotalMs) && Number.isFinite(j.summary.p29TotalMs),
    `耗时应是有限数，实际 ${j.summary.v1TotalMs}/${j.summary.p29TotalMs}`);
  const sumFinite = (key) => j.photos.reduce((a, p) => a + (Number.isFinite(p[key].elapsedMs) ? p[key].elapsedMs : 0), 0);
  assert.equal(j.summary.v1TotalMs, sumFinite('v1'));
  assert.equal(j.summary.p29TotalMs, sumFinite('p29'));
  // 坏参考/坏照片的图不得出现在 summary 的配对里
  assert.ok(!/[A-Za-z]:[\\/]/.test(r.stdout), 'stdout 不得包含绝对路径');
});
