// 照片闭环会话页（W6）浏览器验收测试。
//
// 目的：在**真实浏览器 + 真实会话服务**上验证页面闭环的接线，而不是只断言静态字符串：
//   ① 所有照片导入入口（状态条选择器 / 照片工作台选择器 / 拖放 / 带原始文件的清单）都会同步到会话；
//   ② 上传按内容 sha256 去重：同内容第二次上传不新增文件，文案是「已存在相同内容，未重复创建」；
//   ③ 机位未知时明确写「机位待标定」，不出现「已标定 / 已通过」；
//   ④ 任务状态（排队 / 执行完成）与纠正回执（待处理 → 已应用）只来自服务端字段；
//   ⑤ 任务产物按当前版本显示下载链接，模型换版后变「旧版本」且只给 allowStale 下载；
//   ⑥ 可恢复操作（刷新会话 / 重新载入当前模型）在状态过期时报出来；
//   ⑦ 趋势分数不会被写成验收通过。
//
// 隔离：临时 root（fs.mkdtempSync），页面用 esbuild 从**当前源码**现场打包进临时 dist，
// 不读也不写仓库 dist/；执行器全部是测试内注入的假函数，不跑真实 CLI、不联网、不碰真实 work/。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as esbuild from 'esbuild';
import sharp from 'sharp';

import { createSessionServer } from '../src/core/session-server.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = [
  process.env.CHROMIUM_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].filter(Boolean).find((p) => fs.existsSync(p));
const quietLog = { log() {}, warn() {}, error() {} };

/** 从当前源码打包页面到临时 root/dist，避免依赖（也可能过期的）仓库 dist/viewer.html。 */
async function buildViewer(rootDir) {
  const r = await esbuild.build({
    entryPoints: ['src/viewer/main.js'],
    absWorkingDir: ROOT,
    bundle: true, minify: true, format: 'iife', write: false, target: 'es2020',
    loader: { '.json': 'json' }, legalComments: 'none',
  });
  const js = r.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
  const styleFiles = [
    'src/viewer/style.css',
    'src/viewer/style-v3.css',
    'src/editor/library/library.css',
    'src/editor/assembly/assembly.css',
    'src/viewer/style-v3-override.css',
  ];
  const parts = [];
  for (const f of styleFiles) {
    const full = path.join(ROOT, f);
    if (fs.existsSync(full)) parts.push(fs.readFileSync(full, 'utf8'));
  }
  const css = parts.join('\n');
  const html = fs.readFileSync(path.join(ROOT, 'src/viewer/template.html'), 'utf8')
    .replace('/*CSS*/', () => css).replace('//JS', () => js);
  fs.mkdirSync(path.join(rootDir, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(rootDir, 'dist', 'viewer.html'), html);
}

function png(size, color) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}">
    <rect width="100%" height="100%" fill="#f2f2f4"/><rect x="4" y="4" width="${size - 8}" height="${size - 8}" fill="${color}"/></svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

async function httpJson(baseUrl, method, p, body) {
  const r = await fetch(baseUrl + p, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await r.json(); } catch { /* keep null */ }
  return { status: r.status, body: json };
}

test('照片闭环会话页：全入口上传去重、机位待确认、任务/纠正回执、当前版本产物与恢复操作', { skip: !CHROME && '缺少 Chrome/Edge，无法做真浏览器验收' }, async (t) => {
  const { chromium } = await import('playwright');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-session-page-'));
  const sessionId = 'page-e2e';
  const sessionDir = path.join(root, 'work', sessionId);
  fs.mkdirSync(sessionDir, { recursive: true });
  await buildViewer(root);

  // 会话模型：用仓库里的真实示例，保证页面能加载
  const modelV1 = JSON.parse(fs.readFileSync(path.join(ROOT, 'examples/cottage.brick.json'), 'utf8'));
  fs.writeFileSync(path.join(sessionDir, 'model.brick.json'), JSON.stringify(modelV1, null, 2));

  // status.json：机位未标定（photo-loop 五值状态机里的 pose-unknown）
  const statusV1 = {
    schemaVersion: '2', writtenBy: 'photo-loop', stage: 'validate',
    loopState: 'pose-unknown',
    loopReasons: ['机位未标定：photo-init 的默认 az=0 不算校准通过（缺 roll）'],
    pose: {
      state: 'assumed', passed: false, measured: 0, scored: 2, total: 2,
      assumed: [{ id: 'ph1', file: 'a.png', missing: ['roll'], note: '缺 roll' }],
      unknown: [], photos: [],
    },
    nextActions: ['补齐机位：对每张 exterior 照片填 roll'],
  };
  fs.writeFileSync(path.join(sessionDir, 'status.json'), JSON.stringify(statusV1, null, 2));

  const executors = {
    'photo-validate': async () => {
      fs.mkdirSync(path.join(sessionDir, 'exports'), { recursive: true });
      fs.writeFileSync(path.join(sessionDir, 'exports', 'validate-note.txt'), 'stub validate\n');
      return { artifacts: [{ kind: 'validate', file: 'exports/validate-note.txt', note: null }], summary: 'stub validate ok' };
    },
    'photo-revise': async (ctx) => ({
      // 只写任务自己声明过的纠正 key（与真实执行器同一约束）
      corrections: (ctx.correctionKeys || []).map((k) => ({ correctionKey: k, status: 'applied', note: 'stub 修订已采纳' })),
      revise: { status: 'applied', changed: 1, rejected: 0 },
    }),
  };

  const app = createSessionServer({ root, sessionId, executors, pollIntervalMs: 200, allowTaskRun: true, log: quietLog });
  await new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(0, '127.0.0.1', resolve);
  });
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  t.after(async () => {
    await browser.close().catch(() => {});
    await app.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  const text = (sel) => page.locator(sel).innerText();
  const waitText = (sel, re, timeout = 15000) => page.waitForFunction(
    ({ sel, src }) => {
      const el = document.querySelector(sel);
      return el && new RegExp(src).test(el.textContent || '');
    },
    { sel, src: re.source }, { timeout },
  );
  const photoCount = async () => (await httpJson(baseUrl, 'GET', '/api/snapshot')).body.photoCount;
  // 上传是异步的：先等页面自己报「不在同步中」，再读快照，避免拿上一批的中途状态做断言。
  const waitUploadIdle = async () => {
    await page.waitForFunction(() => {
      const msg = document.querySelector('#sl-photo-msg');
      const bar = document.querySelector('#sb-photos');
      return !(msg && /正在同步/.test(msg.textContent || '')) && !(bar && /上传中/.test(bar.textContent || ''));
    }, null, { timeout: 30000 });
    await page.waitForTimeout(120);
  };

  await page.goto(`${baseUrl}/`);
  await page.waitForFunction(() => window.brickkit?.state?.model, null, { timeout: 60000 });
  await page.waitForSelector('#session-loop:not([hidden])', { timeout: 20000 });
  await waitText('#sl-state', /机位未标定（待确认）/);

  // ── ① 机位未知时明确「待标定」，不出现任何「已标定 / 可导出」的正面结论
  const stateText = await text('#sl-state');
  assert.match(stateText, /机位未标定（待确认）/, '机位未知必须标「待确认」');
  assert.doesNotMatch(stateText, /可导出/);
  const sbStage = await text('#sb-loop');
  assert.match(sbStage, /机位待确认/);
  await waitText('#sl-pose', /机位待标定/);
  const poseText = await text('#sl-pose');
  assert.match(poseText, /缺 roll/);
  assert.doesNotMatch(poseText, /机位已标定（measured/, '缺 roll 的默认机位不得写成已标定');
  // 状态条校验结论不得把结构码为零之外的模型写成「通过」
  assert.doesNotMatch(await text('#sb-check'), /校验通过/);

  // ── ② 全入口上传：照片工作台文件选择器
  const img1 = await png(120, '#d5803b');
  const img2 = await png(140, '#0071e3');
  const p1 = path.join(root, 'front.png');
  const p2 = path.join(root, 'back.png');
  fs.writeFileSync(p1, img1);
  fs.writeFileSync(p2, img2);
  await page.setInputFiles('#photo-files', [p1]);
  await page.waitForFunction(async () => {
    const r = await fetch('/api/snapshot', { cache: 'no-store' });
    const j = await r.json();
    return j.photoCount === 1;
  }, null, { timeout: 20000 });
  await waitText('#sl-photo-msg', /新上传 1 张/);
  await waitUploadIdle();
  assert.equal(await photoCount(), 1);
  const photosTitle = await page.locator('#sb-photos').getAttribute('title');
  assert.match(photosTitle || '', /front\.png/, '照片条 tooltip 必须是文件名，不能是 [object Object]');
  assert.doesNotMatch(photosTitle || '', /\[object Object\]/);

  // ── ③ 同内容二次上传：不新增文件，文案是「已存在相同内容 … 未重复创建」
  const beforeDup = (await httpJson(baseUrl, 'GET', '/api/snapshot')).body;
  await page.setInputFiles('#photo-files', [p1]);
  await waitText('#sl-photo-msg', /已存在相同内容 1 张（未重复创建）/);
  await waitUploadIdle();
  const afterDup = (await httpJson(baseUrl, 'GET', '/api/snapshot')).body;
  assert.equal(afterDup.photoCount, beforeDup.photoCount, '同内容不得新增照片');
  assert.equal(afterDup.photoVersion, beforeDup.photoVersion, '同内容不得产生新照片版本');
  assert.equal(await photoCount(), 1);
  const dupText = await text('body');
  assert.doesNotMatch(dupText, /上传失败/);

  // ── ④ 同名不同内容：服务端加 -1 后缀，页面如实显示为一张新照片
  const sameNameDir = path.join(root, 'same-name');
  fs.mkdirSync(sameNameDir, { recursive: true });
  const pSame = path.join(sameNameDir, 'front.png');
  fs.writeFileSync(pSame, img2);
  await page.setInputFiles('#photo-files', [pSame]);
  await page.waitForFunction(async () => {
    const j = await (await fetch('/api/snapshot', { cache: 'no-store' })).json();
    return j.photoCount === 2 && j.photos.some((p) => p.file === 'front-1.png');
  }, null, { timeout: 20000 });

  // ── ⑤ 清单入口（拖入 .photos.json + 原始图片）：必须带上原始文件一起同步
  const img3 = await png(160, '#34a060');
  const b64 = img3.toString('base64');
  await page.evaluate(async ({ b64, name }) => {
    const bin = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const file = new File([bin], name, { type: 'image/png' });
    await window.brickkit.loadPhotos({
      format: 'brickbuild-photos', version: '0.2',
      photos: [{ id: 'drop_photo', file: name, kind: 'exterior', azimuth: 0, elevation: 0, width: 160, height: 160 }],
    }, [file]);
  }, { b64, name: 'drop.png' });
  await page.waitForFunction(async () => {
    const j = await (await fetch('/api/snapshot', { cache: 'no-store' })).json();
    return j.photoCount === 3 && j.photos.some((p) => p.file === 'drop.png');
  }, null, { timeout: 20000 });

  // ── ⑥ 拖放入口：向舞台派发真实 drop 事件
  const img4 = await png(180, '#e0483a');
  await page.evaluate(async ({ b64, name }) => {
    const bin = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const dt = new DataTransfer();
    dt.items.add(new File([bin], name, { type: 'image/png' }));
    document.querySelector('#stage').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
  }, { b64: img4.toString('base64'), name: 'drag.png' });
  await page.waitForFunction(async () => {
    const j = await (await fetch('/api/snapshot', { cache: 'no-store' })).json();
    return j.photoCount === 4 && j.photos.some((p) => p.file === 'drag.png');
  }, null, { timeout: 20000 });
  // 页面里的照片默认 az=0/el=0 且没有 roll → 仍然不能写成「已标定」
  await page.waitForFunction(() => document.querySelectorAll('#sl-pose .sl-row').length > 1, null, { timeout: 20000 });
  assert.match(await text('#sl-pose'), /机位待标定|缺 roll/);
  assert.doesNotMatch(await text('#sl-pose'), /已标定（measured/);

  // ── ⑥b 状态条上传入口（#sb-file）：同样是真实入口，必须同步到会话并如实去重
  const img5 = await png(200, '#7a3bd5');
  const p5 = path.join(root, 'top.png');
  fs.writeFileSync(p5, img5);
  await page.setInputFiles('#sb-file', [p5]);
  await page.waitForFunction(async () => {
    const j = await (await fetch('/api/snapshot', { cache: 'no-store' })).json();
    return j.photoCount === 5 && j.photos.some((p) => p.file === 'top.png');
  }, null, { timeout: 20000 });
  await page.setInputFiles('#sb-file', [p5]);
  await waitText('#sl-photo-msg', /已存在相同内容 1 张（未重复创建）/, 20000);
  await waitUploadIdle();
  assert.equal(await photoCount(), 5, '状态条重复上传同内容不得新增照片');

  // ── ⑥c 清单没有原始文件：必须明确说「无法上传」，不得假装已同步
  await page.evaluate(async () => {
    await window.brickkit.loadPhotos({
      format: 'brickbuild-photos', version: '0.2',
      photos: [{ id: 'inline_photo', file: 'inline.png', kind: 'exterior', azimuth: 90, elevation: 0 }],
    });
  });
  await waitText('#sl-photo-msg', /没有原始文件/, 20000);
  await waitUploadIdle();
  const inlineFiles = await page.evaluate(() => window.brickkit.getPhotoFiles());
  assert.equal(inlineFiles.files.length, 0, '清单无原始文件时必须报空，不能沿用上一批');
  assert.equal(await photoCount(), 5, '无原始文件时不得凭空多出会话照片');

  // ── ⑦ 纠正：提交后只显示「已记录，待处理」，不显示「已应用」
  // 走真实选中路径（画布点击同一入口）：详情卡显示后才会挂上纠正表单
  await page.evaluate(() => window.brickkit.selectPart('p001'));
  // 统一到本文件其它等待的 20000ms：全量并发（141 个文件，含多个 Playwright 套件）时
  // 15s 会偶发不够；断言本身不变，只是等得更久（同类处置见 drag-onto-60239 的 debounce 修正）。
  await page.waitForSelector('#sb-correction-text', { timeout: 20000 });
  await page.fill('#sb-correction-text', '这件应该是浅灰不是深灰');
  await page.click('#sb-correction-send');
  await waitText('#sb-correction-msg', /已记录，待处理/);
  await waitText('#sl-corrections', /已记录，待处理/);
  assert.doesNotMatch(await text('#sl-corrections'), /已应用/);
  const corrList = await httpJson(baseUrl, 'GET', '/api/corrections');
  const corr = corrList.body.corrections.find((c) => c.comment === '这件应该是浅灰不是深灰');
  assert.ok(corr, '纠正必须落盘');
  assert.equal(corr.state, 'open');
  assert.equal(corr.handled, false);

  // ── ⑧ 任务状态：入队只显示「排队中」，点「执行」后显示「已执行完成」并带回纠正回执
  const enq = await httpJson(baseUrl, 'POST', '/api/tasks', {
    kind: 'photo-revise', correctionKeys: [corr.correctionKey],
  });
  assert.equal(enq.status, 201, JSON.stringify(enq.body));
  await waitText('#sl-tasks', /排队中/);
  assert.match(await text('#sl-task-summary'), /排队 1/);
  await page.waitForSelector('[data-task-run]', { timeout: 20000 });
  await page.click('[data-task-run]');
  await waitText('#sl-tasks', /已执行完成/, 30000);
  await waitText('#sl-corrections', /已应用/, 30000);
  assert.match(await text('#sl-corrections'), /stub 修订已采纳/);

  // ── ⑨ 当前版本产物 + 下载链接（产物只能由「真正执行过」的任务登记）
  const enq2 = await httpJson(baseUrl, 'POST', '/api/tasks', { kind: 'photo-validate' });
  assert.equal(enq2.status, 201);
  const taskId2 = enq2.body.task.id;
  await page.waitForSelector(`[data-task="${taskId2}"] [data-task-run]`, { timeout: 20000 });
  await page.click(`[data-task="${taskId2}"] [data-task-run]`);
  await page.waitForFunction(async () => {
    const j = await (await fetch('/api/snapshot', { cache: 'no-store' })).json();
    return j.artifacts.length === 1;
  }, null, { timeout: 30000 });
  await waitText(`[data-task="${taskId2}"]`, /已执行完成/, 30000);
  await waitText('#sl-artifacts', /当前版本/);
  const artLink = page.locator('#sl-artifacts a.sl-link').first();
  assert.match(await artLink.getAttribute('href'), /^\/api\/artifacts\/art-[^/]+\/file$/);
  const art = (await httpJson(baseUrl, 'GET', '/api/snapshot')).body.artifacts[0];
  const dl = await fetch(baseUrl + `/api/artifacts/${encodeURIComponent(art.id)}/file`);
  assert.equal(dl.status, 200, '当前版本产物必须可下载');
  assert.equal(dl.headers.get('x-artifact-stale'), '0');
  await dl.arrayBuffer();

  // ── ⑩ 模型换版：旧产物变「旧版本」，只给 allowStale 下载；趋势分数不得写成通过
  const modelV2 = { ...modelV1, meta: { ...(modelV1.meta || {}), name: 'cottage-v2' } };
  fs.writeFileSync(path.join(sessionDir, 'model.brick.json'), JSON.stringify(modelV2, null, 2));
  // status.json 的变更不走服务端轮询（轮询只看 model/photos/corrections），用页面「刷新会话」拉取
  const statusV2 = {
    ...statusV1,
    loopState: 'validation-failed',
    loopReasons: ['validate 有 1 个 error'],
    pose: { ...statusV1.pose, passed: true, measured: 2, assumed: [] },
    diff: { score: 0.72, gatePassed: false, reasons: ['structuralGate.passed !== true'] },
    exportGate: { passed: false, reasons: ['validate 未通过'] },
    nextActions: ['按 validate 的 error 修模型后重跑 validate'],
  };
  fs.writeFileSync(path.join(sessionDir, 'status.json'), JSON.stringify(statusV2, null, 2));
  await page.click('#sl-refresh');
  await waitText('#sl-artifacts', /旧版本/, 20000);
  await waitText('#sl-state', /验证未通过/, 20000);
  const artText = await text('#sl-artifacts');
  assert.match(artText, /下载旧版/);
  assert.doesNotMatch(await text('#sl-artifact-msg'), /当前版本可用 1 个/);
  assert.match(await text('#sl-artifact-msg'), /当前版本可用 0 个，旧版本 1 个/);
  const staleHref = await page.locator('#sl-artifacts a.sl-link').first().getAttribute('href');
  assert.match(staleHref, /allowStale=1/);
  const diffChip = await text('#sb-diff');
  assert.match(diffChip, /0\.720/);
  assert.match(diffChip, /结构门禁未过/);
  assert.doesNotMatch(diffChip, /通过/);
  assert.doesNotMatch(await text('#sl-state'), /可导出/);
  assert.doesNotMatch(await text('#sl-artifact-msg'), /验收通过/);

  // ── ⑩a-2 纠正的当前有效性：applied 但模型已换版 → 页面显示「已应用到旧版本」并给「继续处理」入口
  {
    const staleSha = 'a'.repeat(64);
    const freshSha = (await httpJson(baseUrl, 'GET', '/api/info')).body.modelVersion.sha;
    const corrKey = '2026-01-01T00:00:00.000Z|p001';
    const writeCorrections = (resolutionSha) => {
      fs.writeFileSync(path.join(sessionDir, 'corrections.ndjson'), `${JSON.stringify({
        at: '2026-01-01T00:00:00.000Z', seq: 1, session: sessionId, partId: 'p001', comment: '换版前已处理',
        correctionKey: corrKey, idempotencyKey: 'stale-1', part: '3001', color: 4, at3: [0, 0, 0],
      })}\n`);
      fs.writeFileSync(path.join(sessionDir, 'corrections.resolution.ndjson'), `${JSON.stringify({
        at: '2026-01-01T00:00:01.000Z', correctionKey: corrKey, idempotencyKey: 'stale-1',
        status: 'applied', by: 'task', taskId: 'task-000009',
        modelShaBefore: resolutionSha, modelShaAfter: resolutionSha,
      })}\n`);
    };

    // ① resolution 指向旧 sha（≠ 当前）→ stale
    writeCorrections(staleSha);
    await page.click('#sl-refresh');
    await waitText('#sl-corrections', /已应用到旧版本/, 20000);
    assert.match(await text('#sl-corrections'), /当前模型不含该修改/);
    // stale 行给两个入口：「确认仍在当前模型」（受控 clear）与「继续处理」（重新提交）
    const redo = page.locator('[data-correction-redo="p001"]');
    assert.equal(await redo.count(), 2, 'stale 行必须给「确认仍在」与「继续处理」两个按钮');
    assert.equal(await page.locator('[data-correction-mode="confirm"]').count(), 1);
    assert.equal(await page.locator('[data-correction-mode="resubmit"]').count(), 1);
    assert.match(await text('#sl-corr-msg'), /旧模型版本/, `汇总必须点出 stale 条数：${await text('#sl-corr-msg')}`);

    // 「继续处理」→ 定位并聚焦（不清除 stale；重新提交会新增 key）
    await page.click('[data-correction-mode="resubmit"]');
    await page.waitForSelector('#sb-correction-text', { timeout: 10000 });
    const focused = await page.evaluate(() => document.activeElement?.id || null);
    assert.equal(focused, 'sb-correction-text', '点「继续处理」后应聚焦纠正输入框');
    assert.match(await text('#sl-corrections'), /已应用到旧版本/, '「继续处理」本身不得清除 stale');

    // 「确认仍在当前模型」→ 走受控入口，stale 结算为 superseded，阻断清除
    await page.click('[data-correction-mode="confirm"]');
    await page.waitForTimeout(1500);
    const confirmMsg = await text('#sl-corr-msg').catch(() => '');
    if (!/已确认该修改仍在当前模型/.test(confirmMsg)) {
      const api = await httpJson(baseUrl, 'GET', '/api/corrections');
      throw new Error(`确认未生效：msg=${JSON.stringify(confirmMsg)}；rows=${JSON.stringify(api.body?.corrections?.map((c) => [c.correctionKey, c.state, c.effectiveState]))}`);
    }
    await page.waitForFunction(() => {
      const el = document.querySelector('#sl-corrections');
      return el && !/已应用到旧版本/.test(el.textContent || '');
    }, null, { timeout: 20000 });
    const resolved = (await httpJson(baseUrl, 'GET', '/api/corrections')).body;
    const resolvedRow = resolved.corrections.find((c) => c.correctionKey === corrKey);
    // 最新一条 resolution 是 superseded（新行，append-only 追加而非改写），
    // 所以合并视图的 state 也变成 superseded；原 applied 行仍在 ndjson 里。
    assert.equal(resolvedRow.state, 'superseded', `确认后 state 应为 superseded，实得 ${resolvedRow.state}`);
    const ndjson = fs.readFileSync(path.join(sessionDir, 'corrections.resolution.ndjson'), 'utf8').trim().split(String.fromCharCode(10)).filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(ndjson.filter((r) => r.status === 'applied').length, 1, '原 applied 行必须保留（append-only）');
    assert.equal(ndjson.filter((r) => r.status === 'superseded').length, 1, '追加一条 superseded');
    assert.equal(resolvedRow.effectiveState, 'superseded', `确认后应派生为 superseded，实得 ${resolvedRow.effectiveState}`);
    assert.equal(resolved.summary.openUnresolved, 0, '确认后不应再有未解决纠正');
    assert.equal(resolved.summary.staleApplied, 0, '确认后不应再有 stale');

    // ② resolution 指向当前 sha → 不再 stale，也不该有「继续处理」按钮
    writeCorrections(freshSha);
    await page.click('#sl-refresh');
    await waitText('#sl-corrections', /已应用/, 20000);
    assert.doesNotMatch(await text('#sl-corrections'), /已应用到旧版本/);
    assert.equal(await page.locator('[data-correction-redo]').count(), 0, '当前有效时不得显示确认/继续处理');

    fs.rmSync(path.join(sessionDir, 'corrections.ndjson'), { force: true });
    fs.rmSync(path.join(sessionDir, 'corrections.resolution.ndjson'), { force: true });
    await page.click('#sl-refresh');
  }

  // ── ⑩b 交付性质：status.delivery.formal=false 必须显示「草稿预览（非正式交付）」，
  //      formal=true 才显示「正式交付（机位覆盖齐备…）」；data-delivery 供自动化/样式使用。
  {
    const statusV3 = {
      ...statusV2,
      delivery: {
        formal: false, complete: false,
        reasons: ['机位覆盖不完整（check-photos.complete !== true，缺 top/back/left/right）：这是草稿/回归样本，不能作为普通照片重建的正式交付'],
      },
    };
    fs.writeFileSync(path.join(sessionDir, 'status.json'), JSON.stringify(statusV3, null, 2));
    await page.click('#sl-refresh');
    await waitText('#sl-delivery', /草稿预览（非正式交付）/, 20000);
    const deliveryText = await text('#sl-delivery');
    assert.match(deliveryText, /机位覆盖不完整/, '非正式原因必须可见');
    assert.doesNotMatch(deliveryText, /正式交付（机位覆盖齐备/, '不得同时显示正式交付');
    assert.equal(await page.locator('#sl-delivery').getAttribute('data-delivery'), 'draft');

    fs.writeFileSync(path.join(sessionDir, 'status.json'), JSON.stringify({
      ...statusV3, delivery: { formal: true, complete: true, reasons: [] },
    }, null, 2));
    await page.click('#sl-refresh');
    await waitText('#sl-delivery', /正式交付（机位覆盖齐备/, 20000);
    assert.equal(await page.locator('#sl-delivery').getAttribute('data-delivery'), 'formal');

    // 还原成 statusV2（下一步继续用它做损坏模型测试）
    fs.writeFileSync(path.join(sessionDir, 'status.json'), JSON.stringify(statusV2, null, 2));
  }

  // ── ⑩c 「状态对应旧模型」提示必须可达（审查 B2：旧实现只读 status.statusModelStale，
  //      而服务端把它放在 _meta.modelStale / snapshot.statusModelStale，提示永远不出现）。
  {
    // 1) 真实路径：status.json 里写一个与当前模型不符的 sha → snapshot.statusModelStale 必须为 true，
    //    页面刷新后必须出现「当前显示的状态对应旧版模型」。
    const staleSha = 'deadbeef'.repeat(8);
    fs.writeFileSync(path.join(sessionDir, 'status.json'), JSON.stringify({
      ...statusV2, model: { sha256: staleSha }, modelSha: staleSha,
    }, null, 2));
    const infoStale = await page.evaluate(async () => {
      const j = await (await fetch('/api/info', { cache: 'no-store' })).json();
      return j.statusModelStale;
    });
    assert.equal(infoStale, true, `snapshot.statusModelStale 必须为 true（status.json 的 model sha 与当前不符），实得 ${JSON.stringify(infoStale)}`);
    const stMeta = await page.evaluate(async () => {
      const j = await (await fetch('/api/status', { cache: 'no-store' })).json();
      return j._meta?.modelStale;
    });
    assert.equal(stMeta, true, '/api/status 的 _meta.modelStale 必须为 true');
    await page.click('#sl-refresh');
    await waitText('#sl-refresh-msg', /当前显示的状态对应旧版模型/, 20000);
    assert.match(await text('#sl-refresh-msg'), /刷新后再判断结论/);

    // 2) 纯函数钩子：三处来源任一为 true 都必须给出提示（覆盖页面拿不到 _meta 时的分支）
    const viaMeta = await page.evaluate(() => {
      const fn = window.brickkit?.__renderRecoveryForTest;
      return typeof fn === 'function' ? fn({ status: { _meta: { modelStale: true } }, info: {} }) : 'no-hook';
    });
    assert.notEqual(viaMeta, 'no-hook', '页面应暴露 __renderRecoveryForTest 供自动化验证来源合并（三处来源任一为 true 都必须提示）');
    assert.match(String(viaMeta), /旧版模型/, `_meta.modelStale=true 时必须渲染「旧版模型」提示，实得：${viaMeta}`);
    // 3) 只给 info.statusModelStale 的情形（服务端 snapshot 的真实字段）
    const viaInfo = await page.evaluate(() => window.brickkit.__renderRecoveryForTest({ status: {}, info: { statusModelStale: true } }));
    assert.match(String(viaInfo), /旧版模型/, `info.statusModelStale=true 时必须渲染提示，实得：${viaInfo}`);
    // 4) 三处都为 false 时不得出现该提示
    const viaNone = await page.evaluate(() => window.brickkit.__renderRecoveryForTest({ status: {}, info: {} }));
    assert.doesNotMatch(String(viaNone), /旧版模型/);
  }

  // ── ⑪ 可恢复操作：模型文件损坏 → 页面保留当前模型并给「重新载入当前模型」与明确失败原因
  fs.writeFileSync(path.join(sessionDir, 'model.brick.json'), '{ "format": "brickbuild", ');
  await page.waitForSelector('#sl-reload-model:not([hidden])', { timeout: 30000 });
  await waitText('#sl-refresh-msg', /不是合法 JSON/);
  assert.match(await text('#sl-refresh-msg'), /重新载入当前模型/);
  // 机器码只作附录（title），不进主文案
  assert.match((await page.locator('#sl-refresh-msg').getAttribute('title')) || '', /model-unparseable/);
  assert.doesNotMatch(await text('#sl-refresh-msg'), /model-unparseable/);

  // 全程无未捕获异常
  assert.deepEqual(pageErrors, [], '页面不应有未捕获异常');
});
