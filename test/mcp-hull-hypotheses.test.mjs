// Phase 17-H —— 多套骨架假设（`scaffold_generate(multiHypothesis:true)`）的二维差异图与真实 MCP 集成回归。
//
// 上半段只测 `src/mcp/hypothesis-sheet.js`（渲染器），输入是本模块自己构造的**合成掩膜**，
// 照片像素取仓库里真实的小屋平视图；它验证的是「共同裁剪 + 共同缩放 + 只画 A/B/C + 不泄露方案 id」，
// 不构成任何重建准确率证据。
//
// 下半段走真实 MCP（`createMcpServer` + 真实照片 + 真实诊断/拟合/校验），用仓库既有的
// 小屋夹具（声明尺寸 8x8x29，与夹具一致，不为凑结果改尺寸），核对：
//   · 开关声明与写盘前的冲突拒绝；未启用时回包与脚本逐字不变；
//   · 启用后至少两套候选、id 为 64 位小写十六进制、同一参数两次运行结果完全相同；
//   · 显式 `hypothesisId` 复现**另一套**模型，两套脚手架真跑出来的成品都通过物理校验（含接缝/机关审计）；
//   · 过期 id（别处的 / 本轮不存在的）被 `hypothesis-mismatch` 拒绝且不覆盖已有文件；
//   · 只有显式 `hypothesisImages:true` 且存在可见差异时才回一张可解码的对照图。

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createCanvas, loadImage } from '@napi-rs/canvas';

import { createMcpServer } from '../src/mcp/server.js';
import {
  HYPOTHESIS_SHEET_COLORS as COLORS,
  HYPOTHESIS_SHEET_METRICS as M,
  planHypothesisSheet,
  renderHypothesisSheet,
} from '../src/mcp/hypothesis-sheet.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PHOTO_FILE = 'bench/fixtures/cottage-photos/flat_0.png';
const PHOTOS = 'bench/fixtures/cottage.bench.photos.json';
const DIR = 'bench/fixtures/cottage-photos';
const DIMS = '8x8x29';
const MECHA_PHOTOS = 'bench/fixtures/mecha.bench.photos.json';
const MECHA_DIR = 'bench/fixtures/mecha-photos';
const MECHA_DIMS = '12x6x29';

const TMP = fs.mkdtempSync(path.join(ROOT, '.tmp', 'mcp-hypothesis-sheet-'));
after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 保留现场也无害 */ } });

const SERVER = createMcpServer({ rootDir: ROOT });
const request = (method, params) => SERVER.handleMessage({ jsonrpc: '2.0', id: 1, method, params });
const rel = (abs) => path.relative(ROOT, abs).replace(/\\/g, '/');
const hex64 = /^[0-9a-f]{64}$/;

async function callTool(name, args) {
  const res = await request('tools/call', { name, arguments: args });
  return {
    rpcError: res.error ?? null,
    content: res.result?.content ?? [],
    sc: res.result?.structuredContent ?? null,
  };
}
const images = (content) => content.filter((block) => block.type === 'image');

// ─────────────────────────── 渲染器（合成掩膜，不依赖同事模块）───────────────────────────

async function photoPixels(file) {
  const image = await loadImage(path.join(ROOT, file));
  const canvas = createCanvas(image.width, image.height);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(image, 0, 0);
  const { data } = ctx.getImageData(0, 0, image.width, image.height);
  return { w: image.width, h: image.height, rgba: Uint8ClampedArray.from(data) };
}

/** 一个矩形掩膜 + 可选的水平砖缝（每 20 行一条），件号/颜色都不参与，纯粹是几何。 */
function rectOption(w, h, box, { seam = false, without = null } = {}) {
  const mask = new Uint8Array(w * h);
  const edges = new Uint8Array(w * h);
  for (let y = box[1]; y <= box[3]; y++) {
    for (let x = box[0]; x <= box[2]; x++) mask[y * w + x] = 1;
  }
  if (without) {
    for (let y = without[1]; y <= without[3]; y++) {
      for (let x = without[0]; x <= without[2]; x++) mask[y * w + x] = 0;
    }
  }
  if (seam) {
    for (let y = box[1]; y <= box[3]; y += 20) {
      for (let x = box[0]; x <= box[2]; x++) edges[y * w + x] = 1;
    }
  }
  return { mask, edges };
}

async function decodePng(encoded) {
  const image = await loadImage(Buffer.from(encoded.data, 'base64'));
  const canvas = createCanvas(image.width, image.height);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(image, 0, 0);
  const { data } = ctx.getImageData(0, 0, image.width, image.height);
  return {
    width: image.width, height: image.height,
    at: (x, y) => { const i = (y * image.width + x) * 4; return [data[i], data[i + 1], data[i + 2]]; },
  };
}

const isColor = (pixel, rgb) => pixel[0] === rgb[0] && pixel[1] === rgb[1] && pixel[2] === rgb[2];

test('对照图用共同裁剪与共同缩放，A/B/C 与方案顺序对齐，且不泄露方案 id', async () => {
  const { w, h, rgba } = await photoPixels(PHOTO_FILE);
  // 三套方案的差异各在不相交的一块区域：只要面板和方案错位，下面的定位断言就会失配。
  const boxes = [[40, 50, 139, 149], [150, 50, 249, 149], [40, 160, 139, 259]];
  const options = boxes.map((box, i) => ({ id: String(i + 1).repeat(64), ...rectOption(w, h, box, { seam: true }) }));
  const preview = { photoId: 'flat_0', w, h, rgba, options };

  const plan = planHypothesisSheet(preview);
  assert.equal(plan.reason, null);
  assert.equal(plan.panels.length, 4, '必须包含一格里原图 + 每套方案一格');
  assert.deepEqual(plan.panels.map((p) => p.label), ['原图', 'A', 'B', 'C']);
  assert.deepEqual(plan.panels.slice(1).map((p) => p.index), [0, 1, 2]);

  // 共同裁剪：三块差异区域的并集必须整块落在裁剪框里。
  const diffBox = [40, 50, 249, 259];
  assert.ok(plan.crop.x <= diffBox[0] && plan.crop.y <= diffBox[1]
    && plan.crop.x + plan.crop.w >= diffBox[2] + 1 && plan.crop.y + plan.crop.h >= diffBox[3] + 1,
  '裁剪框必须盖住所有差异像素');
  // 共同缩放：所有面板同一尺寸（同一裁剪 + 同一缩放的必要条件）。
  assert.equal(new Set(plan.panels.map((p) => `${p.w}x${p.h}`)).size, 1, '所有面板必须同尺寸');

  const overlap = (a, b) => !(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y);
  for (let i = 0; i < plan.panels.length; i++) {
    const p = plan.panels[i];
    assert.ok(p.x >= 0 && p.y >= 0 && p.x + p.w <= plan.width && p.y + p.h <= plan.height, '面板必须落在画布内');
    for (let j = i + 1; j < plan.panels.length; j++) {
      assert.equal(overlap(p, plan.panels[j]), false, `面板 ${i} 与 ${j} 不得重叠`);
    }
  }

  const first = await renderHypothesisSheet(preview);
  assert.equal(first.mimeType, 'image/png');
  // 同一输入两次出图逐字节相同；只把方案 id 换掉也逐字节相同（id 绝不进图）。
  assert.equal((await renderHypothesisSheet(preview)).data, first.data, '同一参数必须出同一张图');
  const otherIds = { ...preview, options: preview.options.map((o, i) => ({ ...o, id: String(i).repeat(64) })) };
  assert.equal((await renderHypothesisSheet(otherIds)).data, first.data, '换掉方案 id 不得改变图像内容');

  const sheet = await decodePng(first);
  assert.equal(sheet.width, plan.width);
  assert.equal(sheet.height, plan.height);

  const [ref, ...rest] = plan.panels;
  const inkCount = (panel) => {
    let seam = 0, silhouette = 0;
    for (let y = panel.y; y < panel.y + panel.h; y++) {
      for (let x = panel.x; x < panel.x + panel.w; x++) {
        const pixel = sheet.at(x, y);
        if (isColor(pixel, COLORS.seam)) seam++;
        if (isColor(pixel, COLORS.silhouette)) silhouette++;
      }
    }
    return { seam, silhouette };
  };
  assert.deepEqual(inkCount(ref), { seam: 0, silhouette: 0 }, '原图格不得有任何几何线，否则就是伪差异');
  // 共同裁剪共同缩放：方案格与原图格只允许在几何线上不同，其余像素必须逐点相同。
  for (const panel of rest) {
    assert.ok(inkCount(panel).silhouette > 0, `方案 ${panel.label} 的轮廓必须真的画出来`);
    let differing = 0, notInk = 0;
    for (let y = 0; y < panel.h; y++) {
      for (let x = 0; x < panel.w; x++) {
        const a = sheet.at(ref.x + x, ref.y + y);
        const b = sheet.at(panel.x + x, panel.y + y);
        if (a[0] === b[0] && a[1] === b[1] && a[2] === b[2]) continue;
        differing++;
        if (!isColor(b, COLORS.seam) && !isColor(b, COLORS.silhouette)) notInk++;
      }
    }
    assert.ok(differing > 0, `方案 ${panel.label} 必须与原图有可见差异`);
    assert.equal(notInk, 0, `方案 ${panel.label} 与原图的差异只能来自几何线（不得有重采样造成的光晕）`);
  }

  // A/B/C 与 candidates 顺序对齐：自己那块差异的洞口边缘有轮廓，别处的洞口没有。
  const toPanel = (panel, x, y) => [
    Math.floor(panel.x + (x - plan.crop.x) * plan.scale),
    Math.floor(panel.y + (y - plan.crop.y) * plan.scale),
  ];
  const hasOutline = (panel, x, y) => {
    const [px, py] = toPanel(panel, x, y);
    return [[0, 0], [-1, 0], [1, 0], [0, -1], [0, 1]].some(([dx, dy]) => isColor(sheet.at(px + dx, py + dy), COLORS.silhouette));
  };
  for (const panel of rest) {
    const own = boxes[panel.index];
    assert.equal(hasOutline(panel, own[0] - 1, (own[1] + own[3]) / 2), true,
      `面板 ${panel.label} 必须画的是第 ${panel.index} 套方案的轮廓`);
    for (const [i, box] of boxes.entries()) {
      if (i === panel.index) continue;
      assert.equal(hasOutline(panel, box[0] - 1, (box[1] + box[3]) / 2), false,
        `面板 ${panel.label} 不得混入第 ${i} 套方案的几何`);
    }
  }
});

test('不足两套方案或没有可见差异时不出图', async () => {
  const { w, h, rgba } = await photoPixels(PHOTO_FILE);
  const same = rectOption(w, h, [60, 60, 199, 199], { seam: true });
  const single = await renderHypothesisSheet({ photoId: 'p', w, h, rgba, options: [{ id: 'a'.repeat(64), ...same }] });
  assert.equal(single, null, '只有一套方案时没有可比的差异');
  const duplicate = await renderHypothesisSheet({
    photoId: 'p', w, h, rgba,
    options: [{ id: 'a'.repeat(64), ...same }, { id: 'b'.repeat(64), mask: Uint8Array.from(same.mask), edges: Uint8Array.from(same.edges) }],
  });
  assert.equal(duplicate, null, '两套方案逐像素相同就不该出图');
  const tinyA = rectOption(w, h, [100, 100, 102, 102]);
  const tinyB = rectOption(w, h, [100, 100, 101, 101]);
  const tiny = await renderHypothesisSheet({
    photoId: 'p', w, h, rgba,
    options: [{ id: 'a'.repeat(64), ...tinyA }, { id: 'b'.repeat(64), ...tinyB }],
  });
  assert.equal(tiny, null, `差异小于 ${M.MIN_DIFF_PIXELS} 像素不值得出图`);
});

test('只有砖缝不同（掩膜逐像素相同）也要出图，细缝不被缩放抹掉', async () => {
  const { w, h, rgba } = await photoPixels(PHOTO_FILE);
  const solid = rectOption(w, h, [30, 30, 289, 289], { seam: true });
  const withExtra = { mask: solid.mask, edges: Uint8Array.from(solid.edges) };
  for (let x = 30; x < 290; x++) withExtra.edges[164 * w + x] = 1;
  const preview = {
    photoId: 'p', w, h, rgba,
    options: [{ id: 'a'.repeat(64), ...solid }, { id: 'b'.repeat(64), ...withExtra }],
  };
  const plan = planHypothesisSheet(preview);
  assert.equal(plan.reason, null, '砖缝差异同样是可见差异');
  const encoded = await renderHypothesisSheet(preview);
  assert.ok(encoded && encoded.bytes > 0);
  const sheet = await decodePng(encoded);
  const panel = plan.panels[2];
  const row = Math.round(panel.y + (164.5 - plan.crop.y) * plan.scale);
  let found = 0;
  for (let x = panel.x; x < panel.x + panel.w; x++) {
    for (let dy = -2; dy <= 2; dy++) {
      if (isColor(sheet.at(x, row + dy), COLORS.seam)) { found++; break; }
    }
  }
  // 缝横穿整个掩膜宽度；只有掩膜外的留白两段没有墨迹。
  assert.ok(found > panel.w * 0.5, `细砖缝在缩放后必须仍然可见（实测 ${found}/${panel.w} 列）`);
});

// ─────────────────────────── 真实 MCP 集成 ───────────────────────────

const BASE = { photosPath: PHOTOS, dir: DIR, dims: DIMS, partAccurate: true };
const HYP_ARGS = { ...BASE, multiHypothesis: true, outPath: rel(path.join(TMP, 'gen-hyp.mjs')) };
const SENTINEL = '// sentinel: 被拒请求不得写或覆盖 outPath\n';
// 生成脚本头注释与 model.meta.scaffold 里带生成时间（及从 outPath 派生的模型名），与生成逻辑无关：
// 比内容前先抹掉这两类信息，剩下的每一行都必须逐字相同。
const normalizeScript = (text) => text
  .replace(/^\/\/ (生成时间|模型名)\s*:.*$/gm, '')
  .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g, '<generatedAt>');
const readScript = (relative) => normalizeScript(fs.readFileSync(path.join(ROOT, relative), 'utf8'));
const sentinelOut = (name) => {
  const file = path.join(TMP, name);
  fs.writeFileSync(file, SENTINEL, 'utf8');
  return rel(file);
};
const assertUntouched = (relative, label) =>
  assert.equal(fs.readFileSync(path.join(ROOT, relative), 'utf8'), SENTINEL, `${label}：不得写或覆盖 outPath`);

// 这一轮要跑真实诊断/拟合，只跑一次，后续用例复用同一份结果。
let firstRunPromise = null;
const firstRun = () => {
  firstRunPromise ??= callTool('scaffold_generate', HYP_ARGS);
  return firstRunPromise;
};

test('MCP scaffold_generate 声明 multiHypothesis / hypothesisId / hypothesisImages，必填参数不变', async () => {
  const tool = (await request('tools/list')).result.tools.find((t) => t.name === 'scaffold_generate');
  assert.ok(tool, 'tools/list 必须包含 scaffold_generate');
  assert.equal(tool.inputSchema.properties.multiHypothesis?.type, 'boolean');
  assert.equal(tool.inputSchema.properties.hypothesisId?.type, 'string');
  assert.equal(tool.inputSchema.properties.hypothesisImages?.type, 'boolean');
  assert.deepEqual(tool.inputSchema.required, ['photosPath', 'dir', 'outPath']);
  const typed = await callTool('scaffold_generate', { ...HYP_ARGS, multiHypothesis: 'yes' });
  assert.equal(typed.rpcError?.code, -32602, '非布尔开关必须由 JSON-RPC 参数校验拒绝');
});

test('multiHypothesis 的冲突参数与非法组合在写盘前返回 hypothesis-invalid', async () => {
  const cases = [
    ['同时给 modelPath', { modelPath: 'out/does-not-exist-hyp.json' }],
    ['同时开 structureSearch', { structureSearch: true }],
    ['同时给 observationsPath', { observationsPath: 'out/does-not-exist-hyp.obs.json' }],
    ['同时开 localSearch', { localSearch: true }],
    ['同时给 bomPath', { bomPath: 'out/does-not-exist-hyp.bom.json' }],
    ['同时开 l4', { l4: true }],
    ['同时开 noVisualHull', { noVisualHull: true }],
    ['缺显式 dims', { dims: undefined }],
    ['缺 partAccurate', { partAccurate: undefined }],
    ['只给 hypothesisId 不给 multiHypothesis', { multiHypothesis: undefined, hypothesisId: 'a'.repeat(64) }],
    ['只给 hypothesisImages 不给 multiHypothesis', { multiHypothesis: undefined, hypothesisImages: true }],
  ];
  for (const [index, [label, patch]] of cases.entries()) {
    const outPath = sentinelOut(`gate-${index}.mjs`);
    const res = await callTool('scaffold_generate', { ...HYP_ARGS, outPath, ...patch });
    assert.equal(res.rpcError, null, `${label}：类型正确的输入不得走 JSON-RPC 错误`);
    assert.equal(res.sc?.ok, false, `${label}：必须报告失败`);
    assert.equal(res.sc?.code, 'hypothesis-invalid', `${label}：原因码应为 hypothesis-invalid（${JSON.stringify(res.sc?.error)}）`);
    assertUntouched(outPath, label);
  }
});

test('未启用 multiHypothesis 时回包与生成脚本逐字不变', async () => {
  const outPath = rel(path.join(TMP, 'gen-off.mjs'));
  const plain = await callTool('scaffold_generate', { ...BASE, outPath });
  assert.equal(plain.rpcError, null);
  assert.equal(plain.sc.ok, true, JSON.stringify(plain.sc?.error));
  assert.equal(plain.sc.partAccurate?.hypotheses, undefined, '未启用时不得新增 hypotheses 字段');
  assert.equal(images(plain.content).length, 0, '未启用时不得回图');
  const code = readScript(outPath);

  const explicitOff = await callTool('scaffold_generate', { ...BASE, outPath, multiHypothesis: false });
  assert.equal(explicitOff.sc.ok, true);
  assert.equal(explicitOff.sc.partAccurate?.hypotheses, undefined, 'multiHypothesis:false 与缺省必须一致');
  assert.equal(readScript(outPath), code, 'multiHypothesis:false 的脚本必须与缺省路径逐字相同（除头部时间/模型名）');
});

function assertCandidate(candidate, label) {
  assert.match(candidate?.id, hex64, `${label}：id 必须是 64 位小写十六进制内容摘要`);
  assert.notEqual(candidate.source, undefined, `${label}：必须标明来源`);
  assert.ok(Number.isInteger(candidate.parts) && candidate.parts > 0, `${label}：parts 必须是正整数`);
  assert.ok(Number.isFinite(candidate.score) && candidate.score >= 0 && candidate.score <= 1, `${label}：score 必须落在 0..1`);
  assert.ok(Array.isArray(candidate.views) && candidate.views.length >= 1, `${label}：必须带逐视角评分`);
  for (const view of candidate.views) {
    assert.equal(typeof view.photoId, 'string');
    for (const key of ['iou', 'edge', 'score']) {
      const value = view[key];
      assert.ok(Number.isFinite(value) && value >= 0 && value <= 1, `${label}：views[].${key} 必须落在 0..1（实测 ${value}）`);
    }
  }
}

test('启用后给出至少两套不同候选，摘要自洽且内部预览不进 JSON', async () => {
  const { rpcError, content, sc } = await firstRun();
  assert.equal(rpcError, null);
  assert.equal(sc.ok, true, `${sc.code ?? ''} ${sc.error ?? ''}`);
  const summary = sc.partAccurate?.hypotheses;
  assert.ok(summary, 'partAccurate.hypotheses 必须存在');

  assert.match(summary.baselineId, hex64);
  assert.match(summary.selectedId, hex64);
  assert.ok(['baseline', 'auto', 'explicit'].includes(summary.selection), `selection 非法：${summary.selection}`);
  assert.ok(Number.isInteger(summary.tried) && summary.tried >= 1);
  assert.ok(Array.isArray(summary.candidates) && summary.candidates.length >= 2 && summary.candidates.length <= 3,
    `必须保留 2~3 套候选（实测 ${summary.candidates?.length}）`);
  const ids = summary.candidates.map((c) => c.id);
  assert.equal(new Set(ids).size, ids.length, '候选 id 必须互不相同（重复方案要先按内容摘要排除）');
  summary.candidates.forEach((candidate, i) => assertCandidate(candidate, `第 ${i + 1} 套候选`));
  assert.ok(ids.includes(summary.baselineId), 'baselineId 必须在本轮保留的候选里');
  assert.ok(ids.includes(summary.selectedId), 'selectedId 必须在本轮保留的候选里');
  if (summary.selection === 'baseline') assert.equal(summary.selectedId, summary.baselineId, '选基线时两个 id 必须相同');
  assert.ok(summary.rejected && typeof summary.rejected === 'object', 'rejected 必须按原因计数');
  for (const [reason, count] of Object.entries(summary.rejected)) {
    assert.ok(Number.isInteger(count) && count >= 0, `rejected.${reason} 必须是整数计数`);
  }
  // 内部预览（原照片像素 + 掩膜）绝不进 JSON。
  assert.equal(sc.partAccurate.hypothesisPreview, undefined);
  assert.equal(Object.keys(sc.partAccurate).some((key) => /preview/i.test(key)), false,
    '掩膜/预览属于内部数据，不得出现在回包的 partAccurate 里');
  assert.equal(images(content).length, 0, 'hypothesisImages 默认 false，不得出图');
});

test('同一参数两次运行的摘要与生成脚本完全相同', async () => {
  const first = await firstRun();
  const again = await callTool('scaffold_generate', HYP_ARGS);
  assert.equal(again.rpcError, null);
  assert.deepEqual(again.sc, first.sc, '同一参数的两次运行必须给出同一份摘要与同一个产物');
});

test('显式 hypothesisId 复现另一套模型，两套成品都通过真实物理校验', async () => {
  const { sc } = await firstRun();
  const summary = sc.partAccurate.hypotheses;
  const other = summary.candidates.find((candidate) => candidate.id !== summary.baselineId);
  assert.ok(other, '必须存在与基线不同的第二套候选，才能验证「选另一套」');
  assert.notEqual(summary.selection, 'explicit', '未传 hypothesisId 时不得报告 explicit');

  const outOther = rel(path.join(TMP, 'gen-hyp-other.mjs'));
  const explicit = await callTool('scaffold_generate', { ...HYP_ARGS, outPath: outOther, hypothesisId: other.id });
  assert.equal(explicit.rpcError, null);
  assert.equal(explicit.sc.ok, true, `${explicit.sc.code ?? ''} ${explicit.sc.error ?? ''}`);
  const explicitSummary = explicit.sc.partAccurate?.hypotheses;
  assert.equal(explicitSummary.selection, 'explicit');
  assert.equal(explicitSummary.selectedId, other.id, '显式 id 必须真的落成选中的那一套');
  assert.deepEqual(explicitSummary.candidates.map((c) => c.id), summary.candidates.map((c) => c.id),
    '显式选择不得改变本轮候选集合与顺序');

  const baseScript = readScript(HYP_ARGS.outPath);
  const otherScript = readScript(outOther);
  assert.notEqual(otherScript, baseScript, '选另一套必须生成另一份脚手架（不只是换个文件名）');

  const models = [];
  for (const { label, out } of [{ label: '基线方案', out: HYP_ARGS.outPath }, { label: '显式选中的另一套', out: outOther }]) {
    const run = spawnSync(process.execPath, [path.join(ROOT, out)], { cwd: ROOT, encoding: 'utf8', windowsHide: true });
    assert.equal(run.status, 0, `脚手架（${label}）必须能直接运行：${run.stderr || run.stdout}`);
    const modelPath = out.replace(/[.]mjs$/, '.brick.json');
    const model = JSON.parse(fs.readFileSync(path.join(ROOT, modelPath), 'utf8'));
    assert.ok(Array.isArray(model.parts) && model.parts.length > 0);
    const validation = await callTool('model_validate', { modelPath, seamAudit: true, motionAudit: true });
    assert.equal(validation.sc.ok, true, `${label} 方案必须通过物理校验：${JSON.stringify(validation.sc.errors?.slice(0, 3))}`);
    assert.deepEqual(validation.sc.errors, [], `${label} 方案的物理校验不得有错误`);
    models.push({ label, model });
  }
  const signature = (model) => model.parts.map((p) => `${p.part}@${(p.at || []).join(',')}`).sort().join('|');
  assert.notEqual(signature(models[1].model), signature(models[0].model),
    '两套方案必须是不同的骨架（件号+落位不一致），不是同一模型换个 id');
});

test('过期 hypothesisId 被 hypothesis-mismatch 拒绝且不覆盖已有文件', async () => {
  const { sc } = await firstRun();
  const known = new Set(sc.partAccurate.hypotheses.candidates.map((c) => c.id));
  const stale = '0'.repeat(64);
  assert.equal(known.has(stale), false);
  const outPath = sentinelOut('gen-stale.mjs');
  const modelOut = rel(path.join(TMP, 'gen-stale.brick.json'));
  assert.equal(fs.existsSync(path.join(ROOT, modelOut)), false);
  const res = await callTool('scaffold_generate', {
    ...HYP_ARGS, outPath, modelOutPath: modelOut, hypothesisId: stale,
  });
  assert.equal(res.rpcError, null);
  assert.equal(res.sc.ok, false, '本轮不存在的 id 必须被拒绝');
  assert.equal(res.sc.code, 'hypothesis-mismatch', `原因码应为 hypothesis-mismatch（${JSON.stringify(res.sc.error)}）`);
  assert.equal(res.sc.file, undefined, '被拒回包不得带产物路径');
  assertUntouched(outPath, '过期 id');
  assert.equal(fs.existsSync(path.join(ROOT, modelOut)), false, '被拒请求不得创建模型文件');
});

test('另一尺寸夹具（12x6x29）的 id 不能用于小屋，且两套夹具各自给出真实候选', async () => {
  const mecha = await callTool('scaffold_generate', {
    photosPath: MECHA_PHOTOS, dir: MECHA_DIR, dims: MECHA_DIMS, partAccurate: true, multiHypothesis: true,
    outPath: rel(path.join(TMP, 'gen-mecha.mjs')),
  });
  assert.equal(mecha.rpcError, null);
  assert.equal(mecha.sc.ok, true, `${mecha.sc.code ?? ''} ${mecha.sc.error ?? ''}`);
  const mechaSummary = mecha.sc.partAccurate.hypotheses;
  mechaSummary.candidates.forEach((candidate, i) => assertCandidate(candidate, `机甲第 ${i + 1} 套候选`));
  assert.equal(mecha.sc.visualHull?.dims?.xStuds, 12);
  assert.equal(mecha.sc.visualHull?.dims?.zStuds, 6);
  assert.equal(mecha.sc.visualHull?.dims?.yPlates, 29);

  const outPath = sentinelOut('gen-cross.mjs');
  const cross = await callTool('scaffold_generate', { ...HYP_ARGS, outPath, hypothesisId: mechaSummary.baselineId });
  assert.equal(cross.rpcError, null);
  assert.equal(cross.sc.ok, false, '别处（另一个模型）的 id 属于过期 id');
  assert.equal(cross.sc.code, 'hypothesis-mismatch', `原因码应为 hypothesis-mismatch（${JSON.stringify(cross.sc.error)}）`);
  assertUntouched(outPath, '跨模型 id');
});

test('只有显式 hypothesisImages:true 才回一张可解码的对照图', async () => {
  // 与首次运行同一个 outPath：除头部时间外，生成脚本必须完全相同，回图不得改变产物。
  const outPath = HYP_ARGS.outPath;
  const first = (await firstRun()).sc.partAccurate.hypotheses;
  const before = readScript(outPath);
  const res = await callTool('scaffold_generate', { ...HYP_ARGS, hypothesisImages: true });
  assert.equal(res.rpcError, null);
  assert.equal(res.sc.ok, true, `${res.sc.code ?? ''} ${res.sc.error ?? ''}`);
  const blocks = images(res.content);
  assert.equal(blocks.length, 1, `有可见差异时应恰好回一张对照图（实测 ${blocks.length}）`);
  assert.match(blocks[0].mimeType, /^image\//);
  const sheet = await decodePng(blocks[0]);
  assert.ok(sheet.width > 0 && sheet.height > 0);
  assert.ok(sheet.width <= M.WIDTH, `对照图宽度不得超过版式宽度 ${M.WIDTH}（实测 ${sheet.width}）`);
  // 回图不得改变候选集合与产物。
  const summary = res.sc.partAccurate.hypotheses;
  assert.deepEqual(summary.candidates.map((c) => c.id), first.candidates.map((c) => c.id),
    '出图开关只影响回图，不得改变候选集合');
  assert.equal(readScript(outPath), before, '出图开关不得改变生成的脚手架主体');
});
