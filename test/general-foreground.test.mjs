// T5 通用实拍前景增强（auto-foreground）的针对性测试。
//
// 三条主线，全部用**程序化合成图**，不依赖仓库里的任何真实照片（可复现、可移植）：
//   1) 精度/算法回归：`minimaxBarrier` 的 Float64 统一精度（三像素舍入样张）、零代价全图、
//      有界保护（maxPops / heapCapacity）、`buildUnary` 的标签约定（fgCost 小 → 判前景）；
//   2) 分割质量：多色背景 + 2px 细翼 + 内部孔洞 + 深色腿；浅色模型对浅色背景；
//      断言的是**可量化的具体主张**（细翼保留率、孔洞泄漏率、IoU 下界），不写"效果好"这种空话；
//   3) 契约与诚实性：`reviewed:false` 永不自动签字、双 SHA256 绑定、落盘往返自检、
//      不修改传入清单、确定性、退化/裁切/无法判定必须被显式报告。
//
// 复现：node --test test/general-foreground.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import sharp from 'sharp';

import {
  minimaxBarrier, buildSeedRegions, rectFromSubject, gmmCostMap, clusterLab, labGradient,
} from '../src/core/photos/auto-foreground-model.js';
import {
  buildUnary, holeStats, maskIoU,
} from '../src/core/photos/auto-foreground-region.js';
import {
  extractAutoForeground, generateAutoForegroundMasks, afMaskFileName,
  AUTO_FOREGROUND_METHOD, AUTO_FOREGROUND_SOURCE,
} from '../src/core/photos/auto-foreground.js';
import { loadExternalPhotoMask } from '../src/core/external-photo-mask.js';

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const workDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bk-af-'));

// ───────────────────────── 一、minimaxBarrier 精度与有界保护 ─────────────────────────

test('[AF-B1] minimaxBarrier：三像素舍入样张不再丢末点（Float32 dist 的历史 bug 回归）', () => {
  // 曾经的 bug：dist 存 Float32、堆存 Float64，`dv > dist[i]` 把可达像素误判成"堆里是旧值"→ continue，
  // 末点永远扩不到，返回 [0, 74.32345581054688, Infinity]。这里钉住精确语义。
  const g = new Float64Array([0, 74.3234559, 0]);
  const guard = {};
  const d = minimaxBarrier(g, 3, 1, new Uint8Array([1, 0, 0]), { guard });
  assert.equal(d[0], 0, '种子点屏障为 0');
  assert.equal(d[1], 74.3234559, '第二点必须保留输入梯度的完整双精度值');
  assert.equal(d[2], 74.3234559, '第三点经 0 代价边可达，必须与第二点相同（不是 Infinity）');
  assert.ok(guard.pops <= 3 && guard.capped === false && guard.overflow === false,
    `出队数应有界且未撞顶：${JSON.stringify(guard)}`);
});

test('[AF-B2] minimaxBarrier：全图零代价边不会自激（出队数 = 像素数，且全部可达）', () => {
  const w = 200, h = 200, n = w * h;
  const zero = new Float32Array(n);              // 全零梯度：每条边代价为 0，正是旧实现死循环的温床
  const seeds = new Uint8Array(n);
  seeds[0] = 1; seeds[n - 1] = 1;
  const guard = {};
  const d = minimaxBarrier(zero, w, h, seeds, { guard });
  let reached = 0;
  for (let i = 0; i < n; i++) if (d[i] === 0) reached++;
  assert.equal(reached, n, '零代价图里全部像素屏障都应为 0');
  assert.equal(guard.pops, n, `每个像素最多扩展一次（settled 位图），实际出队 ${guard.pops}`);
  assert.equal(guard.capped, false, '正常图不应触发有界保护');
});

test('[AF-B3] minimaxBarrier：有界保护可被触发且如实报告（不允许静默退化）', () => {
  const w = 64, h = 64, n = w * h;
  const g = new Float32Array(n).fill(2);
  const seeds = new Uint8Array(n); seeds[0] = 1;
  const guard = {};
  const d = minimaxBarrier(g, w, h, seeds, { guard, maxPops: 10 });
  assert.equal(guard.capped, true, 'maxPops=10 必须被撞顶');
  let finite = 0;
  for (let i = 0; i < n; i++) if (Number.isFinite(d[i])) finite++;
  assert.ok(finite > 0 && finite < n, `撞顶后只应解出局部区域（${finite}/${n}），而不是假装全部可达`);
  // heapCapacity 撞顶走另一个标记
  const guard2 = {};
  minimaxBarrier(g, w, h, seeds, { guard: guard2, heapCapacity: 16 });
  assert.equal(guard2.overflow, true, 'heapCapacity=16 必须报 overflow');
});

test('[AF-B4] minimaxBarrier：输入校验（宽高/数组长度）给出中文错误而不是越界崩溃', () => {
  assert.throws(() => minimaxBarrier(new Float32Array(4), 0, 2, new Uint8Array(4)), /宽高必须为正整数/);
  assert.throws(() => minimaxBarrier(new Float32Array(3), 2, 2, new Uint8Array(4)), /gradient 长度不足 4/);
  assert.throws(() => minimaxBarrier(new Float32Array(4), 2, 2, new Uint8Array(2)), /seeds 长度不足 4/);
});

// ───────────────────────── 二、buildUnary 标签约定（历史反相 bug 回归） ─────────────────────────

test('[AF-U1] buildUnary：越像前景代价越低的那一类必须被判为前景（约定不允许再反）', () => {
  const n = 4;
  const bgCost = Float32Array.from([30, 30, 0.5, 0.5]);   // 前两个像素不像背景，后两个像背景
  const fgCost = Float32Array.from([0.5, 0.5, 30, 30]);  // 前两个像素像前景，后两个不像
  const bgPrior = new Float32Array(n);
  const core = new Uint8Array(n);
  const { eFg, eBg } = buildUnary({ n, bgCost, fgCost, bgPrior, core, priors: { corePrior: 1.6, clip: 24 } });
  assert.ok(eFg[0] < eBg[0], `像前景的像素必须判前景：eFg=${eFg[0]} eBg=${eBg[0]}`);
  assert.ok(eFg[1] < eBg[1]);
  assert.ok(eBg[2] < eFg[2], `像背景的像素必须判背景：eFg=${eFg[2]} eBg=${eBg[2]}`);
  assert.ok(eBg[3] < eFg[3]);
});

test('[AF-U2] buildUnary：bgPrior（屏障证据）只加前景代价——"从背景廉价可达"必须把像素推向背景', () => {
  const n = 2;
  const bgCost = Float32Array.from([12, 12]);
  const fgCost = Float32Array.from([12, 12]);
  const core = new Uint8Array(n);
  const priors = { corePrior: 0, clip: 24 };
  const plain = buildUnary({ n, bgCost, fgCost, bgPrior: new Float32Array(n), core, priors });
  const pri = buildUnary({ n, bgCost, fgCost, bgPrior: Float32Array.from([0, 9]), core, priors });
  assert.equal(pri.eBg[1], plain.eBg[1], '背景代价不受先验直接抬高');
  assert.ok(pri.eFg[1] > plain.eFg[1], '前景代价被先验抬高 → 该像素更倾向背景');
  assert.ok(pri.eBg[1] < pri.eFg[1], '先验足够强时该像素判为背景');
  assert.equal(pri.eFg[0], plain.eFg[0], '先验为 0 的像素不受影响');
});

// ───────────────────────── 三、合成图分割质量 ─────────────────────────

const W = 240, H = 180;
/** 合成场景：返回 { png, truth(W×H Uint8), subject, probes } */
async function synthScene(kind) {
  const rgba = Buffer.alloc(W * H * 4, 255);
  const put = (x, y, rgb) => {
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    const p = (y * W + x) * 4; rgba[p] = rgb[0]; rgba[p + 1] = rgb[1]; rgba[p + 2] = rgb[2];
  };
  const fill = (x0, y0, x1, y1, rgb) => { for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) put(x, y, rgb); };
  const truth = new Uint8Array(W * H);
  const mark = (x0, y0, x1, y1) => { for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) truth[y * W + x] = 1; };
  const clear = (x0, y0, x1, y1) => { for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) truth[y * W + x] = 0; };
  if (kind === 'multi-bg') {
    fill(0, 0, W, H, [232, 235, 238]);         // 色域 1：冷灰桌布
    fill(0, 118, W, H, [205, 191, 168]);       // 色域 2：米色地板
    fill(160, 0, W, 118, [176, 186, 202]);     // 色域 3：蓝灰纸面
    fill(96, 60, 152, 132, [176, 36, 42]);     // 主体
    fill(104, 132, 144, 162, [44, 46, 56]);    // 深色腿
    fill(12, 92, 96, 94, [196, 48, 52]);       // 左细翼（2 px 高）
    fill(152, 92, 228, 94, [196, 48, 52]);     // 右细翼（2 px 高）
    fill(112, 84, 128, 96, [232, 235, 238]);   // 内部孔洞（背景色透上来）
    for (let y = 150; y < 172; y++) for (let x = 96; x < 156; x++) put(x, y, [190, 178, 158]);  // 台面阴影
    mark(96, 60, 152, 132); mark(104, 132, 144, 162); mark(12, 92, 96, 94); mark(152, 92, 228, 94);
    clear(112, 84, 128, 96);
    return {
      png: await sharp(rgba, { raw: { width: W, height: H, channels: 4 } }).png().toBuffer(),
      truth, subject: [0.02, 0.22, 0.96, 0.72],
      probes: { leftWing: [12, 92, 96, 94], rightWing: [152, 92, 228, 94], hole: [112, 84, 128, 96], body: [96, 60, 152, 132] },
    };
  }
  if (kind === 'light-on-light') {
    fill(0, 0, W, H, [238, 236, 230]);
    fill(0, 130, W, H, [222, 218, 208]);
    fill(88, 52, 156, 138, [250, 248, 244]);
    mark(88, 52, 156, 138);
    return {
      png: await sharp(rgba, { raw: { width: W, height: H, channels: 4 } }).png().toBuffer(),
      truth, subject: [0.02, 0.24, 0.96, 0.66],
      probes: { body: [88, 52, 156, 138] },
    };
  }
  throw new Error(`未知合成场景 ${kind}`);
}

/** 掩膜（工作尺寸 w×h）对真值（W×H）的 IoU 与指定矩形区的命中率 */
function measure(mask, w, h, scene) {
  const at = (x, y) => {
    const sy = Math.min(h - 1, Math.floor(y * h / H));
    const sx = Math.min(w - 1, Math.floor(x * w / W));
    return mask[sy * w + sx] ? 1 : 0;
  };
  let inter = 0, uni = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const a = scene.truth[y * W + x], b = at(x, y);
    if (a && b) inter++;
    if (a || b) uni++;
  }
  const frac = ([x0, y0, x1, y1]) => {
    let on = 0, tot = 0;
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { tot++; on += at(x, y); }
    return tot ? on / tot : 0;
  };
  const out = { iou: uni ? inter / uni : 1 };
  for (const [k, rect] of Object.entries(scene.probes)) out[k] = frac(rect);
  return out;
}

test('[AF-Q1] 多色背景 + 细翼 + 孔洞：新法保住 2px 细翼且不糊掉内部孔洞', async () => {
  const scene = await synthScene('multi-bg');
  const res = await extractAutoForeground(scene.png, { height: 160, subject: scene.subject });
  const m = measure(res.mask, res.w, res.h, scene);
  assert.ok(m.iou >= 0.78, `合成图 IoU 应 ≥ 0.78，实际 ${m.iou.toFixed(3)}`);
  assert.ok(m.leftWing >= 0.35, `左细翼保留率应 ≥ 0.35，实际 ${m.leftWing.toFixed(3)}`);
  assert.ok(m.rightWing >= 0.35, `右细翼保留率应 ≥ 0.35，实际 ${m.rightWing.toFixed(3)}`);
  assert.ok(m.hole <= 0.25, `内部孔洞不得被糊成前景（泄漏率 ≤0.25），实际泄漏 ${m.hole.toFixed(3)}`);
  assert.ok(m.body >= 0.9, `主体区域保留率应 ≥ 0.9，实际 ${m.body.toFixed(3)}`);
  assert.equal(res.degraded, false, `这张图不该降级（reasons=${JSON.stringify(res.reasons.map((r) => r.code))}）`);
  assert.equal(res.maskPath, AUTO_FOREGROUND_METHOD, 'maskPath 必须是本方法标识（供 provenance 追溯）');
});

test('[AF-Q2] 细翼 vs 旧自动方法：在同一张合成图上新法的细翼保留率必须更高（公平对照）', async () => {
  const { extractPhotoMask } = await import('../src/core/diff/mask-extract.js');
  const scene = await synthScene('multi-bg');
  const base = await extractPhotoMask(scene.png, { height: 160, subject: scene.subject });
  const next = await extractAutoForeground(scene.png, { height: 160, subject: scene.subject });
  const b = measure(base.mask, base.w, base.h, scene);
  const n = measure(next.mask, next.w, next.h, scene);
  assert.ok(n.leftWing + n.rightWing > b.leftWing + b.rightWing,
    `新法细翼合计应更高：新 ${(n.leftWing + n.rightWing).toFixed(3)} vs 基线 ${(b.leftWing + b.rightWing).toFixed(3)}`);
});

test('[AF-Q3] 浅色模型对浅色背景：诚实降级，且不允许"看起来成功"（置信度必须被压低）', async () => {
  const scene = await synthScene('light-on-light');
  const res = await extractAutoForeground(scene.png, { height: 160, subject: scene.subject });
  // 这张图颜色几乎不可分：只要仍然给出"低置信 + 显式标记"，就是诚实的行为。
  assert.ok(res.confidence <= 0.6, `近色场景置信度不应高，实际 ${res.confidence}`);
  if (res.degraded) {
    assert.ok(res.reasons.length > 0, '降级必须带可复核原因');
    assert.ok(res.confidence <= 0.5, `降级状态下置信度必须 ≤ 0.5，实际 ${res.confidence}`);
  }
});

// ───────────────────────── 四、契约与诚实性 ─────────────────────────

test('[AF-C1] rectFromSubject：缺subject / 非法四元组 / 整幅覆盖 各自给出不同 code', () => {
  assert.equal(rectFromSubject(null, 100, 100).code, 'missing');
  assert.equal(rectFromSubject(undefined, 100, 100).code, 'missing');
  assert.equal(rectFromSubject([0.1, 0.1, 0], 100, 100).code, 'invalid-rect');
  assert.equal(rectFromSubject([0.1, 'x', 0.5, 0.5], 100, 100).code, 'invalid-rect');
  assert.equal(rectFromSubject([0, 0, 1, 1], 100, 100).code, 'full-frame');
  assert.equal(rectFromSubject([0.1, 0.1, 0.5, 0.5], 100, 100).code, 'ok');
});

test('[AF-C2] buildSeedRegions：框贴满画面时环带退回画面边框（不产生空背景种子）', () => {
  const seeds = buildSeedRegions({ w: 80, h: 60, rect: { x0: 0, y0: 0, x1: 79, y1: 59 } });
  assert.ok(seeds.ringCount > 0, '环带不得为空');
  assert.ok(seeds.ringCount < 80 * 60, '环带不能等于整幅');
  assert.ok(seeds.coreCount > 0, '核心区必须有像素');
});

test('[AF-C3] generateAutoForegroundMasks：reviewed 永远 false、双 SHA256 绑定、落盘往返像素一致', async () => {
  const dir = workDir();
  const outDir = path.join(dir, 'masks');
  const scene = await synthScene('multi-bg');
  fs.writeFileSync(path.join(dir, 'p1.png'), scene.png);
  const set = {
    format: 'brickbuild-photos', version: '0.2',
    photos: [{ id: 'p1', file: 'p1.png', kind: 'exterior', azimuth: 0, elevation: 5, subject: scene.subject }],
  };
  const res = await generateAutoForegroundMasks(set, { dir, outDir, height: 160, writeOverlay: false });
  assert.equal(res.failed.length, 0, `不应有失败：${JSON.stringify(res.failed)}`);
  assert.equal(res.generated.length, 1);
  const rec = res.generated[0];
  const patch = res.updatedPhotosSet.photos[0].foregroundMask;
  assert.equal(patch.reviewed, false, '严禁自动 reviewed:true');
  assert.equal(patch.source, AUTO_FOREGROUND_SOURCE);
  assert.equal(patch.method, AUTO_FOREGROUND_METHOD);
  assert.equal(patch.sha256, sha256(fs.readFileSync(path.join(outDir, patch.file))), '掩膜 sha256 必须等于磁盘字节');
  assert.equal(patch.photoSha256, sha256(scene.png), 'photoSha256 必须等于源照片字节');
  assert.equal(rec.selfCheck.ok, true, '落盘往返自检必须通过');
  assert.equal(rec.selfCheck.pixelDiff, 0, '往返不得有像素差异');
  // 严格读取器回读：必须走 external-mask-png 且像素一致
  const back = await loadExternalPhotoMask(scene.png, patch, outDir, { height: 160 });
  assert.equal(back.maskPath, 'external-mask-png');
  assert.equal(back.degraded, true, 'reviewed:false 的掩膜读取侧必须 degraded=true（降权，不得被当成已审）');
  // 源清单对象未被就地改写
  assert.equal(set.photos[0].foregroundMask, undefined, 'generateAutoForegroundMasks 不得修改传入清单');
});

test('[AF-C4] generateAutoForegroundMasks：换照片后拒绝覆盖同类掩膜，force 才放行', async () => {
  const dir = workDir();
  const outDir = path.join(dir, 'masks');
  const a = await synthScene('multi-bg');
  const b = await synthScene('light-on-light');
  fs.writeFileSync(path.join(dir, 'p1.png'), a.png);
  const set = {
    format: 'brickbuild-photos', version: '0.2',
    photos: [{ id: 'p1', file: 'p1.png', kind: 'exterior', azimuth: 0, elevation: 5, subject: a.subject }],
  };
  const first = await generateAutoForegroundMasks(set, { dir, outDir, height: 120, writeOverlay: false });
  assert.equal(first.failed.length, 0);

  // 同一 id 换了照片字节：默认拒绝
  fs.writeFileSync(path.join(dir, 'p1.png'), b.png);
  const second = await generateAutoForegroundMasks(first.updatedPhotosSet, { dir, outDir, height: 120, writeOverlay: false });
  assert.equal(second.generated.length, 0, '照片变了但沿用旧掩膜必须被拒绝');
  assert.equal(second.failed[0].error, 'af-photo-changed', `实际 ${JSON.stringify(second.failed)}`);
  const forced = await generateAutoForegroundMasks(first.updatedPhotosSet, { dir, outDir, height: 120, writeOverlay: false, force: true });
  assert.equal(forced.failed.length, 0, 'force 必须放行');
  assert.equal(forced.updatedPhotosSet.photos[0].foregroundMask.photoSha256, sha256(b.png), 'force 后必须重新绑定新照片');
});

test('[AF-C5] 确定性：同一张照片两次运行产出逐字节相同的掩膜（无隐式随机）', async () => {
  const scene = await synthScene('multi-bg');
  const a = await extractAutoForeground(scene.png, { height: 140, subject: scene.subject });
  const b = await extractAutoForeground(scene.png, { height: 140, subject: scene.subject });
  assert.equal(a.w, b.w);
  assert.equal(a.h, b.h);
  assert.equal(sha256(Buffer.from(a.mask)), sha256(Buffer.from(b.mask)), '两次运行的掩膜必须完全一致');
  assert.equal(a.stats.foregroundPixels, b.stats.foregroundPixels);
});

test('[AF-C6] 掩膜文件名清洗：id 里的路径分隔符不得写出 outDir 之外', () => {
  assert.equal(afMaskFileName('a/b\\c:d'), 'a_b_c_d.mask.png');
  assert.throws(() => afMaskFileName(''), /photoId 不能为空/);
});

test('[AF-C7] holeStats：被前景完全包围的背景窗计为孔洞，触边的背景不计', () => {
  const w = 12, h = 12;
  const m = new Uint8Array(w * h);
  for (let y = 2; y < 10; y++) for (let x = 2; x < 10; x++) m[y * w + x] = 1;
  // 内部挖一个 4×4 孔（实现要求孔面积 ≥ 8 px，过小的不算）
  for (let y = 4; y < 8; y++) for (let x = 4; x < 8; x++) m[y * w + x] = 0;
  assert.equal(holeStats(m, w, h).holes, 1, '应检出 1 个内部孔洞');
  // 把孔打通到画面顶部 → 不再是被包围的背景，不算孔洞
  const m2 = Uint8Array.from(m);
  for (let y = 0; y < 8; y++) for (let x = 4; x < 8; x++) m2[y * w + x] = 0;
  assert.equal(holeStats(m2, w, h).holes, 0, '与边框连通的背景不得计为孔洞');
});

test('[AF-C8] maskIoU：同为 0/非 0 语义，长度不一致返回 null（不做 0/0 伪装）', () => {
  const a = Uint8Array.from([1, 1, 0, 0]);
  const b = Uint8Array.from([1, 0, 0, 0]);
  assert.equal(maskIoU(a, a), 1);
  assert.equal(maskIoU(a, b), 0.5);
  assert.equal(maskIoU(a, new Uint8Array(9)), null, '长度不一致返回 null');
  assert.equal(maskIoU(new Uint8Array(4), new Uint8Array(4)), null, '空集返回 null');
});

test('[AF-C9] 参数：maxPixels 内存上限会把工作高度压下来（不会把整幅大图直接进内存）', async () => {
  const scene = await synthScene('multi-bg');
  const big = await sharp(scene.png).resize(1200, 900, { kernel: 'nearest' }).png().toBuffer();
  const res = await extractAutoForeground(big, { height: 512, maxPixels: 20000, subject: scene.subject });
  assert.ok(res.w * res.h <= 20000 * 1.02, `像素数必须被 maxPixels 封顶，实际 ${res.w}x${res.h}`);
  assert.ok(res.stats.photoWidth === 1200 && res.stats.photoHeight === 900, '原图尺寸必须如实记录');
});
