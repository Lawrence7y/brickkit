// Phase 43D：会话页补拍上传、人工实测登记、自动重新复核与补拍前后对比。
// 主成功链路使用真实 session-serve / esbuild 页面 / Chromium / 真实白名单执行器，
// 不用 mock 替身；只有纯逻辑对齐测试构造紧凑摘要对象。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as esbuild from 'esbuild';
import sharp from 'sharp';

import { createSessionServer } from '../src/core/session-server.js';
import { createBuilder } from '../src/core/builder.js';
import { mergeCatalogParts, validate } from '../src/core/core.js';
import { STRICT_OPTS } from '../src/core/convert/trial-substitutions.js';
import { projectVisibleOwners } from '../src/core/repair/visibility.js';
import { PART_REVIEW_KIND } from '../src/viewer/session-part-review.js';
import {
  RETAKE_KIND, analyzeRetakeState, compareReviewSnapshots, parseMeasuredAngles, retakeCandidateKey, retakeChangeKey, reviewScopeOf,
} from '../src/viewer/session-retake.js';
import { startFromArgs } from '../tools/session-serve.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = [
  process.env.CHROMIUM_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].filter(Boolean).find((p) => fs.existsSync(p));
const quietLog = { log() {}, warn() {}, error() {} };
const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const catalog = {
  parts: mergeCatalogParts(readJson('catalog/parts-ldraw.json').parts, readJson('catalog/parts.json').parts),
  colors: readJson('catalog/colors.json').colors,
};

async function buildViewer(rootDir) {
  const r = await esbuild.build({
    entryPoints: ['src/viewer/main.js'],
    absWorkingDir: ROOT,
    bundle: true, minify: true, format: 'iife', write: false, target: 'es2020',
    loader: { '.json': 'json' }, legalComments: 'none',
  });
  const js = r.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
  const css = [
    'src/viewer/style.css', 'src/viewer/style-v3.css', 'src/editor/library/library.css',
    'src/editor/assembly/assembly.css', 'src/viewer/style-v3-override.css',
  ].map((f) => path.join(ROOT, f)).filter((f) => fs.existsSync(f)).map((f) => fs.readFileSync(f, 'utf8')).join('\n');
  const html = fs.readFileSync(path.join(ROOT, 'src/viewer/template.html'), 'utf8')
    .replace('/*CSS*/', () => css).replace('//JS', () => js);
  fs.mkdirSync(path.join(rootDir, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(rootDir, 'dist', 'viewer.html'), html);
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

async function waitFor(fn, { timeout = 30000, interval = 100 } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const value = await fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  throw new Error('等待超时');
}

function fixtureModel() {
  const b = createBuilder({ catalog, meta: { name: 'phase43-retake-ui', front: '+z' } });
  b.add('3001', 1, { id: 'base', at: [0, 0, 0], step: 1 });
  b.add('3003', 4, { id: 'landmark', on: 'base', stud: 0, step: 2 });
  b.add('3004', 4, { id: 'target', on: 'base', stud: 6, step: 2 });
  b.add('3023', 4, { id: 'sibling', on: 'base', stud: 5, step: 3 });
  const model = b.model();
  const check = validate(model, catalog, STRICT_OPTS);
  assert.equal(check.ok, true, `fixture model must be legal: ${JSON.stringify(check.errors)}`);
  return model;
}

async function renderPhoto(model, az, el) {
  const raster = projectVisibleOwners(model, catalog, { az, el, w: 128, h: 128, pad: 0.08 });
  const raw = Buffer.alloc(128 * 128 * 4);
  const rawMask = Buffer.alloc(128 * 128 * 4);
  for (let i = 0; i < raster.mask.length; i += 1) {
    const on = raster.mask[i] === 1;
    raw[i * 4] = on ? 200 : 245; raw[i * 4 + 1] = on ? 60 : 245; raw[i * 4 + 2] = 50; raw[i * 4 + 3] = 255;
    const mv = on ? 255 : 0;
    rawMask[i * 4] = mv; rawMask[i * 4 + 1] = mv; rawMask[i * 4 + 2] = mv; rawMask[i * 4 + 3] = 255;
  }
  return {
    photo: await sharp(raw, { raw: { width: 128, height: 128, channels: 4 } }).png().toBuffer(),
    mask: await sharp(rawMask, { raw: { width: 128, height: 128, channels: 4 } }).png().toBuffer(),
  };
}

async function writeSessionFixture(root, sessionId, model) {
  const sessionDir = path.join(root, 'work', sessionId);
  const photosDir = path.join(sessionDir, 'photos');
  const masksDir = path.join(sessionDir, 'masks');
  const loopDir = path.join(sessionDir, 'loop');
  for (const dir of [photosDir, masksDir, loopDir]) fs.mkdirSync(dir, { recursive: true });
  const modelBytes = Buffer.from(`${JSON.stringify(model, null, 2)}\n`);
  fs.writeFileSync(path.join(sessionDir, 'model.brick.json'), modelBytes);
  const views = [
    { id: 'front', az: 0, el: 0 }, { id: 'right', az: 90, el: 0 },
    { id: 'back', az: 180, el: 0 }, { id: 'left', az: 270, el: 0 },
  ];
  const photos = [];
  for (const view of views) {
    const { photo, mask } = await renderPhoto(model, view.az, view.el);
    const file = `${view.id}.png`;
    fs.writeFileSync(path.join(photosDir, file), photo);
    fs.writeFileSync(path.join(masksDir, file), mask);
    const sha = sha256Hex(photo);
    photos.push({
      id: view.id, file, kind: 'exterior', azimuth: view.az, elevation: view.el, roll: 0,
      width: 128, height: 128, sha256: sha,
      foregroundMask: { file, photoSha256: sha, sha256: sha256Hex(mask), method: 'analytic projection', reviewed: true },
    });
  }
  fs.writeFileSync(path.join(loopDir, 'photos.json'), `${JSON.stringify({ format: 'brickbuild-photos', version: '0.2', photos }, null, 2)}\n`);
  return { sessionDir, modelBytes, photos, manifestBytes: fs.readFileSync(path.join(loopDir, 'photos.json')) };
}

function retakeState(patch = {}) {
  return {
    active: true, session: 's1', connection: 'live', pageModelSha: 'm1',
    executors: [RETAKE_KIND, PART_REVIEW_KIND],
    info: {
      ok: true, hasModel: true, session: 's1', modelVersion: { sha: 'm1' }, photoHash: 'ph1',
      photos: [{ id: 'front', file: 'front.png', azimuth: 0, elevation: 0, roll: 0 }],
    },
    ...patch,
  };
}

function summary(overrides = {}) {
  const change = (partId, beforePart, afterPart, afterAt, candidateId = 'h1') => ({
    candidateId, partId, color: 4,
    beforePart, afterPart, beforeAt: '[0,0,0]', afterAt,
    beforeRot: 0, afterRot: 0, beforeUp: '+y', afterUp: '+y', beforeSnot: 1, afterSnot: 1,
  });
  return {
    stage: PART_REVIEW_KIND, ok: true, decision: 'review-candidate', bestId: 'h1',
    params: { partIds: ['target'] },
    baseDecision: 'review-candidate', baseBestId: 'h1', usedFine: true,
    binding: { modelSha: 'm1', photoHash: 'ph1' },
    candidates: [
      { id: 'h1', partId: 'target', beforePart: '3003', afterPart: '3004', rank: 1, baseRank: 2, fineDelta: 0.12, support: 3, regress: 0 },
    ],
    candidateChanges: [change('target', '3003', '3004', '[8,8,0]')],
    retakes: [{ kind: 'exterior', partIds: ['target'], azimuth: 35, elevation: 75, reason: '顶视补拍' }],
    selection: { selectedPartIds: ['target'] },
    truncated: false, candidatesOmitted: 0,
    ...overrides,
  };
}

function multiSummary(ids, overrides = {}) {
  const candidateId = overrides.candidateId || 'H01';
  const color = overrides.color ?? 4;
  const changes = ids.map((partId) => ({
    candidateId, partId, color,
    beforePart: '3004', afterPart: '3023',
    beforeAt: '[0,3,0]', afterAt: '[0,3,0]',
    beforeRot: 0, afterRot: 0, beforeUp: '+y', afterUp: '+y', beforeSnot: 0, afterSnot: 0,
  }));
  return {
    stage: PART_REVIEW_KIND, ok: true, decision: 'review-candidate', bestId: candidateId,
    params: { partIds: ['a', 'b', 'c'] },
    binding: { modelSha: overrides.modelSha || 'm1', photoHash: overrides.photoHash || 'ph1' },
    candidates: [{ id: candidateId, rank: 1, baseRank: 3, fineDelta: 0.1, support: 3, regress: 0 }],
    candidateChanges: changes,
    retakes: [{ kind: 'exterior', partIds: ['a', 'b'], azimuth: 35, elevation: 75, reason: '顶视补拍' }],
    selection: { selectedPartIds: ['a', 'b', 'c'] },
    truncated: false, candidatesOmitted: 0,
    ...overrides,
  };
}

test('43D-1: 实测角度严格输入；断连/无执行器/页面换版不误导，过期复核不挡登记', () => {
  assert.deepEqual(parseMeasuredAngles({ azimuth: '35', elevation: '75', roll: '-12' }),
    { ok: true, value: { azimuth: 35, elevation: 75, roll: -12 } });
  for (const raw of [
    {}, { azimuth: 0, elevation: 0, roll: '' }, { azimuth: ' ', elevation: 0, roll: 0 },
    { azimuth: 360.1, elevation: 0, roll: 0 }, { azimuth: 0, elevation: -91, roll: 0 },
    { azimuth: 0, elevation: 0, roll: 181 }, { azimuth: 'NaN', elevation: 0, roll: 0 },
  ]) {
    const parsed = parseMeasuredAngles(raw);
    assert.equal(parsed.ok, false, JSON.stringify(raw));
    assert.ok(parsed.message);
  }
  assert.deepEqual(reviewScopeOf({ params: { partIds: ['target'] } }), { mode: 'manual', params: { partIds: ['target'] }, label: '指定实例（target）' });
  assert.deepEqual(reviewScopeOf({ params: { autoTargets: true } }).params, { autoTargets: true });

  const ok = analyzeRetakeState(retakeState());
  assert.equal(ok.canSubmit, true);
  for (const [name, patch] of [
    ['断连', { connection: 'down' }],
    ['无执行器', { executors: [] }],
    ['页面模型不一致', { pageModelSha: 'old' }],
    ['无模型', { info: { ...retakeState().info, hasModel: false } }],
    ['无清单', { info: { ...retakeState().info, photos: [{ file: 'x.png' }] } }],
  ]) {
    const view = analyzeRetakeState(retakeState(patch));
    assert.equal(view.canSubmit, false, name);
    assert.ok(view.blockers.length, name);
  }
  // 旧复核过期、未登记照片造成的普通复核阻断不影响补拍登记入口。
  const stale = analyzeRetakeState(retakeState({ tasks: [{ kind: PART_REVIEW_KIND, inputVersionCurrent: false }] }));
  assert.equal(stale.canSubmit, true);
  assert.equal(analyzeRetakeState(retakeState({ pending: { sha256: 'a'.repeat(64), modelSha: 'm2' } })).pendingStale, true);
});

test('43D-2: 同一件换 H 编号可对齐；不同件复用 H 编号不得合并', () => {
  const before = summary();
  const after = summary({
    bestId: 'h9', baseBestId: 'h9',
    candidates: [{ ...before.candidates[0], id: 'h9', rank: 2, baseRank: 2, fineDelta: 0.02, support: 1, regress: 1 }],
    candidateChanges: [before.candidateChanges[0].candidateId === 'h1'
      ? { ...before.candidateChanges[0], candidateId: 'h9' }
      : before.candidateChanges[0]],
  });
  const samePart = compareReviewSnapshots(before, after);
  assert.equal(samePart.comparable, true, JSON.stringify(samePart.notes));
  assert.equal(samePart.rows.length, 1);
  assert.equal(samePart.rows[0].before.candidateId, 'h1');
  assert.equal(samePart.rows[0].after.candidateId, 'h9');
  assert.notEqual(retakeChangeKey(before.candidateChanges[0]), '');

  const other = {
    ...before.candidateChanges[0],
    candidateId: 'h1', partId: 'sibling', afterPart: '3023', afterAt: '[10,10,0]',
  };
  const reuse = compareReviewSnapshots(before, summary({
    candidates: [
      { ...before.candidates[0], rank: 1 },
      { ...before.candidates[0], id: 'h2', rank: 2 },
    ],
    candidateChanges: [
      { ...before.candidateChanges[0], candidateId: 'h1' },
      { ...other, candidateId: 'h2' },
    ],
  }));
  assert.equal(reuse.comparable, true, JSON.stringify(reuse.notes));
  assert.equal(reuse.rows.length, 2, '同一 H 编号被两件复用时必须拆成两行');
  assert.ok(reuse.rows.some((r) => r.label.includes('target')));
  assert.ok(reuse.rows.some((r) => r.label.includes('sibling')));

  const truncated = compareReviewSnapshots(before, summary({ truncated: true, candidatesOmitted: 2 }));
  assert.equal(truncated.comparable, false);
  assert.ok(truncated.notes.some((n) => /截断|省略/.test(n)));
  const differentScope = compareReviewSnapshots(before, after, { beforeScope: reviewScopeOf({ params: { partIds: ['target'] } }), afterScope: reviewScopeOf({ params: { autoTargets: true } }) });
  assert.equal(differentScope.comparable, false);
  assert.ok(differentScope.notes.some((n) => /复核范围/.test(n)));
  const insufficient = compareReviewSnapshots(before, summary({ decision: 'insufficient', bestId: null, candidates: [], candidateChanges: [] }));
  assert.equal(insufficient.comparable, false);
  assert.ok(insufficient.notes.some((n) => /证据不足|弃权|没有候选/.test(n)));
  assert.equal(insufficient.identityAccepted, false);
  assert.equal(insufficient.applied, 0);
});

test('43D-2b: 完整候选方案整组对齐，共享单件不等于同一方案', () => {
  const before = multiSummary(['a', 'b', 'c']);
  const after = multiSummary(['a', 'c'], { candidateId: 'H07', photoHash: 'ph2' });
  const different = compareReviewSnapshots(before, after);
  assert.equal(different.comparable, false, '仅共享 a/c 不等于同一候选完整方案');
  assert.equal(different.rows.length, 2);
  assert.ok(different.notes.some((n) => /新增|未再入榜/.test(n)), JSON.stringify(different.notes));
  assert.ok(different.rows.some((r) => r.status === 'added'));
  assert.ok(different.rows.some((r) => r.status === 'removed'));

  const other = multiSummary(['c'], { candidateId: 'H09', photoHash: 'ph2' });
  const noShared = compareReviewSnapshots(before, other);
  assert.equal(noShared.comparable, false);
  assert.match(noShared.notes.join(' '), /新增|未再入榜/);
  assert.equal(noShared.rows.filter((r) => r.status === 'added' || r.status === 'removed').length, 2);

  const reversed = compareReviewSnapshots(before, multiSummary(['c', 'b', 'a'], { candidateId: 'H99', photoHash: 'ph2' }));
  assert.equal(reversed.comparable, true, JSON.stringify(reversed.notes));
  assert.equal(reversed.rows.length, 1);
  assert.equal(reversed.rows[0].before.candidateId, 'H01');
  assert.equal(retakeCandidateKey(multiSummary(['a', 'b']).candidateChanges), retakeCandidateKey(multiSummary(['b', 'a']).candidateChanges));
  const dupA = multiSummary(['a', 'a', 'b']).candidateChanges;
  const dupB = multiSummary(['b', 'a', 'a']).candidateChanges;
  assert.equal(retakeCandidateKey(dupA), retakeCandidateKey(dupB), '重复签名必须按重数保留且顺序无关');

  const numericColor = compareReviewSnapshots(before, multiSummary(['a', 'b', 'c'], { candidateId: 'H07', photoHash: 'ph2', color: '4' }));
  assert.equal(numericColor.comparable, true, '数字颜色 4 与字符串 "4" 必须视为同一颜色');
  const incomplete = multiSummary(['a', 'b', 'c'], { candidateId: 'H07', photoHash: 'ph2' });
  delete incomplete.candidateChanges[0].afterRot;
  assert.equal(compareReviewSnapshots(before, incomplete).comparable, false, '位姿不全不得宣称精确比对');
  assert.equal(compareReviewSnapshots(before, multiSummary(['a', 'b', 'c'], { modelSha: 'm2', photoHash: 'ph2' })).comparable, false);
  assert.equal(compareReviewSnapshots(before, multiSummary(['a', 'b', 'c'], { photoHash: 'ph2' }), {
    beforeScope: reviewScopeOf({ params: { partIds: ['a', 'b', 'c'] } }),
    afterScope: reviewScopeOf({ params: { partIds: ['a', 'b'] } }),
  }).comparable, false);

  const reasonOnly = compareReviewSnapshots(before, multiSummary(['a', 'b', 'c'], {
    candidateId: 'H07', photoHash: 'ph2',
    retakes: [{ kind: 'exterior', partIds: ['b', 'a'], azimuth: 35, elevation: 75, reason: 'H07 顶视再补拍' }],
  }));
  assert.equal(reasonOnly.suggestionRows.length, 1, '理由文案与候选编号变化不应让同一机位变成新建议');
  assert.equal(reasonOnly.comparable, true);
});

test('43D-3: 真实 Chromium：上传→登记→回读→重新复核→对比，重复/失效保护', {
  skip: !CHROME && '缺少 Chrome/Edge，跳过真浏览器验证',
}, async (t) => {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  const cleanups = [];
  t.after(async () => {
    await browser.close().catch(() => {});
    for (const fn of cleanups.reverse()) await fn().catch(() => {});
  });

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-43d-retake-'));
  const model = fixtureModel();
  const fx = await writeSessionFixture(root, 'retake-ui', model);
  await buildViewer(root);
  const app = await startFromArgs(['--session', 'retake-ui', '--port', '0', '--root', root, '--poll-ms', '120'], { root, log: quietLog });
  cleanups.push(async () => { await app.close(); fs.rmSync(root, { recursive: true, force: true }); });
  assert.ok(app.tasks.executors.includes(RETAKE_KIND));
  assert.ok(app.tasks.executors.includes(PART_REVIEW_KIND));
  const base = `http://127.0.0.1:${app.port}`;
  const info0 = await waitFor(async () => {
    const r = await httpJson(base, 'GET', '/api/info');
    return r.body?.hasModel && r.body?.photoHash ? r.body : null;
  });
  assert.equal(info0.photos.length, 4);

  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(String(err)));
  await page.goto(`${base}/?session=retake-ui`);
  await page.waitForSelector('#sl-part-review:not([hidden])', { timeout: 20000 });
  await page.waitForFunction(() => !document.querySelector('#spr-manual-run')?.disabled, null, { timeout: 20000 });
  await page.click('#spr-retake > summary');

  // 补拍前必须先有一次真实成功复核，才能留存同模型同范围快照。
  await page.fill('#spr-manual', 'target');
  await page.click('#spr-manual-run');
  await page.waitForSelector('#spr-output [data-spr-candidate]', { timeout: 90000 });
  const beforeTask = await waitFor(async () => {
    const r = await httpJson(base, 'GET', `/api/tasks?kind=${PART_REVIEW_KIND}`);
    const rows = r.body?.tasks || [];
    return rows.slice().reverse().find((t) => t.status === 'ok' && t.result?.stage === PART_REVIEW_KIND && t.result?.ok === true) || null;
  });
  assert.deepEqual(beforeTask.params, { partIds: ['target'] });
  assert.ok(beforeTask.result.candidates.length > 0);
  const beforeManifest = path.join(fx.sessionDir, 'loop', 'photos.json');

  // 空白角度不得当作 0，也不能生成任何登记任务。
  await page.check('#spr-retake-confirm');
  await page.click('#spr-retake-run');
  await page.waitForFunction(() => /未填写/.test(document.querySelector('#spr-retake-status')?.textContent || ''), null, { timeout: 10000 });
  assert.equal((await httpJson(base, 'GET', `/api/tasks?kind=${RETAKE_KIND}`)).body.tasks.length, 0);

  const angles = { azimuth: 35, elevation: 75, roll: -12 };
  const { photo: retakeBytes } = await renderPhoto(model, angles.azimuth, angles.elevation);
  const retakeSha = sha256Hex(retakeBytes);
  await page.evaluate(() => {
    window.__sprUploadInvalidated = false;
    const node = document.querySelector('#spr-guide');
    new MutationObserver(() => {
      if (/补拍照片已上传/.test(node.textContent || '')) window.__sprUploadInvalidated = true;
    }).observe(node, { childList: true, subtree: true, characterData: true });
  });
  // 登记连续两次由浏览器代理注入失败，验证清空拦截、每次提交新角度、只上传一次。
  let registrationFailuresRemaining = 2;
  const registerAttempts = [];
  let uploadRequests = 0;
  page.on('request', (req) => {
    if (req.method() === 'POST' && new URL(req.url()).pathname === '/api/photos') uploadRequests += 1;
  });
  await page.route('**/api/tasks', async (route) => {
    const req = route.request();
    let body = {};
    try { body = JSON.parse(req.postData() || '{}'); } catch { /* keep empty */ }
    if (req.method() === 'POST' && body.kind === RETAKE_KIND && body.params?.photoSha256 === retakeSha) {
      registerAttempts.push({ ...body.params });
      if (registrationFailuresRemaining > 0) {
        registrationFailuresRemaining -= 1;
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ ok: false, error: { code: 'injected-register-failure', message: '测试注入的登记失败' } }),
        });
        return;
      }
    }
    await route.continue();
  });
  await page.setInputFiles('#spr-retake-file', { name: 'retake-top.png', mimeType: 'image/png', buffer: retakeBytes });
  await page.fill('#spr-retake-az', String(angles.azimuth));
  await page.fill('#spr-retake-el', String(angles.elevation));
  await page.fill('#spr-retake-roll', String(angles.roll));
  await page.check('#spr-retake-confirm');
  await page.click('#spr-retake-run');
  await page.waitForFunction(() => /未全部完成/.test(document.querySelector('#spr-retake-status')?.textContent || ''), null, { timeout: 120000 });
  assert.match(await page.locator('#spr-retake-status').innerText(), /登记/);
  assert.equal(await page.locator('#spr-retake-continue').isVisible(), true, '登记失败后应保留继续登记入口');
  assert.equal((await httpJson(base, 'GET', `/api/tasks?kind=${RETAKE_KIND}`)).body.tasks.length, 0, '注入失败时不应创建登记任务');

  // 清空角度后点继续登记必须被拦截，不能回退到上一次的角度，也不能重复上传/建任务。
  for (const id of ['az', 'el', 'roll']) await page.fill(`#spr-retake-${id}`, '');
  await page.click('#spr-retake-continue');
  await page.waitForFunction(() => /未填写/.test(document.querySelector('#spr-retake-status')?.textContent || ''), null, { timeout: 10000 });
  assert.equal(registerAttempts.length, 1, '清空角度不得发起登记');
  assert.equal(uploadRequests, 1, '清空角度拦截时不得重复上传');

  const angleInputId = { azimuth: 'az', elevation: 'el', roll: 'roll' };
  const retryAngles = { azimuth: 42, elevation: 72, roll: -6 };
  for (const field of ['azimuth', 'elevation', 'roll']) await page.fill(`#spr-retake-${angleInputId[field]}`, String(retryAngles[field]));
  await page.click('#spr-retake-continue');
  await page.waitForFunction(() => /未全部完成/.test(document.querySelector('#spr-retake-status')?.textContent || ''), null, { timeout: 120000 });
  assert.match(await page.locator('#spr-retake-status').innerText(), /登记/);
  assert.equal(registerAttempts.length, 2, '继续登记必须使用这次填写的新角度');
  assert.equal(uploadRequests, 1, '再次登记失败仍不得重复上传');

  const finalAngles = { azimuth: 58, elevation: 68, roll: -3 };
  for (const field of ['azimuth', 'elevation', 'roll']) await page.fill(`#spr-retake-${angleInputId[field]}`, String(finalAngles[field]));
  await page.click('#spr-retake-continue');
  await page.waitForFunction(() => /均完成/.test(document.querySelector('#spr-retake-status')?.textContent || ''), null, { timeout: 120000 });
  const status = await page.locator('#spr-retake-status').innerText();
  assert.match(status, /均完成/, status);
  assert.equal(await page.evaluate(() => window.__sprUploadInvalidated), true, '上传后旧结论必须立即失效');
  assert.equal(uploadRequests, 1, '继续登记不得重复上传');
  assert.deepEqual(registerAttempts, [
    { photoSha256: retakeSha, ...angles },
    { photoSha256: retakeSha, ...retryAngles },
    { photoSha256: retakeSha, ...finalAngles },
  ], '首轮与两次重试必须各自提交当次明确填写的角度，不得复用过期值');

  const registerTasks = (await httpJson(base, 'GET', `/api/tasks?kind=${RETAKE_KIND}`)).body.tasks;
  assert.equal(registerTasks.length, 1, '三次提交中只有成功的一次实际登记');
  const register = registerTasks[registerTasks.length - 1];
  assert.equal(register.status, 'ok');
  assert.equal(register.result.stage, RETAKE_KIND);
  assert.equal(register.result.ok, true);
  assert.deepEqual(register.params, { photoSha256: retakeSha, ...finalAngles });
  assert.equal(register.result.kind, 'top');
  assert.equal(register.result.photoSha256, retakeSha);
  const info1 = await waitFor(async () => {
    const r = await httpJson(base, 'GET', '/api/info');
    const hit = r.body?.photos?.find((p) => p.sha256 === retakeSha);
    return hit ? hit : null;
  });
  assert.equal(info1.id, register.result.photoId);
  for (const field of ['azimuth', 'elevation', 'roll']) assert.equal(info1[field], finalAngles[field]);
  const manifestAfter = JSON.parse(fs.readFileSync(beforeManifest, 'utf8'));
  assert.equal(manifestAfter.photos.length, 5);
  assert.equal(manifestAfter.photos[4].id, register.result.photoId);
  for (const field of ['azimuth', 'elevation', 'roll']) assert.equal(manifestAfter.photos[4][field], finalAngles[field]);
  assert.equal(manifestAfter.photos[4].poseSource, 'measured');
  assert.equal(manifestAfter.photos[4].angleSource, 'manual-measured');

  const reviewTasks = (await httpJson(base, 'GET', `/api/tasks?kind=${PART_REVIEW_KIND}`)).body.tasks;
  const afterTask = reviewTasks[reviewTasks.length - 1];
  assert.equal(afterTask.status, 'ok');
  assert.equal(afterTask.result.ok, true);
  assert.deepEqual(afterTask.params, { partIds: ['target'] }, '登记后必须沿用原复核模式/范围');
  assert.notEqual(afterTask.result.binding.photoHash, beforeTask.result.binding.photoHash);
  assert.equal(afterTask.result.binding.modelSha, beforeTask.result.binding.modelSha);
  assert.equal(afterTask.result.applied, 0);
  assert.equal(afterTask.result.identityAccepted, false);

  const compare = await page.locator('[data-spr-retake-compare]').innerText();
  assert.match(compare, /补拍前/);
  assert.match(compare, /补拍后/);
  assert.match(compare, /identityAccepted=false/);
  assert.match(compare, /applied=0/);
  assert.match(compare, /精细几何/);
  assert.match(compare, /usedFine/);
  assert.match(compare, /rank [\s\S]*baseRank [\s\S]*fineDelta/);
  assert.match(compare, /按实例号 \+ 件号 \+ 真实位姿对齐/);
  assert.doesNotMatch(compare, /确认身份|可交付|已提升/);

  // 已登记摘要不得重复写：服务端拒绝，清单条目数不变。
  const info2 = (await httpJson(base, 'GET', '/api/info')).body;
  const duplicate = await httpJson(base, 'POST', '/api/tasks', {
    kind: RETAKE_KIND,
    expect: { modelSha: info2.modelVersion.sha, photoHash: info2.photoHash },
    params: { photoSha256: retakeSha, ...finalAngles },
  });
  const duplicateRun = await httpJson(base, 'POST', `/api/tasks/${duplicate.body.task.id}/run`);
  assert.equal(duplicateRun.body.task.status, 'failed');
  assert.match(duplicateRun.body.task.error?.message || '', /已登记|已存在|重复/);
  assert.equal(JSON.parse(fs.readFileSync(beforeManifest, 'utf8')).photos.length, 5);
  assert.equal(fs.readFileSync(path.join(fx.sessionDir, 'model.brick.json')).equals(fx.modelBytes), true);

  // 第二次补拍必须从当前成功复核重新取快照，比较绑定到第二次照片/任务，不能沿用第一次。
  const angles2 = { azimuth: 125, elevation: 60, roll: 8 };
  const { photo: retakeBytes2 } = await renderPhoto(model, angles2.azimuth, angles2.elevation);
  const retakeSha2 = sha256Hex(retakeBytes2);
  assert.notEqual(retakeSha2, retakeSha);
  await page.setInputFiles('#spr-retake-file', { name: 'retake-side.png', mimeType: 'image/png', buffer: retakeBytes2 });
  await page.fill('#spr-retake-az', String(angles2.azimuth));
  await page.fill('#spr-retake-el', String(angles2.elevation));
  await page.fill('#spr-retake-roll', String(angles2.roll));
  await page.check('#spr-retake-confirm');
  // 第二轮登记成功后注入一次 /api/info 读失败，再用错误回读验证「重跑复核」不会绕过 SHA/ID/角度核对。
  let failNextInfoRead = false;
  let misreportNextInfo = false;
  await page.route('**/api/tasks/*/run', async (route) => {
    const response = await route.fetch();
    let body = null;
    try { body = await response.json(); } catch { /* keep null */ }
    if (body?.task?.kind === RETAKE_KIND && body.task.status === 'ok'
      && body.task.result?.photoSha256 === retakeSha2) failNextInfoRead = true;
    await route.fulfill({ response, body: JSON.stringify(body) });
  });
  await page.route('**/api/info', async (route) => {
    if (failNextInfoRead) {
      failNextInfoRead = false;
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ ok: false, error: { code: 'injected-info-failure', message: '测试注入的登记回读失败' } }),
      });
      return;
    }
    if (misreportNextInfo) {
      misreportNextInfo = false;
      const response = await route.fetch();
      let body = null;
      try { body = await response.json(); } catch { /* keep null */ }
      const row = body?.photos?.find((p) => p.sha256 === retakeSha2);
      if (row) row.azimuth = angles2.azimuth + 1;
      await route.fulfill({ response, body: JSON.stringify(body) });
      return;
    }
    await route.continue();
  });
  await page.click('#spr-retake-run');
  await page.waitForFunction(() => /登记回读/.test(document.querySelector('#spr-retake-status')?.textContent || ''), null, { timeout: 120000 });
  assert.equal(await page.locator('#spr-retake-continue').innerText(), '重跑复核（不重复登记）');
  const reviewCountBeforeRerun = (await httpJson(base, 'GET', `/api/tasks?kind=${PART_REVIEW_KIND}`)).body.tasks.length;

  misreportNextInfo = true;
  await page.click('#spr-retake-continue');
  await page.waitForFunction(() => /登记回读失败/.test(document.querySelector('#spr-retake-status')?.textContent || ''), null, { timeout: 120000 });
  assert.equal((await httpJson(base, 'GET', `/api/tasks?kind=${PART_REVIEW_KIND}`)).body.tasks.length, reviewCountBeforeRerun,
    '回读 SHA/ID/实测角不一致时不得创建复核任务');

  await page.click('#spr-retake-continue');
  await page.waitForFunction(() => /均完成/.test(document.querySelector('#spr-retake-status')?.textContent || ''), null, { timeout: 120000 });
  const finalInfo = (await httpJson(base, 'GET', '/api/info')).body;
  const finalReviewTasks = (await httpJson(base, 'GET', `/api/tasks?kind=${PART_REVIEW_KIND}`)).body.tasks;
  const finalReview = finalReviewTasks[finalReviewTasks.length - 1];
  const compareFinal = page.locator('[data-spr-retake-compare]');
  assert.equal(await compareFinal.getAttribute('data-spr-compare-photo'), finalInfo.photoHash);
  assert.equal(await compareFinal.getAttribute('data-spr-before-photo'), info2.photoHash);
  assert.equal(await compareFinal.getAttribute('data-spr-compare-task'), finalReview.id);
  assert.notEqual(await compareFinal.getAttribute('data-spr-before-photo'), await compareFinal.getAttribute('data-spr-compare-photo'));
  assert.equal(JSON.parse(fs.readFileSync(beforeManifest, 'utf8')).photos.length, 6);
  assert.equal(uploadRequests, 2);

  // 换模型后旧复核结论与补拍比较、成功提示都必须撤下。
  app.store.writeModel({ ...model, meta: { ...model.meta, name: 'phase43-retake-v2' } });
  await page.waitForFunction(() => /旧复核结论已失效|复核结论的模型版本与当前会话不一致/.test(document.querySelector('#spr-guide')?.textContent || ''), null, { timeout: 20000 });
  await page.waitForFunction(() => {
    const node = document.querySelector('[data-spr-retake-compare]');
    const status = document.querySelector('#spr-retake-status')?.textContent || '';
    return (!node || node.innerHTML.trim() === '') && !/均完成/.test(status);
  }, null, { timeout: 20000 });
  assert.equal(await page.locator('#spr-output [data-spr-candidate]').count(), 0);
  assert.deepEqual(pageErrors, []);

  // 390px 窄屏仍不横向溢出；候选键盘切换仍保留。
  await page.setViewportSize({ width: 390, height: 844 });
  const narrow = await page.evaluate(() => {
    const host = document.querySelector('#spr-retake');
    return { overflow: host.scrollWidth > host.clientWidth + 2, angleColumns: getComputedStyle(document.querySelector('.spr-retake-angles')).gridTemplateColumns };
  });
  assert.equal(narrow.overflow, false);
  assert.equal(narrow.angleColumns.split(' ').length, 1);
  await page.close();
});
