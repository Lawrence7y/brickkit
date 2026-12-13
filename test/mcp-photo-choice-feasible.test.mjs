// test/mcp-photo-choice-feasible.test.mjs
//
// Phase 17-E 角色 D：`photo_choices(mode:'feasible')` 的集成回归。
//
// 契约（只验接口与真实产物，不假设一定有增益）：
//   · `mode` 是**可选**双枚举：省略与显式 `'surface'` 等价（同一条旧路径），`'feasible'` 是可行替换题；
//     工具数量与既有必填参数不变。
//   · 首次出题只公开 taskId / views(photoId+rectNorm) / options(A/B/?)，无 region、坐标、件号、
//     来源身份或基线标记；`stats` 至少含 {baselineParts, probed, feasible} 计数。
//   · A/B 是「当前方案」与「一种确实可执行的替换方案」，本文件**不判断**哪个字母是基线：
//     只要求恰有一项保留原件（observations:null + kept，不写盘），另一项产出 local-surfaces v2。
//   · 替换清单原样交给 `scaffold_generate({partAccurate:true, localSearch:true})` 后 applied=true，
//     脚手架可执行、件数一致且通过物理校验。
//   · `?`、低置信、过期 setId 都不写盘。
//   · 真实预检是「单题物理可行」而非「更像」；只跑 1 次重拟合，不为省时间放宽断言。

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { createMcpServer } from '../src/mcp/server.js';
import { mergeCatalogParts, validate } from '../src/core/core.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = { photosPath: 'bench/fixtures/cottage.bench.photos.json', dir: 'bench/fixtures/cottage-photos', dims: '8x8x29' };
const PHOTO_IDS = JSON.parse(fs.readFileSync(path.join(ROOT, SOURCE.photosPath), 'utf8')).photos.map((p) => p.id);
const catalog = (name) => JSON.parse(fs.readFileSync(path.join(ROOT, `catalog/${name}.json`), 'utf8'));
const CATALOG = { parts: mergeCatalogParts(catalog('parts-ldraw').parts, catalog('parts').parts), colors: catalog('colors').colors };
// 生成的脚手架要在仓库内跑（catalog 与本例都按仓库相对路径解析），所以临时文件放 .tmp 而非系统临时目录。
const TMP_ROOT = path.join(ROOT, '.tmp');
fs.mkdirSync(TMP_ROOT, { recursive: true });
const TMP = fs.mkdtempSync(path.join(TMP_ROOT, 'feasible-'));
after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } });

const SERVER = createMcpServer({ rootDir: ROOT }); // 一个实例：目录只读一次
const request = (method, params) => SERVER.handleMessage({ jsonrpc: '2.0', id: 1, method, params });
async function choices(args) {
  const res = await request('tools/call', { name: 'photo_choices', arguments: args });
  assert.equal(res.error, undefined, res.error?.message);
  const images = res.result.content.filter((block) => block.type === 'image');
  if (args.answers || args.includeImages === false) assert.equal(images.length, 0, '答题与不出图请求不得回图');
  return { ...res.result.structuredContent, images };
}

const ARGS = { ...SOURCE, mode: 'feasible', maxTasks: 2 };
let cached;
const quiz = () => (cached ??= choices(ARGS)); // 出题只读照片，同一份参数跑一次给下面几个用例共用
const quizOk = async () => { // 后两个用例只关心题集内容，失败时把原因直接摆出来
  const q = await quiz();
  assert.equal(q.ok, true, `出题失败（${q.code}）：${q.error ?? ''}`);
  return q;
};

test('mode 在 tools/list 是可选双枚举，显式 surface 与省略等价，工具数量不变', async () => {
  const { tools } = (await request('tools/list')).result;
  assert.equal(tools.length, 40, '新增 mode 不得增加工具数量');
  const tool = tools.find((t) => t.name === 'photo_choices');
  const mode = tool?.inputSchema.properties?.mode;
  assert.equal(mode?.type, 'string', 'mode 必须声明为 string');
  assert.deepEqual([...mode.enum].sort(), ['feasible', 'surface'], 'mode 只有 surface（默认旧路径）与 feasible 两个合法值');
  assert.deepEqual([...tool.inputSchema.required].sort(), ['dims', 'dir', 'photosPath'], 'mode 不能进 required，既有必填参数不变');

  // 省略 mode 与显式 surface 必须走同一条旧路径：题面、setId 逐字段一致。
  const base = { ...SOURCE, maxTasks: 1, includeImages: false };
  const legacy = await choices(base);
  const surface = await choices({ ...base, mode: 'surface' });
  assert.equal(legacy.ok, true, legacy.error);
  assert.deepEqual(surface, legacy, 'mode:\'surface\' 必须与省略 mode 完全等价');
  assert.equal(legacy.mode, undefined, '旧路径不得新增 mode 字段');
  assert.ok(legacy.tasks[0].options.length >= 4, '普通题面仍是 3–4 个代表件加 ?');
});

test('feasible 题面只含二维视图与 A/B/?，stats 是真实计数，回包是真 PNG', async () => {
  const { tasks, images, ...q } = await quiz();
  assert.equal(q.ok, true, `小屋合成照片必须至少出一题可判断题（实际 ${q.code}: ${q.error ?? ''}）`);
  assert.deepEqual({ format: q.format, version: q.version, mode: q.mode, dims: q.dims },
    { format: 'brickkit-photo-choices', version: '3.0', mode: 'feasible', dims: SOURCE.dims });
  assert.match(q.setId, /^[0-9a-f]{64}$/, 'setId 必须是对本组参数计算的摘要');
  assert.ok(Array.isArray(q.warnings));
  const { baselineParts, probed, feasible } = q.stats ?? {};
  for (const [key, value] of Object.entries({ baselineParts, probed, feasible })) {
    assert.ok(Number.isInteger(value) && value >= 0, `stats.${key} 必须是计数字（实际 ${value}）`);
  }
  assert.ok(baselineParts > 0, '无提示基线必须真的拟合出零件');
  assert.ok(probed >= feasible && feasible >= tasks.length && tasks.length >= 1 && tasks.length <= ARGS.maxTasks,
    'probed ≥ feasible ≥ 出题数 ≥ 1');
  assert.equal(images.length, tasks.length, '每题一张对照图，按 tasks 顺序');
  const seen = new Set();
  for (const [i, task] of tasks.entries()) {
    assert.deepEqual(Object.keys(task).sort(), ['options', 'taskId', 'views'], '题面只能有 taskId / views / options');
    assert.ok(!seen.has(task.taskId), `taskId 不得重复：${task.taskId}`);
    seen.add(task.taskId);
    assert.ok(task.views.length >= 1 && task.views.length <= 3);
    for (const view of task.views) {
      assert.deepEqual(Object.keys(view).sort(), ['photoId', 'rectNorm'], '公开视图不得带角度或区域矩形');
      assert.ok(PHOTO_IDS.includes(view.photoId), `views.photoId 必须来自本照片集：${view.photoId}`);
      const [x, y, w, h] = view.rectNorm;
      assert.ok(x >= 0 && y >= 0 && w > 0 && h > 0 && x + w <= 1.000001 && y + h <= 1.000001);
    }
    assert.deepEqual(task.options.map((o) => o.id), ['A', 'B', '?']);
    for (const option of task.options.slice(0, 2)) {
      assert.deepEqual(Object.keys(option).sort(), ['id', 'kind', 'label'], '选项不得带件号或基线标记');
      assert.ok(['box', 'round', 'plate', 'tile'].includes(option.kind), `只出四类普通件：${option.kind}`);
    }
    assert.deepEqual(task.options[2], { id: '?', kind: null, label: '不确定' });
    const png = Buffer.from(images[i].data, 'base64');
    assert.equal(images[i].mimeType, 'image/png');
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', '对照图必须是真实 PNG');
    const image = await loadImage(png);
    assert.ok(image.width > 1 && image.height > 1);
  }
  // 私有候选（region / 两个渲染方案 / 区域矩形 / 角度）与件号、基线身份都不能出现在公开题面里。
  assert.doesNotMatch(JSON.stringify(tasks), /"(?:region|original|alternative|parts?|targetRectNorm|az|el|roll|baseline|source|scope)":/);
});

test('A/B 恰有一项保留原件不写盘，另一项可被真实 scaffold_generate 采纳并可执行', async () => {
  const { setId, tasks } = await quizOk();
  const [task, ...rest] = tasks;
  const outcomes = [];
  for (const optionId of ['A', 'B']) {
    const outPath = path.join(TMP, `answer-${optionId}.json`);
    const res = await choices({ ...ARGS, includeImages: false, setId, outPath, answers: [{ taskId: task.taskId, optionId, confidence: 0.9 }] });
    assert.equal(res.ok, true, `${optionId}: ${res.error}`);
    assert.equal(res.mode, 'feasible');
    assert.equal(res.setId, setId, '答题须沿用同一组参数');
    assert.deepEqual([...res.skipped].sort(), rest.map((t) => t.taskId).sort(), '未答的题才进 skipped');
    outcomes.push({ res, outPath });
  }
  const kept = outcomes.filter((o) => o.res.observations === null);
  const replaced = outcomes.find((o) => o.res.observations !== null);
  assert.equal(kept.length, 1, 'A/B 恰有一项是原方案，必须记入 kept 且 observations:null');
  assert.ok(replaced, '另一项必须产出替换清单，否则「确实可执行」不成立');
  assert.deepEqual(kept[0].res.kept, [task.taskId]);
  assert.equal(fs.existsSync(kept[0].outPath), false, '保留原方案时不得写盘');

  const { observations } = replaced.res;
  assert.deepEqual(replaced.res.kept, []);
  assert.equal(observations.scope, 'local-surfaces');
  assert.equal(observations.version, '2.0');
  assert.equal(observations.surfaces.length, 1, '一题只提示一个原件区域');
  const evidence = observations.surfaces[0].evidence;
  assert.ok(evidence.length && evidence.every((id) => PHOTO_IDS.includes(id)), 'evidence 只能用本照片集的真实照片');
  assert.deepEqual(JSON.parse(fs.readFileSync(replaced.outPath, 'utf8')), observations, 'outPath 必须保存与回包相同的清单');

  // 唯一一次真实重拟合：替换清单按文档原样交给 scaffold_generate。
  const out = path.join(TMP, 'feasible.mjs');
  const gen = await request('tools/call', { name: 'scaffold_generate', arguments: { ...SOURCE, outPath: out, partAccurate: true, localSearch: true, observations } });
  assert.equal(gen.error, undefined, gen.error?.message);
  const sc = gen.result.structuredContent;
  assert.equal(sc.ok, true, `${sc.code}: ${sc.error}`);
  const priors = sc.partAccurate?.observationPriors;
  assert.equal(priors?.applied, true, `替换方案必须被采纳（warnings ${JSON.stringify(priors?.warnings)}）`);
  assert.deepEqual([priors.search?.attempted, priors.search?.accepted, priors.search?.regions?.[0]?.reason], [1, 1, 'accepted']);
  assert.ok(fs.statSync(out).size > 0, '脚手架脚本必须真的写出来');

  const modelFile = path.join(TMP, 'feasible.brick.json');
  const stdout = execFileSync(process.execPath, [out, '--out', modelFile], { cwd: ROOT, encoding: 'utf8', windowsHide: true });
  const run = JSON.parse(stdout.trim().split('\n').pop());
  assert.equal(run.ok, true, `生成的脚手架执行失败：${JSON.stringify(run)}`);
  const model = JSON.parse(fs.readFileSync(modelFile, 'utf8'));
  assert.equal(model.parts.length, sc.visualHull.parts, '脚手架件数必须等于回包拟合件数');
  const report = validate(model, CATALOG, { seamAudit: true, motionAudit: true });
  assert.equal(report.ok, true, `物理校验失败：${JSON.stringify(report.errors)}`);
  assert.equal(report.stats.connectedComponents, 1, '产物必须是单一连通刚体');
});

test('? / 低置信 / 过期 setId 都不写盘', async () => {
  const { setId, tasks } = await quizOk();
  const outPath = path.join(TMP, 'never.json');
  const base = { ...ARGS, includeImages: false, setId, outPath };
  const allIds = () => tasks.map((t) => t.taskId).sort();
  // 一题选 ?、另一题给字母但置信度低于 0.5：两者都视同未答，都不写盘。
  const answers = tasks.map((t, i) => (i === 0 ? { taskId: t.taskId, optionId: 'A', confidence: 0.4 } : { taskId: t.taskId, optionId: '?' }));
  const skip = await choices({ ...base, answers });
  assert.equal(skip.ok, true, skip.error);
  assert.deepEqual([skip.observations, skip.kept], [null, []], '? 与低置信都不得产生可采纳答案');
  assert.deepEqual([...skip.skipped].sort(), allIds());
  assert.equal(fs.existsSync(outPath), false, '没有可采纳答案时不得写盘');

  // 同一清单、同一文件名，只改副本照片的一个背景像素：旧 setId 必须失效。
  const dir = path.join(TMP, 'photos');
  fs.cpSync(path.join(ROOT, SOURCE.dir), dir, { recursive: true });
  const file = path.join(dir, `${PHOTO_IDS[0]}.png`);
  const image = await loadImage(file);
  const canvas = createCanvas(image.width, image.height);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(image, 0, 0);
  ctx.fillStyle = '#ededed';
  ctx.fillRect(0, 0, 1, 1);
  fs.writeFileSync(file, canvas.toBuffer('image/png'));
  fs.writeFileSync(outPath, 'keep');
  const stale = await choices({ ...base, dir, answers: [{ taskId: tasks[0].taskId, optionId: 'A', confidence: 0.9 }] });
  assert.equal(stale.ok, false, '照片变了就不能沿用旧 setId');
  assert.equal(stale.code, 'choice-set-mismatch', stale.error);
  assert.equal(fs.readFileSync(outPath, 'utf8'), 'keep', '过期答案不得覆盖 outPath');
});
