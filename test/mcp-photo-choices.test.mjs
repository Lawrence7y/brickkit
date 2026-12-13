import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { createMcpServer } from '../src/mcp/server.js';
import { renderChoiceSheets } from '../src/mcp/choice-sheet.js';
import { gateScaffoldObservations } from '../src/mcp/scaffold-observations.js';
import { parseDimsOverride } from '../src/core/convert/scale-gate.js';

const rootDir = fileURLToPath(new URL('../', import.meta.url));
const server = createMcpServer({ rootDir });
const source = {
  photosPath: 'bench/fixtures/cottage.bench.photos.json',
  dir: 'bench/fixtures/cottage-photos', dims: '8x8x29', maxTasks: 2,
};
const photos = JSON.parse(fs.readFileSync(path.join(rootDir, source.photosPath), 'utf8'));
const request = (method, params) => server.handleMessage({ jsonrpc: '2.0', id: 1, method, params });
const call = (args) => request('tools/call', { name: 'photo_choices', arguments: args });

async function choices(args) {
  const { error, result } = await call(args);
  assert.equal(error, undefined, error?.message);
  const images = result.content.filter((block) => block.type === 'image');
  if (args.answers || args.includeImages === false) assert.equal(images.length, 0);
  return { ...result.structuredContent, images };
}

test('reconstruct-from-photos 只在指定 choiceDims 且未提供 observationsPath 时出题', async () => {
  const name = 'reconstruct-from-photos';
  const prompt = (await request('prompts/list')).result.prompts.find((p) => p.name === name);
  assert.equal(prompt.arguments.find((arg) => arg.name === 'choiceDims')?.required, false);
  const get = (extra) => request('prompts/get', { name, arguments: { photosDir: source.dir, modelName: 'demo', ...extra } });
  const text = async (extra) => (await get(extra)).result.messages[0].content.text;
  assert.doesNotMatch(await text({}), /photo_choices/);
  const choiceDims = source.dims;
  const observationsPath = 'out/existing.observations.json';
  const existing = await text({ observationsPath });
  assert.ok(existing.includes(observationsPath));
  assert.equal(await text({ observationsPath, choiceDims }), existing);
  const instructions = await text({ choiceDims });
  assert.match(instructions, /photo_choices.*8x8x29.*photo_choices.*setId.*answers.*observations.*scaffold_generate.*8x8x29.*partAccurate: true/s);
  assert.equal((await get({ choiceDims: '8x8' })).error.code, -32602);
});

test('photo_choices 声明必填参数，拒绝缺失尺寸、非法尺寸和越界题数', async () => {
  const tool = (await request('tools/list')).result.tools.find((t) => t.name === 'photo_choices');
  assert.ok(tool, 'tools/list 缺少 photo_choices');
  assert.deepEqual([...tool.inputSchema.required].sort(), ['dims', 'dir', 'photosPath']);
  assert.equal((await call({ dir: source.dir, photosPath: source.photosPath })).error.code, -32602);
  for (const invalid of [{ dims: '8x8' }, { maxTasks: 0 }, { maxTasks: 13 }]) {
    const rejected = await choices({ ...source, includeImages: false, ...invalid });
    assert.equal(rejected.ok, false);
    assert.ok(rejected.error && rejected.code);
  }
});

function markerPixels(image, x, y, w, h) {
  const ctx = createCanvas(image.width, image.height).getContext('2d');
  ctx.drawImage(image, 0, 0);
  const { data } = ctx.getImageData(x, y, w, h);
  let count = 0;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i] === 255 && data[i + 1] === 226 && data[i + 2] === 64) count++;
  }
  return count;
}

test('choice sheets position corners within tall and wide letterboxes and omit them without a target', async () => {
  const files = new Map([['p', path.join(rootDir, source.dir, 'flat_90.png')]]);
  const views = [
    { photoId: 'p', rectNorm: [0.25, 0.125, 0.25, 0.5], targetRectNorm: [0.3125, 0.25, 0.125, 0.25] },
    { photoId: 'p', rectNorm: [0.125, 0.4375, 0.75, 0.125], targetRectNorm: [0.25, 0.46875, 0.375, 0.0625] },
  ];
  const options = [{ id: '?' }];
  const [marked, plain] = await renderChoiceSheets([
    { taskId: 'Q1', views, options },
    { taskId: 'Q2', views: views.map(({ photoId, rectNorm }) => ({ photoId, rectNorm })), options },
  ], files, {});
  const image = await loadImage(Buffer.from(marked.data, 'base64'));
  // The square source fills 96×192 and 360×60 respectively inside two 360×192 slots.
  for (const [x, y, w, h] of [[164, 112, 48, 96], [436, 145, 180, 30]]) {
    for (const cx of [x, x + w]) for (const cy of [y, y + h]) {
      assert.ok(markerPixels(image, cx - 5, cy - 5, 10, 10) > 5);
    }
    assert.equal(markerPixels(image, x, y, w, h), 0, 'marker must stay outside the target itself');
  }
  const fallback = await loadImage(Buffer.from(plain.data, 'base64'));
  assert.equal(markerPixels(fallback, 0, 64, fallback.width, 192), 0);
});

test('photo_choices 用小屋合成图出二维题，答案编译为 v2 表面先验，跳过和拒绝均不写盘', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-choices-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const dir = path.join(tmp, 'photos');
  fs.cpSync(path.join(rootDir, source.dir), dir, { recursive: true });
  const args = { ...source, dir };
  const quiz = await choices(args);
  assert.equal(quiz.ok, true, quiz.error);
  assert.equal(quiz.dims, source.dims);
  assert.ok(Array.isArray(quiz.warnings));
  assert.equal(quiz.format, 'brickkit-photo-choices');
  assert.equal(quiz.version, '3.0');
  const { setId, tasks, images } = quiz;
  assert.ok(setId && tasks.length > 0 && tasks.length <= source.maxTasks);
  assert.equal(images.length, tasks.length);
  assert.doesNotMatch(JSON.stringify(quiz), /"(?:region|targetRectNorm)":/);
  for (const [i, task] of tasks.entries()) {
    assert.deepEqual(Object.keys(task).sort(), ['options', 'taskId', 'views']);
    assert.ok(task.views.length >= 1 && task.views.length <= 3);
    for (const { photoId, rectNorm: [x, y, w, h] } of task.views) {
      assert.ok(photos.photos.some((p) => p.id === photoId));
      assert.ok(x >= 0 && y >= 0 && w > 0 && h > 0 && x + w <= 1.000001 && y + h <= 1.000001);
    }
    assert.ok([4, 5].includes(task.options.length));
    assert.equal(task.options.at(-1).id, '?');
    assert.equal(images[i].mimeType, 'image/png');
    const png = Buffer.from(images[i].data, 'base64');
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    const image = await loadImage(png);
    assert.ok(image.width > 1 && image.height > 1);
    assert.ok(markerPixels(image, 0, 64, image.width, 192) > 40 * task.views.length);
  }

  const outPath = path.join(tmp, 'result.json');
  const skip = tasks.map(({ taskId }) => ({ taskId, optionId: '?' }));
  const empty = await choices({ ...args, setId, answers: skip, outPath });
  assert.equal(empty.ok, true, empty.error);
  assert.equal(empty.observations, null);
  assert.deepEqual(empty.skipped, tasks.map((task) => task.taskId));
  assert.equal(fs.existsSync(outPath), false);

  const [first] = tasks;
  const answers = [{ taskId: first.taskId, optionId: first.options[0].id }, ...skip.slice(1)];
  const submission = { ...args, setId, answers, outPath };
  const accepted = await choices(submission);
  assert.equal(accepted.ok, true, accepted.error);
  assert.equal(accepted.setId, setId);
  const saved = fs.readFileSync(outPath, 'utf8');
  assert.deepEqual(JSON.parse(saved), accepted.observations);
  const [surface] = accepted.observations.surfaces;
  assert.equal(surface.kind, first.options[0].kind);
  assert.equal(surface.confidence, 0.7);
  assert.ok(surface.evidence.length && surface.evidence.every((id) => first.views.some((v) => v.photoId === id)));
  // 复用 scaffold_generate 的实际校验与编译入口，完整拟合另见 mcp-scaffold-observations.test.mjs。
  const gate = gateScaffoldObservations({ partAccurate: true, observations: accepted.observations }, photos,
    { dims: parseDimsOverride(source.dims) });
  assert.equal(gate.ok, true, gate.error);
  assert.equal(gate.report.version, 2);
  assert.equal(gate.report.priors.surfaceHints, 1);
  assert.deepEqual(gate.report.sections, { surfaces: 1, cavities: 0, assemblies: 0, inventory: 0 });

  fs.writeFileSync(outPath, 'keep');
  const invalid = await choices({ ...submission, answers: [{ taskId: first.taskId, optionId: 'unknown' }] });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.code, 'choice-answer-invalid', invalid.error);
  assert.equal(fs.readFileSync(outPath, 'utf8'), 'keep');

  // 沿用同一路径和清单 SHA-256，仅改副本的一个背景像素，旧答案应失效。
  const file = path.join(dir, photos.photos.find((p) => p.id === first.views[0].photoId).file);
  const image = await loadImage(file);
  const canvas = createCanvas(image.width, image.height);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(image, 0, 0);
  ctx.fillStyle = '#ededed';
  ctx.fillRect(0, 0, 1, 1);
  fs.writeFileSync(file, canvas.toBuffer('image/png'));
  const stale = await choices(submission);
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'choice-set-mismatch', stale.error);
  assert.equal(fs.readFileSync(outPath, 'utf8'), 'keep');
});
