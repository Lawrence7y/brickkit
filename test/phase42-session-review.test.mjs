// Phase 42D：网页本地会话中的真实零件复核、疑点定位、前后对比与补拍。
//
// 覆盖：
//   ① 白名单执行器的严格参数、私有路径清洗、紧凑摘要与只读边界；
//   ② 版本/断连/过期任务使旧成功结论失效的纯状态判定；
//   ③ 真实 session-serve + Chromium：真实手动复核、候选切换、窄屏键盘、只读；
//   ④ 注入报告只用于验证弃权 UI 分支；自动入口仍走真实 reviewPartHypotheses。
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
import { mergeCatalogParts } from '../src/core/core.js';
import { STRICT_OPTS } from '../src/core/convert/trial-substitutions.js';
import { validate } from '../src/core/core.js';
import { projectVisibleOwners } from '../src/core/repair/visibility.js';
import { reviewPartHypotheses } from '../src/core/repair/review-part-hypotheses.js';
import { PART_REVIEW_KIND, analyzePartReviewState } from '../src/viewer/session-part-review.js';
import {
  createPartReviewExecutor, parsePartReviewParams, summarizeReview,
} from '../tools/session-part-review.mjs';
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

async function waitFor(fn, { timeout = 20000, interval = 100 } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const value = await fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  throw new Error('等待超时');
}

function fixtureModel() {
  const b = createBuilder({ catalog, meta: { name: 'phase42-review', front: '+z' } });
  b.add('3001', 1, { id: 'base', at: [0, 0, 0], step: 1 });
  b.add('3003', 4, { id: 'landmark', on: 'base', stud: 0, step: 2 });
  b.add('3004', 4, { id: 'target', on: 'base', stud: 6, step: 2 });
  b.add('3023', 4, { id: 'sibling', on: 'base', stud: 5, step: 3 });
  const model = b.model();
  const check = validate(model, catalog, STRICT_OPTS);
  assert.equal(check.ok, true, `fixture model must be legal: ${JSON.stringify(check.errors)}`);
  return model;
}

async function writeSessionFixture(root, sessionId, model) {
  const sessionDir = path.join(root, 'work', sessionId);
  const photosDir = path.join(sessionDir, 'photos');
  const masksDir = path.join(sessionDir, 'masks');
  const loopDir = path.join(sessionDir, 'loop');
  fs.mkdirSync(photosDir, { recursive: true });
  fs.mkdirSync(masksDir, { recursive: true });
  fs.mkdirSync(loopDir, { recursive: true });
  const modelFile = path.join(sessionDir, 'model.brick.json');
  const modelBytes = Buffer.from(`${JSON.stringify(model, null, 2)}\n`);
  fs.writeFileSync(modelFile, modelBytes);
  const views = [
    { id: 'front', az: 0, el: 0 }, { id: 'right', az: 90, el: 0 },
    { id: 'back', az: 180, el: 0 }, { id: 'left', az: 270, el: 0 },
  ];
  const photos = [];
  for (const view of views) {
    const raster = projectVisibleOwners(model, catalog, { az: view.az, el: view.el, w: 128, h: 128, pad: 0.08 });
    const raw = Buffer.alloc(128 * 128 * 4);
    const rawMask = Buffer.alloc(128 * 128 * 4);
    for (let i = 0; i < raster.mask.length; i += 1) {
      const on = raster.mask[i] === 1;
      raw[i * 4] = on ? 200 : 245; raw[i * 4 + 1] = on ? 60 : 245; raw[i * 4 + 2] = on ? 50 : 245; raw[i * 4 + 3] = 255;
      const mv = on ? 255 : 0;
      rawMask[i * 4] = mv; rawMask[i * 4 + 1] = mv; rawMask[i * 4 + 2] = mv; rawMask[i * 4 + 3] = 255;
    }
    const photo = await sharp(raw, { raw: { width: 128, height: 128, channels: 4 } }).png().toBuffer();
    const mask = await sharp(rawMask, { raw: { width: 128, height: 128, channels: 4 } }).png().toBuffer();
    const file = `${view.id}.png`;
    fs.writeFileSync(path.join(photosDir, file), photo);
    fs.writeFileSync(path.join(masksDir, file), mask);
    photos.push({
      id: view.id, file, kind: 'exterior', azimuth: view.az, elevation: view.el, roll: 0,
      width: 128, height: 128, sha256: sha256Hex(photo),
      foregroundMask: { file, photoSha256: sha256Hex(photo), sha256: sha256Hex(mask), method: 'analytic projection', reviewed: true },
    });
  }
  fs.writeFileSync(path.join(loopDir, 'photos.json'), `${JSON.stringify({ format: 'brickbuild-photos', version: '0.2', photos }, null, 2)}\n`);
  return { sessionDir, modelBytes, photos };
}

function baseReviewState(overrides = {}) {
  const task = {
    id: 'task-000001', kind: PART_REVIEW_KIND, status: 'ok', inputVersionCurrent: true,
    result: {
      stage: PART_REVIEW_KIND,
      ok: true,
      binding: { modelSha: 'm1', photoHash: 'ph1' },
      decision: 'ambiguous', candidates: [], suspects: [],
    },
  };
  return {
    active: true,
    executors: [PART_REVIEW_KIND],
    connection: 'live',
    pageModelSha: 'm1',
    info: {
      ok: true, hasModel: true, modelVersion: { sha: 'm1' }, photoHash: 'ph1',
      photos: [{ id: 'a', file: 'a.png', azimuth: 0, elevation: 0, roll: 0 }],
    },
    tasks: [task],
    ...overrides,
  };
}

function fakeReport() {
  return {
    ok: true,
    errors: [{ code: 'tiny', msg: 'secret /private/model.brick.json 已折叠' }],
    warnings: [],
    limitations: ['只供人工复核'],
    stats: { inputs: { partIds: ['target'] } },
    physical: {
      hypotheses: [{
        id: 'h1', changes: [{ partId: 'target', after: { part: '3004', at: [8, 8, 0] } }],
      }],
      stats: { evaluated: 1, truncated: true }, blocked: [],
    },
    ranking: { decision: 'review-candidate', bestId: 'h1', ranked: [{ id: 'h1', support: 3, regress: 0, views: 4, verdict: 'improved' }], reasons: [] },
    retakes: { suggestions: [{ kind: 'detail', partIds: ['target'], reason: '接口特写' }] },
    selection: { selectedPartIds: ['target'], suspects: [{ partId: 'target', score: 0.8, views: 4, reasons: ['四个独立视角'] }], blocked: ['实例已锁定'], reasons: ['锁定原因'] },
    fineGeometry: { available: true, rows: [{ id: 'target', delta: 0.1, support: 2, regress: 0, views: 3 }], limitations: [] },
  };
}

test('42D-1: 参数白名单、路径清洗与紧凑摘要', () => {
  assert.deepEqual(parsePartReviewParams({ autoTargets: true }), { mode: 'auto', options: { autoTargets: true } });
  assert.deepEqual(parsePartReviewParams({ partIds: ['p1', 'p2'] }), { mode: 'manual', options: { partIds: ['p1', 'p2'] } });
  for (const params of [
    { dir: '/private' }, { model: { parts: [] } }, { command: 'rm -rf' },
    { autoTargets: true, partIds: ['p1'] }, { autoTargets: false },
    { partIds: ['p1', '../p2'] }, { partIds: ['p1', 'p1'] },
    { autoTargets: true, maxTrials: 99 }, { autoTargets: true, path: 'C:\\secret' },
  ]) {
    assert.throws(() => parsePartReviewParams(params), (err) => err?.code === 'invalid-review-params');
  }
  const model = { parts: [{ id: 'target', part: '3001', at: [0, 0, 0], locked: true }] };
  const binding = { modelSha: 'a'.repeat(64), photoHash: 'b'.repeat(64) };
  const summary = summarizeReview(fakeReport(), model, binding, { mode: 'manual' });
  assert.equal(summary.applied, 0);
  assert.equal(summary.identityAccepted, false);
  assert.equal(summary.ok, true);
  assert.equal(summary.truncated, true);
  assert.deepEqual(summary.candidates[0].afterPart, '3004');
  assert.equal(summary.candidates[0].support, 3);
  assert.equal(summary.suspects[0].partId, 'target');
  assert.equal(summary.lockedRows[0].locked, true);
  assert.equal(summary.selection.blocked, true);
  assert.ok(summary.blockedReasons.includes('锁定原因'));
  assert.deepEqual(summary.retakes[0].partIds, ['target']);
  const serialized = JSON.stringify(summary);
  assert.doesNotMatch(serialized, /\/private|C:\\secret/);
  assert.ok(!('frames' in summary) && !('context' in summary));
});

test('42D-2: 版本变化、断连、过期任务和页面版本不一致都会让旧结论失效', () => {
  const ok = analyzePartReviewState(baseReviewState());
  assert.equal(ok.canSubmit, true);
  assert.ok(ok.result);
  for (const [name, patch] of [
    ['模型换版', { info: { ...baseReviewState().info, modelVersion: { sha: 'm2' } } }],
    ['照片换版', { info: { ...baseReviewState().info, photoHash: 'ph2' } }],
    ['断连', { connection: 'down' }],
    ['页面模型不同', { pageModelSha: 'old-page' }],
    ['任务过期', { tasks: [{ ...baseReviewState().tasks[0], inputVersionCurrent: false }] }],
    ['执行器缺失', { executors: [] }],
  ]) {
    const view = analyzePartReviewState(baseReviewState(patch));
    assert.equal(view.result, null, `${name} 后旧结论必须失效`);
    assert.ok(view.invalidReasons.length || view.blockers.length, name);
    if (['断连', '页面模型不同'].includes(name)) assert.equal(view.canSubmit, false, `${name} 后不得提交新任务`);
    if (name === '任务过期') assert.equal(view.canSubmit, true, '旧任务过期后仍应按新版本重跑');
  }
  const stale = analyzePartReviewState(baseReviewState({ tasks: [{ ...baseReviewState().tasks[0], status: 'stale' }] }));
  assert.equal(stale.result, null);
  const failedResult = analyzePartReviewState(baseReviewState({
    tasks: [{ ...baseReviewState().tasks[0], result: { ...baseReviewState().tasks[0].result, ok: false, errors: [{ code: 'part-ids-unknown', msg: '实例不在模型中' }] } }],
  }));
  assert.equal(failedResult.result, null);
  assert.ok(failedResult.failure);
  assert.match(failedResult.failure.error.message, /实例不在模型中/);

  const uncalibrated = analyzePartReviewState(baseReviewState({
    info: { ...baseReviewState().info, photos: [{ id: 'a', file: 'a.png', azimuth: 0, elevation: 0 }] },
  }));
  assert.equal(uncalibrated.canSubmit, false);
  assert.match(uncalibrated.blockers.join(' '), /真实机位标定/);
});

test('42D-3: 真实 Chromium + 真实手动复核、自动入口、弃权、版本切换与只读', {
  skip: !CHROME && '缺少 Chrome/Edge，跳过真浏览器验证',
}, async (t) => {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  const cleanups = [];
  t.after(async () => {
    await browser.close().catch(() => {});
    for (const fn of cleanups.reverse()) await fn().catch(() => {});
  });

  // —— A：默认 session-serve 白名单（真实 reviewPartHypotheses，无注入替身）——
  const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-42d-real-'));
  const model = fixtureModel();
  const fxA = await writeSessionFixture(rootA, 'review-real', model);
  await buildViewer(rootA);
  const appA = await startFromArgs(['--session', 'review-real', '--port', '0', '--root', rootA, '--poll-ms', '120'], { root: rootA, log: quietLog });
  cleanups.push(async () => { await appA.close(); fs.rmSync(rootA, { recursive: true, force: true }); });
  assert.ok(appA.tasks.executors.includes(PART_REVIEW_KIND));
  const baseA = `http://127.0.0.1:${appA.port}`;
  const infoA = await waitFor(async () => {
    const r = await httpJson(baseA, 'GET', '/api/info');
    return r.body?.hasModel && r.body?.photoHash ? r.body : null;
  });
  assert.ok(infoA.photos.every((p) => Number.isFinite(p.roll)));

  const pageA = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  const pageErrors = [];
  pageA.on('pageerror', (err) => pageErrors.push(String(err)));
  await pageA.goto(`${ baseA }/?session=review-real`);
  await pageA.waitForSelector('#sl-part-review:not([hidden])', { timeout: 20000 });
  await pageA.waitForFunction(() => {
    const b = document.querySelector('#spr-manual-run');
    return b && !b.disabled;
  }, null, { timeout: 20000 });

  // 恶意参数必须在执行器入口被拒，不进入复核阶段。
  const bad = await httpJson(baseA, 'POST', '/api/tasks', {
    kind: PART_REVIEW_KIND, params: { dir: '/etc', command: 'rm', model: {}, maxTrials: 999 },
  });
  assert.equal(bad.status, 201);
  const badRun = await httpJson(baseA, 'POST', `/api/tasks/${bad.body.task.id}/run`);
  assert.equal(badRun.body.task.status, 'failed');
  assert.equal(badRun.body.task.error.code, 'invalid-review-params');

  await pageA.fill('#spr-manual', 'target');
  await pageA.click('#spr-manual-run');
  await pageA.waitForFunction(() => /复核已执行|未能|失败/.test(document.querySelector('#spr-status')?.textContent || ''), null, { timeout: 30000 });
  await pageA.waitForSelector('#spr-output [data-spr-candidate]', { timeout: 30000 });
  const latestA = await waitFor(async () => {
    const r = await httpJson(baseA, 'GET', `/api/tasks?kind=${PART_REVIEW_KIND}`);
    const rows = r.body?.tasks || [];
    const last = rows[rows.length - 1];
    return last?.status === 'ok' && last?.result?.stage === PART_REVIEW_KIND ? last : null;
  });
  assert.deepEqual(latestA.params.partIds, ['target']);
  assert.equal(latestA.result.ok, true);
  assert.equal(latestA.result.applied, 0);
  assert.equal(latestA.result.identityAccepted, false);
  assert.equal(latestA.result.binding.modelSha, infoA.modelVersion.sha);
  assert.equal(latestA.result.binding.photoHash, infoA.photoHash);
  assert.ok(latestA.result.candidates.length > 1);
  assert.ok(latestA.result.candidateCount >= latestA.result.candidates.length);
  assert.ok(Array.isArray(latestA.result.candidateChanges), '后端摘要应提供平坦逐候选变更表');
  assert.deepEqual(latestA.artifacts, []);
  const serializedA = JSON.stringify(latestA);
  assert.doesNotMatch(serializedA, /review-real|bk-42d-real|photosDir|foregroundMask/);
  assert.equal(fs.readFileSync(path.join(fxA.sessionDir, 'model.brick.json')).equals(fxA.modelBytes), true);
  assert.equal(fs.existsSync(path.join(fxA.sessionDir, 'status.json')), false);
  assert.deepEqual((await httpJson(baseA, 'GET', '/api/corrections')).body.corrections, []);
  assert.deepEqual((await httpJson(baseA, 'GET', '/api/artifacts')).body.artifacts, []);

  // 候选切换、键盘与窄屏布局；只读预览不写入模型。
  const beforeFocus = await pageA.evaluate(() => {
    const first = document.querySelector('#spr-output [data-spr-candidate]');
    first?.focus();
    return first?.getAttribute('data-spr-candidate');
  });
  await pageA.keyboard.press('ArrowRight');
  const afterCandidate = await pageA.evaluate(() => ({
    active: document.activeElement?.getAttribute('data-spr-candidate'),
    pressed: document.querySelector('#spr-output [data-spr-candidate][aria-pressed="true"]')?.getAttribute('data-spr-candidate'),
    count: document.querySelectorAll('#spr-output [data-spr-candidate]').length,
  }));
  assert.ok(afterCandidate.count > 1);
  assert.notEqual(afterCandidate.active, beforeFocus);
  assert.equal(afterCandidate.active, afterCandidate.pressed);
  assert.equal(await pageA.locator('#spr-output').getAttribute('aria-live'), null);
  assert.equal(await pageA.locator('#spr-status').getAttribute('aria-live'), 'polite');
  await pageA.setViewportSize({ width: 390, height: 844 });
  const narrow = await pageA.evaluate(() => {
    const el = document.querySelector('#sl-part-review');
    const compare = document.querySelector('#spr-output .spr-compare');
    return {
      overflow: el.scrollWidth > el.clientWidth + 2,
      compareOverflow: compare ? compare.scrollWidth > compare.clientWidth + 2 : false,
    };
  });
  assert.equal(narrow.overflow, false);
  assert.equal(narrow.compareOverflow, false);
  await pageA.setViewportSize({ width: 1280, height: 900 });

  // 真实零件缩略图：不同件号必须拿到不同的已加载图片，失败时才显示「无预览」。
  const thumbCandidate = latestA.result.candidates.find((c) => (latestA.result.candidateChanges || [])
    .some((ch) => ch.candidateId === c.id && ch.beforePart !== ch.afterPart));
  assert.ok(thumbCandidate, '至少应有一个真实换件候选');
  await pageA.click(`[data-spr-candidate="${thumbCandidate.id}"]`);
  await pageA.waitForFunction(() => {
    const imgs = [...document.querySelectorAll('#spr-compare-slot img.spr-thumb-img')];
    const loaded = imgs.filter((img) => img.complete && img.naturalWidth > 0
      && !String(img.src).startsWith('data:image/svg+xml'));
    return loaded.length >= 2 && new Set(loaded.map((img) => img.src)).size >= 2;
  }, null, { timeout: 45000 });
  const thumbInfo = await pageA.evaluate(() => {
    const imgs = [...document.querySelectorAll('#spr-compare-slot img.spr-thumb-img')];
    return {
      total: imgs.length,
      loaded: imgs.filter((img) => img.complete && img.naturalWidth > 0
        && !String(img.src).startsWith('data:image/svg+xml')).length,
      distinct: new Set(imgs.map((img) => img.src)).size,
      noPreview: document.querySelectorAll('#spr-compare-slot .spr-thumb-no:not([hidden])').length,
    };
  });
  assert.ok(thumbInfo.total >= 2 && thumbInfo.loaded >= 2 && thumbInfo.distinct >= 2, JSON.stringify(thumbInfo));
  assert.equal(thumbInfo.noPreview, 0);

  // 多实例复核必须在同一候选里展示所有变更，而不是只画第一件。
  await pageA.fill('#spr-manual', 'target,sibling');
  await pageA.click('#spr-manual-run');
  await pageA.waitForFunction(() => /复核已执行|复核未成功/.test(document.querySelector('#spr-status')?.textContent || ''), null, { timeout: 60000 });
  const multiTask = await waitFor(async () => {
    const r = await httpJson(baseA, 'GET', `/api/tasks?kind=${PART_REVIEW_KIND}`);
    const rows = r.body?.tasks || [];
    const last = rows[rows.length - 1];
    return last?.params?.partIds?.length === 2 ? last : null;
  });
  assert.deepEqual(multiTask.params.partIds, ['target', 'sibling']);
  assert.equal(multiTask.result.ok, true);
  const multiCounts = new Map();
  for (const ch of multiTask.result.candidateChanges || []) multiCounts.set(ch.candidateId, (multiCounts.get(ch.candidateId) || 0) + 1);
  const multiId = [...multiCounts.entries()].find(([, count]) => count >= 2)?.[0];
  assert.ok(multiId, '多实例任务的候选中应含多条变更');
  await pageA.click(`[data-spr-candidate="${multiId}"]`);
  await pageA.waitForFunction(() => document.querySelectorAll('#spr-compare-slot .spr-change').length >= 2, null, { timeout: 20000 });
  const multiChanges = await pageA.evaluate(() => [...document.querySelectorAll('#spr-compare-slot .spr-change')]
    .map((row) => row.textContent || ''));
  assert.ok(multiChanges.some((s) => /rot/.test(s) && /up/.test(s) && /snot/.test(s)));
  assert.ok(multiChanges.some((s) => /定位此实例/.test(s)));

  // 合法但不存在的实例：任务失败时不得弹成功 toast，也不得保留旧成功结论。
  await pageA.evaluate(() => {
    window.__sprToasts = [];
    const original = window.brickkit.toast;
    window.brickkit.toast = (msg, isErr) => {
      window.__sprToasts.push({ msg: String(msg), isErr: Boolean(isErr) });
      return original?.(msg, isErr);
    };
  });
  await pageA.fill('#spr-manual', 'missing_part');
  await pageA.click('#spr-manual-run');
  await pageA.waitForFunction(() => /复核未成功/.test(document.querySelector('#spr-status')?.textContent || ''), null, { timeout: 60000 });
  const failedTaskState = await pageA.evaluate(async () => {
    const data = await (await fetch('/api/tasks?kind=photo-part-review')).json();
    const last = data.tasks[data.tasks.length - 1];
    return { status: last.status, result: last.result, error: last.error, toasts: window.__sprToasts };
  });
  assert.notEqual(failedTaskState.status, 'ok');
  assert.ok(failedTaskState.error || failedTaskState.result?.ok === false);
  assert.equal(failedTaskState.toasts.some((t) => !t.isErr && /完成/.test(t.msg)), false);
  assert.equal(await pageA.locator('#spr-output [data-spr-candidate]').count(), 0);

  // 照片换版：旧任务与旧提示立刻失效，但仍允许按新版本重跑。
  const changedPhoto = await sharp({ create: { width: 64, height: 64, channels: 4, background: '#123456' } }).png().toBuffer();
  fs.writeFileSync(path.join(fxA.sessionDir, 'photos', 'front.png'), changedPhoto);
  await pageA.waitForFunction(() => /照片版本|照片版本已过期/.test(document.querySelector('#spr-guide')?.textContent || ''), null, { timeout: 20000 });
  assert.doesNotMatch(await pageA.locator('#spr-status').innerText(), /复核已执行/);
  assert.equal(await pageA.locator('#spr-manual-run').isDisabled(), false, '旧任务过期后仍应按新版本重跑');

  // 模型换版后旧成功结论必须立刻失效。
  appA.store.writeModel({ ...model, meta: { ...model.meta, name: 'phase42-review-v2' } });
  await pageA.waitForFunction(() => /旧复核结论已失效|复核结论的模型版本与当前会话不一致/.test(document.querySelector('#spr-guide')?.textContent || ''), null, { timeout: 20000 });
  assert.equal(await pageA.locator('#spr-output [data-spr-candidate]').count(), 0);
  assert.match(await pageA.locator('#spr-output').innerText(), /旧结论已失效/);
  assert.deepEqual(pageErrors, []);

  // 离线查看器不得挂载零件复核面板。
  const offline = await browser.newPage();
  await offline.goto(`file:///${path.join(rootA, 'dist', 'viewer.html').replace(/\\/g, '/')}`);
  await offline.waitForFunction(() => document.body.dataset.boot === 'ready', null, { timeout: 20000 });
  const offlineHidden = await offline.evaluate(() => {
    const host = document.getElementById('sl-part-review');
    return !host || host.hidden;
  });
  assert.equal(offlineHidden, true);
  await offline.close();
  await pageA.close();

  // —— B：真实自动入口；仅弃权分支注入一份明确标注的报告 ——
  const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-42d-ui-'));
  const fxB = await writeSessionFixture(rootB, 'review-ui', model);
  await buildViewer(rootB);
  const realReview = async (m, p, c, opts) => reviewPartHypotheses(m, p, c, opts);
  const injectedReview = async (m, p, c, opts) => {
    if (Array.isArray(opts.partIds) && opts.partIds.includes('abstain')) {
      return {
        ok: true, errors: [], warnings: [], limitations: [],
        stats: { inputs: { partIds: ['abstain'] } },
        physical: { hypotheses: [], stats: { evaluated: 0, truncated: false }, blocked: [] },
        ranking: { decision: 'insufficient', bestId: null, ranked: [], reasons: ['no-independent-view'], stats: {}, truncated: false },
        retakes: { suggestions: [], summary: {}, budget: {} },
        selection: { selectedPartIds: ['abstain'], suspects: [], blocked: true, reasons: ['实例已锁定且无独立证据'] },
      };
    }
    return realReview(m, p, c, opts);
  };
  const appB = createSessionServer({
    root: rootB, sessionId: 'review-ui', pollIntervalMs: 120, log: quietLog,
    executors: { [PART_REVIEW_KIND]: createPartReviewExecutor({ review: injectedReview }) },
  });
  await new Promise((resolve, reject) => { appB.server.once('error', reject); appB.server.listen(0, '127.0.0.1', resolve); });
  cleanups.push(async () => { await appB.close(); fs.rmSync(rootB, { recursive: true, force: true }); });
  const baseB = `http://127.0.0.1:${appB.server.address().port}`;
  await waitFor(async () => {
    const r = await httpJson(baseB, 'GET', '/api/info');
    return r.body?.hasModel && r.body?.photoHash ? r.body : null;
  });
  const pageB = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  pageB.on('pageerror', (err) => pageErrors.push(String(err)));
  await pageB.goto(`${baseB}/?session=review-ui`);
  await pageB.waitForSelector('#sl-part-review:not([hidden])', { timeout: 20000 });
  await pageB.waitForFunction(() => !document.querySelector('#spr-auto')?.disabled, null, { timeout: 20000 });
  await pageB.click('#spr-auto');
  await pageB.waitForSelector('#spr-output .spr-result', { timeout: 90000 });
  const autoTask = await waitFor(async () => {
    const r = await httpJson(baseB, 'GET', `/api/tasks?kind=${PART_REVIEW_KIND}`);
    const rows = r.body?.tasks || [];
    return rows.slice().reverse().find((t) => t.status === 'ok' && t.result?.mode === 'auto') || null;
  });
  assert.deepEqual(autoTask.params, { autoTargets: true });
  assert.match(await pageB.locator('#spr-output').innerText(), /target/);

  await pageB.fill('#spr-manual', 'abstain');
  await pageB.click('#spr-manual-run');
  await pageB.waitForFunction(() => /证据不足，已弃权/.test(document.querySelector('#spr-output')?.textContent || ''), null, { timeout: 60000 });
  const abstainOutput = await pageB.locator('#spr-output').innerText();
  assert.match(abstainOutput, /存在锁定\/证据阻断/);
  assert.match(abstainOutput, /缺少独立视角或有效证据/);
  assert.match(abstainOutput, /实例已锁定且无独立证据/);
  const abstainTask = await waitFor(async () => {
    const r = await httpJson(baseB, 'GET', `/api/tasks?kind=${PART_REVIEW_KIND}`);
    const rows = r.body?.tasks || [];
    return rows[rows.length - 1];
  });
  assert.deepEqual(abstainTask.params, { partIds: ['abstain'] });
  assert.equal(abstainTask.result.ok, true);
  assert.equal(abstainTask.result.decision, 'insufficient');
  assert.ok(abstainTask.result.abstentionReasons.includes('no-independent-view'));
  assert.ok(abstainTask.result.blockedReasons.some((r) => /锁定/.test(r)));
  assert.equal(fs.readFileSync(path.join(fxB.sessionDir, 'model.brick.json')).equals(fxA.modelBytes), true);
  assert.deepEqual(pageErrors, []);
  await pageB.close();
});
