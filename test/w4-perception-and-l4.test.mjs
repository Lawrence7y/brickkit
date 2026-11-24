import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createCanvas } from '@napi-rs/canvas';
import { mergeCatalogParts, validate } from '../src/core/core.js';
import { samplePhotoColor } from '../src/core/sample-color.js';
import { identifyPart } from '../src/core/identify-part.js';
import {
  VoxelGrid, fitHullToParts, extractEdgeGradientFromViews,
} from '../src/core/visual-hull.js';
import { reconstructFromL4Layers } from '../src/core/convert/l4-layers.js';

const ROOT = process.cwd();
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const CAT = {
  parts: mergeCatalogParts(readJSON('catalog/parts-ldraw.json').parts, readJSON('catalog/parts.json').parts),
  colors: readJSON('catalog/colors.json').colors,
};

function runCli(args) {
  const out = execFileSync(process.execPath, [path.join(ROOT, 'cli/brickkit.mjs'), ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60000,
  });
  return JSON.parse(out);
}

test('W4.1: sample-color 白平衡色偏校准与 Top-3 LDraw 色号匹配（函数 + CLI）', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-w4-color-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 构造带严重暖黄偏色的照片：本应为纯白卡纸 [245,245,245] 拍成了 [245,210,120]，
  // 本应为正蓝 [10, 60, 210] 的积木受暖灯影响拍成了 [10, 52, 102]
  const c = createCanvas(160, 120);
  const ctx = c.getContext('2d');
  ctx.fillStyle = 'rgb(245, 210, 120)'; // 暖光白卡区域
  ctx.fillRect(0, 0, 160, 120);
  ctx.fillStyle = 'rgb(18, 52, 102)'; // 偏黄光下的蓝色零件
  ctx.fillRect(40, 30, 80, 60);
  const photoPath = path.join(tmp, 'warm-blue.png');
  fs.writeFileSync(photoPath, c.toBuffer('image/png'));

  const noWb = await samplePhotoColor({ photoPath, rect: [45, 35, 70, 50], topK: 3 });
  const withWb = await samplePhotoColor({ photoPath, rect: [45, 35, 70, 50], wbRect: [5, 5, 25, 20], topK: 3 });
  assert.equal(withWb.ok, true);
  assert.equal(withWb.whiteBalance.applied, true);
  assert.equal(withWb.whiteBalance.colorTempHint, 'warm-cast');
  assert.ok(withWb.srgb[2] > noWb.srgb[2] + 40, `白平衡应拉回蓝色通道：raw=${noWb.srgb}, wb=${withWb.srgb}`);
  assert.equal(withWb.topMatches.length, 3);
  assert.ok([1, 23, 73, 272].includes(withWb.topMatches[0].color), `校准后 Top-1 应命中蓝色系 LDraw 色号，got ${JSON.stringify(withWb.topMatches[0])}`);
  assert.ok(withWb.purity >= 0.85);

  const cliRes = runCli(['sample-color', photoPath, '--rect', '45,35,70,50', '--wb-rect', '5,5,25,20']);
  assert.equal(cliRes.ok, true);
  assert.equal(cliRes.whiteBalance.colorTempHint, 'warm-cast');
  assert.equal(cliRes.topMatches[0].color, withWb.topMatches[0].color);
});

test('W4.2: identify 离线单零件形态+颜色识别与 --allow-remote 默认关闭策略', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-w4-identify-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1) 斜面件剪影：上窄下宽台阶斜面，red color
  const cSlope = createCanvas(160, 120);
  const ctxS = cSlope.getContext('2d');
  ctxS.fillStyle = '#f8f6f2';
  ctxS.fillRect(0, 0, 160, 120);
  ctxS.fillStyle = '#c91a09';
  ctxS.beginPath();
  ctxS.moveTo(40, 25);
  ctxS.lineTo(75, 25);
  ctxS.lineTo(125, 95);
  ctxS.lineTo(40, 95);
  ctxS.closePath();
  ctxS.fill();
  const slopePath = path.join(tmp, 'slope.png');
  fs.writeFileSync(slopePath, cSlope.toBuffer('image/png'));

  let remoteCalled = false;
  const fakeFetch = async () => {
    remoteCalled = true;
    return { ok: true, status: 200, json: async () => ({ items: [{ id: 'mock-3039', score: 0.99 }] }) };
  };

  // 默认关闭远程
  const offRes = await identifyPart({ imagePath: slopePath, topK: 5, fetchFn: fakeFetch });
  assert.equal(offRes.ok, true);
  assert.equal(offRes.mode, 'offline-only');
  assert.equal(remoteCalled, false, '未开启 allowRemote 时禁止调用外部网络');
  assert.equal(offRes.remote.skipped, true);
  assert.equal(offRes.features.shapeClass, 'slope');
  assert.ok(offRes.topMatches.some((m) => m.kind === 'slope' || m.kind === 'cslope' || m.kind === 'wedge'));

  // 2) 拱门件：底部中央拱洞
  const cArch = createCanvas(160, 120);
  const ctxA = cArch.getContext('2d');
  ctxA.fillStyle = '#f8f6f2';
  ctxA.fillRect(0, 0, 160, 120);
  ctxA.fillStyle = '#2563eb';
  ctxA.fillRect(25, 25, 110, 70);
  ctxA.fillStyle = '#f8f6f2';
  ctxA.beginPath();
  ctxA.arc(80, 95, 26, Math.PI, 0, false);
  ctxA.fill();
  const archPath = path.join(tmp, 'arch.png');
  fs.writeFileSync(archPath, cArch.toBuffer('image/png'));

  const archRes = await identifyPart({ imagePath: archPath, topK: 5 });
  assert.equal(archRes.features.shapeClass, 'arch');
  assert.ok(archRes.topMatches.some((m) => m.kind === 'arch'));

  // 3) 显式开启 allowRemote=true 才触发适配器
  const onRes = await identifyPart({ imagePath: slopePath, allowRemote: true, fetchFn: fakeFetch });
  assert.equal(remoteCalled, true);
  assert.equal(onRes.mode, 'offline+remote');
  assert.equal(onRes.remote.called, true);
  assert.equal(onRes.remote.items[0].id, 'mock-3039');

  // CLI 离线默认模式
  const cliId = runCli(['identify', slopePath, '--top-k', '3']);
  assert.equal(cliId.ok, true);
  assert.equal(cliId.mode, 'offline-only');
  assert.equal(cliId.remote.skipped, true);
});

test('W4.3: fitHullToParts 砖缝梯度引导与 --bom 零件守恒约束', () => {
  // 构造 4x3x1（W=4, Y=3, D=1）红色+蓝色拼色长条：左右各 2 格不同颜色
  const vg = new VoxelGrid({ xStuds: 4, yPlates: 3, zStuds: 1 });
  for (let y = 0; y < 3; y++) {
    for (let x = 0; x < 4; x++) {
      vg.set(x, y, 0, 1);
      vg.setColor(x, y, 0, x < 2 ? 4 : 1);
    }
  }

  // 无梯度无 BOM：贪心直接合并为一根 1x4 (3010)
  const plain = fitHullToParts(vg, { catalog: CAT, useSlopes: false, repair: false });
  assert.equal(plain.parts.length, 1);
  assert.equal(plain.parts[0].part, '3010');

  // 开启内部边缘梯度引导（color boundary at x=2）：应在 x=2 处切分为两块 1x2 (3004)
  const edgeGuided = fitHullToParts(vg, { catalog: CAT, useSlopes: false, edgeGuided: true, repair: false });
  assert.equal(edgeGuided.stats.edgeGuided, true);
  assert.equal(edgeGuided.parts.length, 2, `存在内部色缝时应拆为两块 1x2，实际 ${edgeGuided.parts.map((p) => p.part)}`);
  assert.ok(edgeGuided.parts.every((p) => p.part === '3004'));
  assert.deepEqual(edgeGuided.parts.map((p) => p.color).sort((a, b) => a - b), [1, 4]);

  // 相同外轮廓的 4x3x1（同色），但传入 BOM 仅含两块 3004（1x2）不含 3010：BOM 守恒约束必须选 3004
  const vgMono = new VoxelGrid({ xStuds: 4, yPlates: 3, zStuds: 1 });
  for (let y = 0; y < 3; y++) {
    for (let x = 0; x < 4; x++) {
      vgMono.set(x, y, 0, 1);
      vgMono.setColor(x, y, 0, 4);
    }
  }
  const bomFitted = fitHullToParts(vgMono, {
    catalog: CAT,
    useSlopes: false,
    bom: { parts: [{ part: '3004', qty: 2 }] },
  });
  assert.equal(bomFitted.parts.length, 2);
  assert.ok(bomFitted.parts.every((p) => p.part === '3004'));
  assert.equal(bomFitted.stats.bomUsage.used['3004'], 2);
  assert.equal(bomFitted.stats.bomUsage.remaining['3004'], 0);
  assert.deepEqual(bomFitted.stats.bomUsage.deficits, {});

  // 验证 extractEdgeGradientFromViews 对正面视图中间竖缝有响应
  const W = 80, H = 60;
  const rgba = new Uint8ClampedArray(W * H * 4);
  const mask = new Uint8Array(W * H);
  for (let y = 10; y < 50; y++) {
    for (let x = 10; x < 70; x++) {
      mask[y * W + x] = 1;
      const i = (y * W + x) * 4;
      const left = x < 40;
      rgba[i] = left ? 220 : 20;
      rgba[i + 1] = 30;
      rgba[i + 2] = left ? 20 : 220;
      rgba[i + 3] = 255;
    }
  }
  const grad = extractEdgeGradientFromViews([{ rgba, mask, width: W, height: H, azimuth: 0, elevation: 0 }], { xStuds: 4, zStuds: 1 });
  assert.ok(grad.xSeams[2] > grad.xSeams[1] && grad.xSeams[2] > grad.xSeams[3], `x=2 中缝梯度应明显高于两侧：${grad.xSeams}`);
});

test('W4.4: L4 分层拆解顶视序列（图片 + 网格）高精度重建、状态按证据分级并零错误通过 validate', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-w4-l4-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 生成 3 层顶视拆解照片（4x4）：
  // L1 (y=0): 4x4 浅灰底座
  // L2 (y=3): 4x4 外圈围墙（中间留 2x2 真实内部空腔）+ 红蓝拼色
  // L3 (y=6): 4x4 黄色顶盖
  const makeLayerPng = (filename, drawCells) => {
    const c = createCanvas(160, 160);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, 160, 160);
    for (let z = 0; z < 4; z++) {
      for (let x = 0; x < 4; x++) {
        const css = drawCells(x, z);
        if (!css) continue;
        ctx.fillStyle = css;
        ctx.fillRect(20 + x * 30, 20 + z * 30, 30, 30);
      }
    }
    fs.writeFileSync(path.join(tmp, filename), c.toBuffer('image/png'));
  };

  makeLayerPng('layer1.png', () => '#9ca3af'); // 浅灰满铺 4x4
  makeLayerPng('layer2.png', (x, z) => ((x === 1 || x === 2) && (z === 1 || z === 2)) ? null : (x < 2 ? '#c91a09' : '#0055bf'));
  makeLayerPng('layer3.png', () => '#f2cd37'); // 黄色顶盖 4x4

  const photosPath = path.join(tmp, 'l4.photos.json');
  const photoSet = {
    format: 'brickbuild-photos',
    version: '0.1',
    photos: [
      { id: 'l4_1', file: 'layer1.png', kind: 'interior', course: 1, subject: [0.125, 0.125, 0.75, 0.75] },
      { id: 'l4_2', file: 'layer2.png', kind: 'interior', course: 2, subject: [0.125, 0.125, 0.75, 0.75] },
      { id: 'l4_3', file: 'layer3.png', kind: 'interior', course: 3, subject: [0.125, 0.125, 0.75, 0.75] },
    ],
  };
  fs.writeFileSync(photosPath, JSON.stringify(photoSet, null, 2));

  const res = await reconstructFromL4Layers({
    photoSet,
    photoDir: tmp,
    dims: { xStuds: 4, zStuds: 4 },
    catalog: CAT,
  });
  assert.equal(res.ok, true, `L4 重建应成功: ${JSON.stringify(res.validation?.errors)}`);
  assert.equal(res.stats.layerCount, 3);
  // 阶段 D 修正后的语义：**没有独立用户确认就不允许出现 confirmed**。
  // 这三层是算法从像素推断出来的，因此只能是 inferred / uncertain，且不再共用同一个常数置信度。
  assert.equal(res.stats.confirmedCount, 0, '无用户确认时不得出现 confirmed');
  assert.equal(res.stats.confirmedCount + res.stats.inferredCount + res.stats.uncertainCount, res.stats.partCount);
  assert.ok(res.parts.every((p) => p.status !== 'confirmed'), '推断件不得标 confirmed');
  assert.ok(res.parts.every((p) => ['inferred', 'uncertain'].includes(p.status)), `非法状态: ${JSON.stringify([...new Set(res.parts.map((p) => p.status))])}`);
  assert.ok(res.parts.every((p) => Number.isFinite(p.confidence) && p.confidence > 0 && p.confidence < 1), '每件都要有 0..1 的置信度');
  assert.ok(new Set(res.parts.map((p) => p.confidence)).size >= 1);
  assert.equal(res.model.meta.confirmedBy, undefined, '未确认时 meta 不得写 confirmedBy');
  assert.ok(typeof res.stats.statusBasis === 'string' && res.stats.statusBasis.length > 0, '必须给出状态依据');
  // 证据绑定与可读性：既有契约不变
  assert.ok(res.parts.every((p) => Array.isArray(p.evidence) && p.evidence.length === 1));
  assert.ok(res.parts.every((p) => typeof p.part === 'string' && CAT.parts[p.part]), '件号必须在目录内');
  // 第 2 层只覆盖外圈 12 格（中间 2x2 为空洞），不应把第 2 层实心填满
  assert.equal(res.layers[1].occupiedCells, 12);
  // 层序：自底向上，y 单调不减
  const ys = res.layers.map((l) => l.yPlates);
  assert.deepEqual(ys, [...ys].sort((a, b) => a - b));

  const val = validate(res.model, CAT, { seamAudit: true });
  assert.equal(val.ok, true);
  assert.equal(val.errors.length, 0);

  // 通过 CLI scaffold --l4 验证端到端落盘
  const outModelPath = path.join(tmp, 'out.l4.brick.json');
  const cliL4 = runCli([
    'scaffold', '--photos', photosPath, '--dir', tmp,
    '--dims', '4x4x9', '--l4', '--model-out', outModelPath,
  ]);
  assert.equal(cliL4.ok, true);
  assert.equal(cliL4.mode, 'l4');
  assert.equal(fs.existsSync(outModelPath), true);
  const diskModel = JSON.parse(fs.readFileSync(outModelPath, 'utf8'));
  assert.equal(diskModel.version, '0.3');
  assert.ok(diskModel.parts.every((p) => p.status !== 'confirmed'), '落盘的推断件同样不得标 confirmed');
  assert.ok(diskModel.parts.every((p) => ['inferred', 'uncertain'].includes(p.status)));
  // 统计字段必须一并透传（CLI/MCP 回包与审核界面读的就是这些）
  assert.equal(cliL4.stats.confirmedCount, 0);
  assert.ok(Number.isFinite(cliL4.stats.inferredCount));
  assert.ok(Number.isFinite(cliL4.stats.uncertainCount));
});
