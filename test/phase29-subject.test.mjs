// Phase 29 第二轮：**自动主体定位 / 候选框可靠性评分** 的回归。
//
// 覆盖三块：
//   1) 纯函数：框的并集/外扩、候选组装、可靠性选择规则（更少越界 + 更多覆盖才换框）；
//   2) 端到端：框切掉模型 / 没有提议框 / 模型真的出画 —— 该修的修、该保留的降级一个不许丢；
//   3) 接线段：CLI `--auto-subject` 与只读对照工具 `--auto-subject` 的契约与一致性。
//
// 全部用 `auto-foreground-fixtures.js` 的合成精标夹具（不依赖任何私有实拍照片）。
// 复现：node --test test/phase29-subject.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

import {
  buildFixture, measureFixture, fixtureTruthPng,
} from '../src/core/photos/auto-foreground-fixtures.js';
import {
  extractAutoForeground, extractAutoForegroundAutoSubject, generateAutoForegroundMasks,
  AUTO_FOREGROUND_POLICY_P29, AUTO_FOREGROUND_SUBJECT_AUTO,
} from '../src/core/photos/auto-foreground.js';
import {
  unionSubjectBoxes, padSubjectBox, anchoredSidesOfBox, anchorSubjectBox,
  buildSubjectCandidates, selectSubjectCandidate,
  permissiveUnionBox, SUBJECT_CANDIDATE_DEFAULTS,
} from '../src/core/photos/subject-candidates.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'tools', 'auto-foreground.mjs');
const COMPARE = path.join(ROOT, 'tools', 'phase29-compare.mjs');
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const workDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bk-p29-subj-'));

const metrics = (m) => ({
  ringLeak: m.ringLeak ?? 0,
  boxCoverage: m.boxCoverage ?? null,
  fgRatio: m.fgRatio ?? 0.2,
  degraded: false,
  reasons: m.reasons ?? [],
});

// ───────────────────────── 一、纯函数：框运算与候选组装 ─────────────────────────

test('[P29S-U1] unionSubjectBoxes / padSubjectBox：并集只变大、外扩裁剪到 [0,1]、非法输入不伪造框', () => {
  assert.deepEqual(unionSubjectBoxes([0.2, 0.2, 0.3, 0.3], [0.4, 0.1, 0.3, 0.2]), [0.2, 0.1, 0.5, 0.4]);
  assert.deepEqual(padSubjectBox([0.05, 0.05, 0.2, 0.2], 0.03), [0.02, 0.02, 0.26, 0.26]);
  // 贴边时不能扩出画面
  const clamped = padSubjectBox([0, 0, 1, 1], 0.1);
  assert.deepEqual(clamped, [0, 0, 1, 1]);
  assert.ok(clamped[0] >= 0 && clamped[1] >= 0 && clamped[0] + clamped[2] <= 1 + 1e-9);
  // 非法框：不返回“猜出来的框”
  assert.equal(unionSubjectBoxes(null, null), null);
  assert.equal(padSubjectBox([0.1, 0.2, 0, 0.3], 0.03), null);
  assert.deepEqual(unionSubjectBoxes([0.1, 0.1, 0.2, 0.2], null), [0.1, 0.1, 0.2, 0.2]);
  // 并集结果必须覆盖两个输入（不允许为避开边缘而缩小）
  const a = [0.4, 0.4, 0.2, 0.2]; const b = [0.1, 0.1, 0.15, 0.15];
  const u = unionSubjectBoxes(a, b, 0);
  for (const box of [a, b]) {
    assert.ok(u[0] <= box[0] + 1e-9 && u[1] <= box[1] + 1e-9);
    assert.ok(u[0] + u[2] >= box[0] + box[2] - 1e-9 && u[1] + u[3] >= box[1] + box[3] - 1e-9);
  }
});

test('[P29S-U2] buildSubjectCandidates：base 恒在；没有提议框时 base=null 且 permissive 作为位置先验', () => {
  const withProp = buildSubjectCandidates({ proposedSubject: [0.2, 0.2, 0.4, 0.4], permissiveBox: [0.15, 0.1, 0.7, 0.8], unionPad: 0.03 });
  assert.equal(withProp.length, 2);
  assert.deepEqual(withProp[0], { source: 'base', box: [0.2, 0.2, 0.4, 0.4], note: withProp[0].note });
  assert.equal(withProp[1].source, 'permissive');
  assert.ok(withProp[1].box[2] >= withProp[0].box[2], 'permissive 候选不得比 base 更小（不许用缩框避边）');

  const noProp = buildSubjectCandidates({ proposedSubject: null, permissiveBox: [0.1, 0.1, 0.8, 0.8], unionPad: 0.02 });
  assert.equal(noProp.length, 2);
  assert.equal(noProp[0].box, null, '没有提议框时 base 必须是整幅（null），并如实降级');
  assert.equal(noProp[1].box[0], 0.08);

  const noPerm = buildSubjectCandidates({ proposedSubject: [0.2, 0.2, 0.4, 0.4], permissiveBox: null });
  assert.equal(noPerm.length, 1, 'permissive 不可用时只保留 base');
});

// ───────────────────────── 二、可靠性选择规则 ─────────────────────────

test('[P29S-U3] selectSubjectCandidate：只在“不更多越界 + 覆盖更多”时换框，否则保留基线', () => {
  const base = { source: 'base', box: [0, 0, 1, 1], metrics: metrics({ ringLeak: 0.10, fgRatio: 0.20 }) };
  // 更好：ringLeak 更低、覆盖更高 → 采用
  const better = { source: 'permissive', box: [0.1, 0.1, 0.8, 0.8], metrics: metrics({ ringLeak: 0.05, boxCoverage: 0.6 }) };
  assert.equal(selectSubjectCandidate([base, better]).chosen.source, 'permissive');
  // 越界更多 → 拒绝
  const leaky = { source: 'permissive', box: [0.1, 0.1, 0.8, 0.8], metrics: metrics({ ringLeak: 0.30, boxCoverage: 0.9 }) };
  const rLeak = selectSubjectCandidate([base, leaky]);
  assert.equal(rLeak.chosen.source, 'base');
  assert.ok(/ringLeak/.test(rLeak.reason), `拒因必须写清：${rLeak.reason}`);
  // 覆盖没变多 → 拒绝（不许为了“换框”而换框）
  const sameCoverage = { source: 'permissive', box: [0, 0, 1, 1], metrics: metrics({ ringLeak: 0.10, boxCoverage: 0.2 }) };
  assert.equal(selectSubjectCandidate([base, sameCoverage]).chosen.source, 'base');
  // 候选自带严重降级 → 拒绝
  const collapsed = { source: 'permissive', box: [0.1, 0.1, 0.8, 0.8], metrics: metrics({ ringLeak: 0, boxCoverage: 0.9, reasons: ['foreground-collapsed'] }) };
  assert.equal(selectSubjectCandidate([base, collapsed]).chosen.source, 'base');
  // 淹没（前景 > 90%）→ 拒绝
  const flood = { source: 'permissive', box: [0.1, 0.1, 0.8, 0.8], metrics: metrics({ ringLeak: 0, boxCoverage: 0.9, fgRatio: 0.95 }) };
  assert.equal(selectSubjectCandidate([base, flood]).chosen.source, 'base');
  assert.equal(SUBJECT_CANDIDATE_DEFAULTS.ringLeakTol, 0.01);
});

// ───────────────────────── 三、端到端：proposeSubject 与 permissive 框 ─────────────────────────

test('[P29S-U4] borderEdgeTol 与 ringLeakTol **互相独立**：防裁切不能靠放松默认保护来获得提升', () => {
  // 复现口径：base=[0,0.1,1,0.8]（贴 left/right）、cropSides=[right]、候选 = [0,0.1,0.986,0.8] 且覆盖更高、leak 相同
  const base = { source: 'base', box: [0, 0.1, 1, 0.8], metrics: metrics({ ringLeak: 0.02, boxCoverage: 0.2, cropSides: ['right'] }) };
  const cand = { source: 'permissive', box: [0, 0.1, 0.986, 0.8], metrics: metrics({ ringLeak: 0.02, boxCoverage: 0.5 }) };
  // 默认：0.986 < 1 - 0.01 → 拒绝
  assert.equal(selectSubjectCandidate([base, cand]).chosen.source, 'base');
  // 旧 bug：把 borderEdgeTol 误用成 ringLeakTol，只要 ringLeakTol 放大就“接受”了
  const oldBug = selectSubjectCandidate([base, cand], { ringLeakTol: 0.05 });
  assert.equal(oldBug.chosen.source, 'base', '放宽 ringLeakTol 不得影响防裁切判断');
  // 显式 borderEdgeTol: 0 必须有效：任何向内收都被拒
  assert.equal(selectSubjectCandidate([base, cand], { borderEdgeTol: 0 }).chosen.source, 'base');
  // 只有显式放宽 borderEdgeTol 才允许 0.986 这种收缩（0.986 ≥ 1 - 0.02）
  assert.equal(selectSubjectCandidate([base, cand], { borderEdgeTol: 0.02 }).chosen.source, 'permissive');
  // 默认值不得比旧版实际保护（0.01）更松
  assert.equal(SUBJECT_CANDIDATE_DEFAULTS.borderEdgeTol, 0.01);
  // 容差边界：正好等于 base 边（不向内）永远允许
  const exact = { source: 'permissive', box: [0, 0.1, 1, 0.8], metrics: metrics({ ringLeak: 0.02, boxCoverage: 0.5 }) };
  assert.equal(selectSubjectCandidate([base, exact], { borderEdgeTol: 0 }).chosen.source, 'permissive');
});

test('[P29S-U5] coversBase 方向 + 锚定候选：只会向外恢复贴边侧，绝不向内', () => {
  // permissive 覆盖 base → 说明写“已覆盖 base 框”
  const covers = buildSubjectCandidates({ proposedSubject: [0.2, 0.2, 0.3, 0.3], permissiveBox: [0.15, 0.15, 0.6, 0.6], unionPad: 0 });
  assert.match(covers[1].note, /已覆盖 base 框/);
  // permissive 在 base 内部（base 覆盖 permissive）→ 必须写“方向不同”，不能写成“已覆盖 base”
  const inside = buildSubjectCandidates({ proposedSubject: [0.1, 0.1, 0.8, 0.8], permissiveBox: [0.2, 0.2, 0.3, 0.3], unionPad: 0 });
  assert.match(inside[1].note, /方向不同/);
  assert.doesNotMatch(inside[1].note, /已覆盖 base 框/);

  // 锚定候选：base 贴 left/right，permissive 比 base 窄 → 出现第三条，且只向外恢复
  const anchored = buildSubjectCandidates({
    proposedSubject: [0, 0.1, 1, 0.8], permissiveBox: [0.1, 0.2, 0.6, 0.5], unionPad: 0.01,
  });
  assert.equal(anchored.length, 3, `应出现锚定候选：${JSON.stringify(anchored.map((c) => c.source))}`);
  const a = anchored[2];
  assert.equal(a.source, 'permissive-anchored');
  const perm = anchored[1].box;
  assert.ok(a.box[0] <= perm[0] + 1e-9, '左边界只许向外（不得向内收）');
  assert.ok(a.box[0] + a.box[2] >= perm[0] + perm[2] - 1e-9, '右边界只许向外');
  assert.ok(a.box[1] <= perm[1] + 1e-9 && a.box[1] + a.box[3] >= perm[1] + perm[3] - 1e-9);
  // base 不贴边时不生成锚定候选（没有“出画侧”可锚）
  const noAnchor = buildSubjectCandidates({ proposedSubject: [0.2, 0.2, 0.3, 0.3], permissiveBox: [0.15, 0.15, 0.6, 0.6], unionPad: 0 });
  assert.equal(noAnchor.length, 2);
  // 纯函数级：anchorSubjectBox 只扩大
  assert.deepEqual(anchorSubjectBox([0.1, 0.2, 0.3, 0.3], { left: 0, right: 1 }), [0, 0.2, 1, 0.3]);
  assert.deepEqual(anchoredSidesOfBox([0, 0.1, 1, 0.8]), ['left', 'right']);
  assert.deepEqual(anchoredSidesOfBox([0, 0, 1, 1]), [], '整幅框不构成出画证据');
});

test('[P29S-U6] 缺失指标时保守拒绝：ringLeak / 覆盖量不可测都不许“当作没问题”', () => {
  const base = { source: 'base', box: [0.1, 0.1, 0.8, 0.8], metrics: metrics({ ringLeak: 0.02, boxCoverage: 0.2 }) };
  const noLeak = { source: 'permissive', box: [0.05, 0.05, 0.9, 0.9], metrics: { boxCoverage: 0.9, fgRatio: 0.3, reasons: [] } };
  const r1 = selectSubjectCandidate([base, noLeak]);
  assert.equal(r1.chosen.source, 'base');
  assert.ok(r1.rejected.some((x) => /ringLeak 不可测/.test(x.why)), JSON.stringify(r1.rejected));
  const noCoverage = { source: 'permissive', box: [0.05, 0.05, 0.9, 0.9], metrics: { ringLeak: 0.02, reasons: [] } };
  const r2 = selectSubjectCandidate([base, noCoverage]);
  assert.equal(r2.chosen.source, 'base');
  assert.ok(r2.rejected.some((x) => /覆盖量不可测/.test(x.why)), JSON.stringify(r2.rejected));
});

test('[P29S-E1] permissiveUnionBox：给出覆盖模型的包围盒；纯背景图不伪造框', async () => {
  // 用 shadow-dark：它的 permissive 分割不是退化兜底（white-light 会走 ellipse-fallback，被 guard 拒掉）
  const fx = await buildFixture('shadow-dark');
  const r = await permissiveUnionBox(fx.png, { height: 240 });
  assert.ok(r.box, '应当给出包围盒');
  assert.ok(r.box[2] > 0.2 && r.box[3] > 0.2, `包围盒不应退化：${JSON.stringify(r.box)}`);
  // 与真值 bbox 有交叠（不是随便一个框）
  let tx0 = fx.w; let ty0 = fx.h; let tx1 = -1; let ty1 = -1;
  for (let y = 0; y < fx.h; y++) for (let x = 0; x < fx.w; x++) if (fx.truth[y * fx.w + x]) { tx0 = Math.min(tx0, x); tx1 = Math.max(tx1, x); ty0 = Math.min(ty0, y); ty1 = Math.max(ty1, y); }
  const tb = [tx0 / fx.w, ty0 / fx.h, (tx1 - tx0 + 1) / fx.w, (ty1 - ty0 + 1) / fx.h];
  assert.ok(r.box[0] < tb[0] + tb[2] && r.box[0] + r.box[2] > tb[0], 'x 方向必须与真值范围相交');
  assert.ok(r.box[1] < tb[1] + tb[3] && r.box[1] + r.box[3] > tb[1], 'y 方向必须与真值范围相交');

  // 纯背景（无物体）：permissive 不应编出一个框
  const blank = await sharp({ create: { width: 160, height: 120, channels: 3, background: { r: 236, g: 235, b: 230 } } }).png().toBuffer();
  const rb = await permissiveUnionBox(blank, { height: 120 });
  assert.equal(rb.box, null, `纯背景图（退化 ellipse-fallback）不得伪造框，实际 ${JSON.stringify(rb.box)}`);
  assert.equal(rb.reason, 'fallback-mask', '退化兜底掩膜必须被标记为不可作为框来源');
});

test('[P29S-E2] 自动主体：base 框切掉模型时必须换到更大的候选，且不能缩小框来避边', async () => {
  const fx = await buildFixture('shadow-dark');
  // 故意给一个“只框住上半段”的框（模型 y 62..172，这里只到 ~y=120/240）
  const cutting = [0.28, 0.20, 0.45, 0.30];
  const base = await extractAutoForeground(fx.png, { height: fx.h, subject: cutting, policy: AUTO_FOREGROUND_POLICY_P29 });
  const baseIoU = measureFixture(base.mask, base.w, base.w ? base.h : 0, fx).iou;
  const auto = await extractAutoForegroundAutoSubject(fx.png, { height: fx.h, subject: cutting, policy: AUTO_FOREGROUND_POLICY_P29 });
  const autoIoU = measureFixture(auto.mask, auto.w, auto.h, fx).iou;
  const sel = auto.subjectSelection;
  assert.equal(sel.strategy, AUTO_FOREGROUND_SUBJECT_AUTO);
  assert.notEqual(sel.chosen.source, 'base', `应换到 permissive 候选，实际 ${sel.chosen.source}（${sel.reason}）`);
  assert.ok(sel.chosen.box, '采用候选必须有框');
  // 关键：不许为避开画面边缘把框缩小——base 框贴哪条画面边，候选就必须也贴那条边
  const c = sel.chosen.box;
  const edgeTol = 0.01;
  for (const [side, baseEdge, candEdge, inward] of [
    ['left', cutting[0], c[0], (a, b) => b > a + edgeTol],
    ['top', cutting[1], c[1], (a, b) => b > a + edgeTol],
    ['right', cutting[0] + cutting[2], c[0] + c[2], (a, b) => b < a - edgeTol],
  ]) {
    const baseAnchored = (side === 'left' || side === 'top') ? baseEdge <= edgeTol : baseEdge >= 1 - edgeTol;
    if (baseAnchored) assert.ok(!inward(baseEdge, candEdge), `候选把贴边的 ${side} 边往里收了（${candEdge} vs ${baseEdge}）`);
  }
  assert.ok(autoIoU > baseIoU + 0.02, `换框后粗 IoU 应提升：${baseIoU.toFixed(3)} → ${autoIoU.toFixed(3)}`);
  // 候选指标必须全部记录，供复核
  assert.equal(sel.candidates.length, 2);
  for (const cand of sel.candidates) {
    assert.ok(typeof cand.metrics.ringLeak === 'number');
    assert.ok(typeof cand.metrics.fgRatio === 'number');
  }
});

test('[P29S-E3] 自动主体：没有提议框时可用 permissive 框；用不了时必须保留 subject-missing 降级', async () => {
  const fx = await buildFixture('neg-no-subject'); // subject=null
  const auto = await extractAutoForegroundAutoSubject(fx.png, { height: fx.h, policy: AUTO_FOREGROUND_POLICY_P29 });
  const sel = auto.subjectSelection;
  assert.equal(sel.proposeNull, true, '该夹具没有 subject，proposeNull 必须为 true');
  if (sel.chosen.box) {
    assert.ok(!auto.reasons.some((r) => r.code === 'subject-missing'),
      `采用框后不应再报 subject-missing，实际 ${auto.reasons.map((r) => r.code)}`);
    assert.ok(sel.reason && sel.reason.length > 0, '采用候选必须写明理由供复核');
  } else {
    assert.ok(auto.reasons.some((r) => r.code === 'subject-missing'), '保留整幅时必须保留 subject-missing');
    assert.ok(sel.reason && sel.reason.length > 0, '保留基线也必须写明理由');
  }
  // 无论选了什么，候选评分都必须完整落盘
  for (const cand of sel.candidates) assert.ok(cand.metrics && 'ringLeak' in cand.metrics);
});

test('[P29S-E4] 自动主体：模型真的出画时不得隐藏——触边与裁切必须仍然报出', async () => {
  const fx = await buildFixture('neg-border-crop'); // 模型右侧出画
  const baseSubject = fx.subject;
  const auto = await extractAutoForegroundAutoSubject(fx.png, { height: fx.h, subject: baseSubject, policy: AUTO_FOREGROUND_POLICY_P29 });
  assert.ok(auto.reasons.some((r) => r.code === 'foreground-touches-border'),
    `真出画必须保留 foreground-touches-border，实际 ${auto.reasons.map((r) => r.code)}`);
  assert.equal(auto.crop.suspect, true, 'crop.suspect 必须保留');
  assert.ok(auto.crop.sides.includes('right'), `裁切侧应为 right，实际 ${auto.crop.sides}`);
  // 所选框不得比原框更小（不许把出画“裁掉”来消除告警）
  const c = auto.subjectSelection.chosen.box;
  if (c && baseSubject) {
    assert.ok(c[2] >= baseSubject[2] - 1e-9, `所选框宽度不得小于原框：${c[2]} vs ${baseSubject[2]}`);
  }
});

test('[P29S-E5] 自动主体：确定性 + 默认 p29 不带颜色闸门（选项默认关闭）', async () => {
  const fx = await buildFixture('thin-wing');
  const a = await extractAutoForegroundAutoSubject(fx.png, { height: 160, policy: AUTO_FOREGROUND_POLICY_P29 });
  const b = await extractAutoForegroundAutoSubject(fx.png, { height: 160, policy: AUTO_FOREGROUND_POLICY_P29 });
  assert.equal(sha256(Buffer.from(a.mask)), sha256(Buffer.from(b.mask)), '自动主体搜索必须确定性');
  assert.equal(JSON.stringify(a.subjectSelection.chosen), JSON.stringify(b.subjectSelection.chosen));
  // 颜色闸门默认关闭：显式 gate=0 与不传必须一致
  const g0 = await extractAutoForeground(fx.png, { height: 160, subject: fx.subject, policy: AUTO_FOREGROUND_POLICY_P29, p29: { colorGate: 0 } });
  const gDef = await extractAutoForeground(fx.png, { height: 160, subject: fx.subject, policy: AUTO_FOREGROUND_POLICY_P29 });
  assert.equal(sha256(Buffer.from(g0.mask)), sha256(Buffer.from(gDef.mask)));
  assert.equal(gDef.stats.colorGate.enabled, false, '默认不得启用颜色闸门');
});

test('[P29S-E6] 报告的 gate 必须是**实际生效**值：v1 下不生效（0），p29 非 base 候选才生效', async () => {
  const fx = await buildFixture('shadow-dark');
  const onP29 = await extractAutoForegroundAutoSubject(fx.png, { height: fx.h, policy: AUTO_FOREGROUND_POLICY_P29 });
  const onV1 = await extractAutoForegroundAutoSubject(fx.png, { height: fx.h, policy: 'v1' });
  for (const c of onP29.subjectSelection.candidates) {
    const expected = c.source === 'base' ? 0 : onP29.report.policyParams.colorGate;
    assert.equal(c.gate, expected, `p29 下 ${c.source} 的 gate 应为 ${expected}，实际 ${c.gate}`);
    if (c.source !== 'base') assert.ok(Number.isFinite(c.gateRef), `${c.source} 必须报告 gateRef`);
  }
  for (const c of onV1.subjectSelection.candidates) {
    assert.equal(c.gate, 0, `v1 不应用颜色闸门，${c.source} 的 gate 必须为 0（不许报告“设了但没生效”的 0.35）`);
    assert.equal(c.gateRef, null);
  }
  assert.equal(onV1.subjectSelection.chosen.gate, 0);
});

// ───────────────────────── 四、接线段：CLI 与对照工具 ─────────────────────────

async function makeSubjectFixture() {
  const dir = workDir();
  const photoDir = path.join(dir, 'photos');
  fs.mkdirSync(photoDir);
  const refDir = path.join(dir, 'refs');
  fs.mkdirSync(refDir);
  const fx = await buildFixture('white-light');
  fs.writeFileSync(path.join(photoDir, 'a.png'), fx.png);
  fs.writeFileSync(path.join(refDir, 'a.ref.png'), await fixtureTruthPng(fx));
  const fx2 = await buildFixture('neg-border-crop');
  fs.writeFileSync(path.join(photoDir, 'b.png'), fx2.png);
  fs.writeFileSync(path.join(refDir, 'b.ref.png'), await fixtureTruthPng(fx2));
  const photos = [
    { id: 'a', file: 'a.png', kind: 'exterior', azimuth: 0, elevation: 5, subject: fx.subject,
      foregroundMask: { file: 'a.ref.png', reviewed: true, method: 'coarse-polygon' } },
    { id: 'b', file: 'b.png', kind: 'exterior', azimuth: 0, elevation: 5, subject: fx2.subject,
      foregroundMask: { file: 'b.ref.png', reviewed: true, method: 'coarse-polygon' } },
  ];
  const manifest = path.join(dir, 'photos.json');
  fs.writeFileSync(manifest, `${JSON.stringify({ format: 'brickbuild-photos', version: '0.2', photos }, null, 2)}\n`);
  return { dir, photoDir, refDir, manifest, fx, fx2 };
}

test('[P29S-C1] CLI --auto-subject：新清单记录 subjectAuto、reviewed 仍 false、双 SHA 不变；不带 flag 时无 auto 字段', async () => {
  const fx = await makeSubjectFixture();
  const outDir = path.join(fx.dir, 'auto-masks');
  const outManifest = path.join(fx.dir, 'auto.photos.json');
  const report = path.join(fx.dir, 'auto-report.json');
  const r = spawnSync(process.execPath, [CLI, fx.manifest, '--dir', fx.photoDir, '--out-dir', outDir,
    '--out-manifest', outManifest, '--report', report, '--policy', 'p29', '--auto-subject',
    '--height', '160', '--no-overlay', '--quiet'],
  { cwd: ROOT, encoding: 'utf8', timeout: 240000 });
  assert.equal(r.status, 0, `CLI 应成功：stdout=${r.stdout}\nstderr=${r.stderr}`);
  const out = JSON.parse(fs.readFileSync(outManifest, 'utf8'));
  const rep = JSON.parse(fs.readFileSync(report, 'utf8'));
  assert.equal(rep.params.autoSubject, true);
  assert.equal(rep.counts.reviewedTrue, 0);
  for (const p of out.photos) {
    assert.equal(p.foregroundMask.reviewed, false, '严禁自动 reviewed:true');
    assert.equal(p.foregroundMask.subjectStrategy, AUTO_FOREGROUND_SUBJECT_AUTO);
    assert.ok(p.subjectAuto && p.subjectAuto.strategy === AUTO_FOREGROUND_SUBJECT_AUTO);
    assert.equal(p.foregroundMask.sha256, sha256(fs.readFileSync(path.join(outDir, p.foregroundMask.file))));
    assert.equal(p.foregroundMask.photoSha256, sha256(fs.readFileSync(path.join(fx.photoDir, p.file))));
    // 新清单里的 subject 必须是“实际采用的框”（选了 permissive 时不应还是原框）
    if (p.subjectAuto.box) assert.deepEqual(p.subject, p.subjectAuto.box);
  }
  const autoPhoto = rep.photos.find((p) => p.id === 'a');
  assert.ok(autoPhoto.subjectSelection && autoPhoto.subjectSelection.candidates.length >= 1,
    'report 必须带逐候选指标');
  assert.equal(autoPhoto.subjectSelection.candidates[0].source, 'base', '候选必须含 base');

  // 不带 --auto-subject：不得出现任何 auto 字段（默认产物与既有语义一致）
  const outManifest2 = path.join(fx.dir, 'plain.photos.json');
  const r2 = spawnSync(process.execPath, [CLI, fx.manifest, '--dir', fx.photoDir, '--out-dir', path.join(fx.dir, 'plain-masks'),
    '--out-manifest', outManifest2, '--policy', 'p29', '--height', '160', '--no-overlay', '--quiet'],
  { cwd: ROOT, encoding: 'utf8', timeout: 240000 });
  assert.equal(r2.status, 0, `默认路径应成功：${r2.stderr}`);
  const out2 = JSON.parse(fs.readFileSync(outManifest2, 'utf8'));
  for (const p of out2.photos) {
    assert.equal(p.subjectAuto, undefined, '默认不得写 subjectAuto');
    assert.equal(p.foregroundMask.subjectStrategy, undefined, '默认不得写 subjectStrategy');
  }
});

test('[P29S-C2] 对照工具 --auto-subject：输出 subjectMode=auto / 逐图 subjectSelection，且与 --proposed-subject 互斥', async () => {
  const fx = await makeSubjectFixture();
  const before = fs.readdirSync(fx.photoDir).sort();
  const r = spawnSync(process.execPath, [COMPARE, fx.manifest, '--dir', fx.photoDir, '--ref-dir', fx.refDir,
    '--auto-subject', '--height', '160', '--deterministic'],
  { cwd: ROOT, encoding: 'utf8', timeout: 240000 });
  assert.equal(r.status, 0, `对照工具应成功：${r.stderr}`);
  const j = JSON.parse(r.stdout.trim());
  assert.equal(j.subjectMode, 'auto');
  assert.equal(j.params.autoSubject, true);
  assert.equal(j.photos.length, 2);
  for (const p of j.photos) {
    assert.ok(p.subjectSelection && Array.isArray(p.subjectSelection.candidates));
    assert.ok(p.subjectSelection.chosen
      && ['base', 'permissive', 'permissive-anchored'].includes(p.subjectSelection.chosen.source));
    assert.ok(p.subjectSource.startsWith('auto:'));
    assert.ok(Number.isFinite(p.p29.iouVsReference), '自动主体结果必须进入 p29 列');
  }
  assert.deepEqual(fs.readdirSync(fx.photoDir).sort(), before, '工具不得写照片目录');

  const conflict = spawnSync(process.execPath, [COMPARE, fx.manifest, '--dir', fx.photoDir, '--ref-dir', fx.refDir,
    '--auto-subject', '--proposed-subject', '--height', '160'],
  { cwd: ROOT, encoding: 'utf8', timeout: 240000 });
  assert.equal(conflict.status, 2, '两个主体模式互斥时必须退出 2');
  assert.match(conflict.stderr, /互斥/);
});

test('[P29S-C3] 生产路径一致性：generateAutoForegroundMasks(autoSubject) 与 extractAutoForegroundAutoSubject 掩膜同尺寸同字节', async () => {
  const fx = await makeSubjectFixture();
  const outDir = path.join(fx.dir, 'eq-masks');
  const res = await generateAutoForegroundMasks(
    JSON.parse(fs.readFileSync(fx.manifest, 'utf8')),
    { dir: fx.photoDir, outDir, height: 160, writeOverlay: false, policy: AUTO_FOREGROUND_POLICY_P29, autoSubject: true },
  );
  assert.equal(res.failed.length, 0, JSON.stringify(res.failed));
  for (const rec of res.generated) {
    const photoBuf = fs.readFileSync(path.join(fx.photoDir, rec.file));
    const lib = await extractAutoForegroundAutoSubject(photoBuf, { height: 160, policy: AUTO_FOREGROUND_POLICY_P29 });
    const { data } = await sharp(path.join(outDir, rec.maskFile)).extractChannel(0).raw().toBuffer({ resolveWithObject: true });
    let diff = 0;
    for (let i = 0; i < lib.mask.length; i++) if ((data[i] > 127 ? 1 : 0) !== (lib.mask[i] ? 1 : 0)) diff++;
    assert.equal(diff, 0, `${rec.id} CLI 产物必须与库直接调用逐像素一致`);
    assert.equal(rec.width, lib.w);
    assert.equal(rec.height, lib.h);
  }
});


test('[P29S-C4] 对照工具 --auto-subject --deterministic：连跑两次逐字节相同，且**递归**无任何耗时字段', async () => {
  const fx = await makeSubjectFixture();
  const run = () => spawnSync(process.execPath, [COMPARE, fx.manifest, '--dir', fx.photoDir, '--ref-dir', fx.refDir,
    '--auto-subject', '--height', '160', '--deterministic'],
  { cwd: ROOT, encoding: 'utf8', timeout: 240000 });
  const a = run();
  const b = run();
  assert.equal(a.status, 0, `第一次必须 exit 0：${a.stderr}`);
  assert.equal(b.status, 0, `第二次必须 exit 0：${b.stderr}`);
  assert.ok(a.stdout.length > 0 && b.stdout.length > 0, 'stdout 不得为空');
  assert.equal(a.stdout, b.stdout, '两次 stdout 必须逐字节相同（用 Node 直接比较完整原始 stdout，不用 cmp）');
  const j = JSON.parse(a.stdout);
  const timingKeys = [];
  (function walk(v, at) {
    if (Array.isArray(v)) { v.forEach((x, i) => walk(x, `${at}[${i}]`)); return; }
    if (v && typeof v === 'object') {
      for (const k of Object.keys(v)) {
        if (/elapsed/i.test(k) || /TotalMs$/.test(k) || /^Ms$/.test(k)) timingKeys.push(`${at}.${k}`);
        walk(v[k], `${at}.${k}`);
      }
    }
  })(j, '$');
  assert.deepEqual(timingKeys, [], `确定性输出里不许有嵌套耗时：${timingKeys.join(',')}`);
  // 每个候选的 metrics 里确实没有 elapsedMs
  for (const p of j.photos) {
    for (const c of p.subjectSelection.candidates) {
      assert.ok(!('elapsedMs' in c.metrics), `${c.source} 的 metrics 不得带 elapsedMs`);
    }
    assert.ok(!('elapsedMs' in p.subjectSelection), 'subjectSelection 不得带 elapsedMs');
  }
  // 非确定性模式必须保留耗时（否则“保留非确定性报告耗时”就丢了）
  const timed = spawnSync(process.execPath, [COMPARE, fx.manifest, '--dir', fx.photoDir, '--ref-dir', fx.refDir,
    '--auto-subject', '--height', '160'],
  { cwd: ROOT, encoding: 'utf8', timeout: 240000 });
  assert.equal(timed.status, 0, `非确定性运行必须成功：${timed.stderr}`);
  const tj = JSON.parse(timed.stdout);
  assert.ok(Number.isFinite(tj.summary.v1TotalMs) && Number.isFinite(tj.summary.p29TotalMs), '非确定性必须保留总耗时');
  assert.ok(Number.isFinite(tj.photos[0].subjectSelection.elapsedMs), '非确定性必须保留搜索耗时');
  assert.ok(tj.photos[0].subjectSelection.candidates.every((c) => Number.isFinite(c.metrics.elapsedMs)),
    '非确定性必须保留逐候选耗时');
});
