// Phase 40D 会话页照片工作流单测与浏览器集成测试。
//
// 覆盖：
//   ① 纯状态机 deriveWorkflowState / analyzeManifestState：无会话隐藏、无模型明示需要初稿、
//      无清单才 init、已有已标定清单严禁覆盖、默认相机不算标定、占位骨架/草稿门禁/版本过期不得误导、
//      未结算纠正阻断、断开恢复入口、导出格式与门禁约束；
//   ② 控制器 createWorkflowController：白名单 5 类任务顺序可达（POST /api/tasks → run）、
//      防重复点击锁、已排队任务复用、409 version-conflict / 403 task-run-disabled /
//      stale / failed / network-error 恢复语义；
//   ③ 真实 createSessionServer + Playwright（若环境具备 Chromium）：
//      无会话隐藏、无模型→有模型→上传→检查→标定→校验→诊断→对账→导出全链、
//      版本换版后门禁锁定、窄屏 390×844 布局无横向溢出、键盘 Tab/方向键与焦点保持、aria-live。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as esbuild from 'esbuild';
import sharp from 'sharp';

import {
  WORKFLOW_KINDS,
  EXPORT_KINDS,
  analyzeManifestState,
  analyzeVersionFreshness,
  deriveStaleAwareStatus,
  deriveWorkflowState,
  findReusableQueuedTask,
  createWorkflowController,
} from '../src/viewer/session-workflow.js';
import { createSessionServer } from '../src/core/session-server.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = [
  process.env.CHROMIUM_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].filter(Boolean).find((p) => fs.existsSync(p));
const quietLog = { log() {}, warn() {}, error() {} };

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
  const css = styleFiles
    .map((f) => path.join(ROOT, f))
    .filter((full) => fs.existsSync(full))
    .map((full) => fs.readFileSync(full, 'utf8'))
    .join('\n');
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

function baseSnapshot(overrides = {}) {
  return {
    active: true,
    info: {
      ok: true,
      hasModel: true,
      modelVersion: { n: 1, sha: 'm1' },
      photoVersion: 1,
      photoHash: 'phash1',
      photoCount: 2,
      photos: [
        { file: 'a.png', sha256: 'sa' },
        { file: 'b.png', sha256: 'sb' },
      ],
      corrections: { openUnresolved: 0, staleApplied: 0 },
    },
    status: {},
    model: { parts: [{ id: 'p1', part: '3001', color: 4, at: [0, 0, 0] }] },
    pageModelSha: 'm1',
    tasks: [],
    corrections: [],
    artifacts: [],
    connection: 'live',
    lastError: null,
    uploadState: { running: false },
    executors: [...WORKFLOW_KINDS],
    ...overrides,
  };
}

test('W1: 无会话隐藏、无模型明示需要初稿、无照片先引导上传', () => {
  const off = deriveWorkflowState({ active: false });
  assert.equal(off.visible, false, '非会话环境工作流必须隐藏');

  const noModel = deriveWorkflowState(baseSnapshot({
    info: { ok: true, hasModel: false, modelVersion: { n: 0, sha: null }, photoVersion: 1, photoHash: 'ph1', photoCount: 2, photos: [{ file: 'a.png' }, { file: 'b.png' }] },
    model: null,
    pageModelSha: null,
  }));
  assert.equal(noModel.visible, true);
  assert.equal(noModel.phase, 'needs-model');
  assert.match(noModel.headline, /缺少模型初稿/);
  assert.ok(noModel.blockers.some((b) => /不会自动生成模型/.test(b)));
  assert.equal(noModel.steps.find((s) => s.id === 'calibrate').disabled, true);
  assert.equal(noModel.steps.find((s) => s.id === 'validate').disabled, true);
  assert.equal(noModel.steps.find((s) => s.id === 'diff').disabled, true);
  assert.equal(noModel.steps.find((s) => s.id === 'export').disabled, true);

  const noPhotos = deriveWorkflowState(baseSnapshot({
    info: { ok: true, hasModel: true, modelVersion: { n: 1, sha: 'm1' }, photoVersion: 0, photoHash: 'empty', photoCount: 0, photos: [] },
  }));
  assert.equal(noPhotos.phase, 'needs-photos');
  assert.equal(noPhotos.primary.action, 'upload');
  assert.equal(noPhotos.steps.find((s) => s.id === 'inspect').disabled, true);
});

test('W2: 清单与机位保护：无清单才 init，已有已标定清单严禁覆盖，assumed 永不算已标定', () => {
  // 1) 无清单 -> allowInit=true
  const noManifest = deriveWorkflowState(baseSnapshot());
  assert.equal(noManifest.manifest.hasManifest, false);
  assert.equal(noManifest.manifest.allowInit, true);
  assert.equal(noManifest.primary.action, 'inspect');
  assert.deepEqual(noManifest.primary.params, { init: true, calibrate: false });

  // 2) 有清单但只有默认 az=0/el=0（无 roll）-> assumed，不覆盖，进入 calibrate
  const assumedView = deriveWorkflowState(baseSnapshot({
    info: {
      ok: true, hasModel: true, modelVersion: { n: 1, sha: 'm1' }, photoVersion: 1, photoHash: 'phash1', photoCount: 2,
      photos: [
        { id: 'a', file: 'a.png', kind: 'exterior', azimuth: 0, elevation: 0 },
        { id: 'b', file: 'b.png', kind: 'exterior', azimuth: 90, elevation: 0 },
      ],
    },
    status: {
      loopState: 'pose-unknown',
      evidence: { missing: [], checkBinding: 'match' },
      pose: { state: 'assumed', passed: false, measured: 0, scored: 2, assumed: [{ id: 'a' }, { id: 'b' }], unknown: [] },
      photos: { photoHash: 'phash1', manifestSha256: 'ms1' },
    },
  }));
  assert.equal(assumedView.manifest.hasManifest, true);
  assert.equal(assumedView.manifest.allowInit, false);
  assert.equal(assumedView.manifest.posePassed, false);
  assert.equal(assumedView.phase, 'needs-pose');
  assert.equal(assumedView.primary.action, 'calibrate');
  assert.deepEqual(assumedView.primary.params, { init: false, calibrate: true });

  // 3) 已有已标定清单（含 roll）即使 evidence 说需要检查，也绝不允许 init=true
  const calibrated = analyzeManifestState(
    {
      photoCount: 2,
      photoHash: 'phash1',
      photos: [
        { id: 'a', file: 'a.png', kind: 'exterior', azimuth: 0, elevation: 15, roll: 0 },
        { id: 'b', file: 'b.png', kind: 'exterior', azimuth: 90, elevation: 15, roll: 90 },
      ],
    },
    { evidence: { missing: ['check-photos 结论过期'], checkBinding: 'stale' } },
    [],
  );
  assert.equal(calibrated.hasCalibratedManifest, true);
  assert.equal(calibrated.hasManifest, true);
  assert.equal(calibrated.allowInit, false, '已有已标定清单时 allowInit 必须恒为 false');
  assert.equal(calibrated.posePassed, true);

  // 4) 缺少方位/俯仰角（unknown）时不可自动标定，也不猜 roll
  const unknownPose = deriveWorkflowState(baseSnapshot({
    info: {
      ok: true, hasModel: true, modelVersion: { n: 1, sha: 'm1' }, photoVersion: 1, photoHash: 'phash1', photoCount: 1,
      photos: [{ id: 'a', file: 'a.png', kind: 'exterior' }],
    },
    status: {
      loopState: 'pose-unknown',
      evidence: { missing: [], checkBinding: 'match' },
      pose: { state: 'unknown', passed: false, measured: 0, scored: 1, assumed: [], unknown: [{ id: 'a' }] },
      photos: { photoHash: 'phash1', manifestSha256: 'ms1' },
    },
  }));
  assert.equal(unknownPose.steps.find((s) => s.id === 'calibrate').disabled, true);
  assert.match(unknownPose.headline, /方位角|俯仰角/);
});

test('W3: 顺序阶段、占位/草稿/交付门禁与版本过期防误导', () => {
  const calibratedInfo = {
    ok: true, hasModel: true, modelVersion: { n: 2, sha: 'm2' }, photoVersion: 1, photoHash: 'phash1', photoCount: 2,
    photos: [
      { id: 'a', file: 'a.png', kind: 'exterior', azimuth: 0, elevation: 10, roll: 0 },
      { id: 'b', file: 'b.png', kind: 'exterior', azimuth: 90, elevation: 10, roll: 90 },
    ],
    corrections: { openUnresolved: 0, staleApplied: 0 },
  };

  // validate 失败 → 推荐诊断且导出锁定
  const valFail = deriveWorkflowState(baseSnapshot({
    info: calibratedInfo,
    pageModelSha: 'm2',
    status: {
      loopState: 'validation-failed',
      evidence: { missing: [], checkBinding: 'match' },
      pose: { passed: true, measured: 2, scored: 2, assumed: [], unknown: [] },
      validate: { ok: false, errors: 1, structuralTotal: 2 },
      exportGate: { passed: false, reasons: ['validate 未通过'] },
      photos: { photoHash: 'phash1', manifestSha256: 'ms1' },
    },
  }));
  assert.equal(valFail.phase, 'failed');
  assert.equal(valFail.primary.action, 'diagnose');
  assert.equal(valFail.exportOpts.canExport, false);

  // scaffold-placeholder → 必须明示占位骨架且锁定导出
  const placeholder = deriveWorkflowState(baseSnapshot({
    info: calibratedInfo,
    pageModelSha: 'm2',
    status: {
      loopState: 'pending-confirmation',
      reconstruction: 'scaffold-placeholder',
      evidence: { missing: [], checkBinding: 'match' },
      pose: { passed: true, measured: 2, scored: 2, assumed: [], unknown: [] },
      validate: { ok: true, errors: 0, structuralTotal: 0 },
      diff: { ok: true, score: 0.88, gatePassed: true },
      exportGate: { passed: false, reasons: ['当前模型是脚手架占位骨架'] },
      photos: { photoHash: 'phash1', manifestSha256: 'ms1' },
    },
  }));
  assert.match(placeholder.deliveryNotice, /脚手架占位骨架/);
  assert.equal(placeholder.exportOpts.canExport, false);

  // completed 但 statusModelStale=true → 版本过期不得误导为可导出
  const staleModel = deriveWorkflowState(baseSnapshot({
    info: calibratedInfo,
    pageModelSha: 'm2',
    status: {
      loopState: 'completed',
      _meta: { modelStale: true },
      evidence: { missing: [], checkBinding: 'match' },
      pose: { passed: true, measured: 2, scored: 2, assumed: [], unknown: [] },
      validate: { ok: true, errors: 0, structuralTotal: 0 },
      diff: { ok: true, score: 0.91, gatePassed: true },
      exportGate: { passed: true, reasons: [] },
      delivery: { formal: true, complete: true, reasons: [] },
      photos: { photoHash: 'phash1', manifestSha256: 'ms1' },
    },
  }));
  assert.match(staleModel.staleWarning || '', /旧版模型/);
  assert.equal(staleModel.exportOpts.canExport, false, '状态过期时严禁放行导出');
  assert.equal(staleModel.steps.find((s) => s.id === 'validate').status, 'stale');
  assert.equal(staleModel.primary.action, 'validate');

  // completed + delivery.formal=false → 可导出草稿，但必须保留非正式交付提示
  const draftReady = deriveWorkflowState(baseSnapshot({
    info: calibratedInfo,
    pageModelSha: 'm2',
    status: {
      loopState: 'completed',
      evidence: { missing: [], checkBinding: 'match' },
      pose: { passed: true, measured: 2, scored: 2, assumed: [], unknown: [] },
      validate: { ok: true, errors: 0, structuralTotal: 0 },
      diff: { ok: true, score: 0.91, gatePassed: true },
      exportGate: { passed: true, reasons: [] },
      delivery: { formal: false, complete: false, reasons: ['机位覆盖不完整'] },
      photos: { photoHash: 'phash1', manifestSha256: 'ms1' },
    },
  }));
  assert.equal(draftReady.phase, 'ready-to-export');
  assert.equal(draftReady.exportOpts.canExport, true);
  assert.match(draftReady.deliveryNotice, /草稿预览（非正式交付）/);
  assert.equal(draftReady.primary.action, 'export');

  // 取消勾选全部导出格式 → 导出锁定
  const noFormats = deriveWorkflowState(baseSnapshot({
    info: calibratedInfo,
    pageModelSha: 'm2',
    selectedExportKinds: [],
    status: {
      loopState: 'completed',
      evidence: { missing: [], checkBinding: 'match' },
      pose: { passed: true, measured: 2, scored: 2, assumed: [], unknown: [] },
      validate: { ok: true, errors: 0, structuralTotal: 0 },
      diff: { ok: true, score: 0.91, gatePassed: true },
      exportGate: { passed: true, reasons: [] },
      delivery: { formal: true, complete: true, reasons: [] },
      photos: { photoHash: 'phash1', manifestSha256: 'ms1' },
    },
  }));
  assert.equal(noFormats.exportOpts.canExport, false);
  assert.match(noFormats.exportOpts.blockedReason, /至少选择一种导出格式/);

  // 断连恢复入口
  const down = deriveWorkflowState(baseSnapshot({ connection: 'down' }));
  assert.equal(down.phase, 'disconnected');
  assert.equal(down.recovery.visible, true);
  assert.equal(down.primary.action, 'refresh');
});

test('W3b: v1 成功导出后切到 v2 / 照片变更 / 页面版本不一致时旧成功文案统一失效，恢复后按最新状态渲染', () => {
  const currentStatus = {
    loopState: 'completed',
    evidence: { missing: [], checkBinding: 'match' },
    pose: { passed: true, measured: 2, scored: 2, assumed: [], unknown: [] },
    validate: { ok: true, errors: 0, structuralTotal: 0 },
    diff: { ok: true, score: 0.91, gatePassed: true },
    exportGate: { passed: true, reasons: [] },
    delivery: { formal: true, complete: true, reasons: [] },
    photos: { photoHash: 'ph1', manifestSha256: 'ms1' },
  };
  const v1Info = {
    ok: true, hasModel: true, modelVersion: { n: 1, sha: 'm1' }, photoVersion: 1, photoHash: 'ph1', photoCount: 2,
    photos: [
      { id: 'a', file: 'a.png', kind: 'exterior', azimuth: 0, elevation: 10, roll: 0 },
      { id: 'b', file: 'b.png', kind: 'exterior', azimuth: 90, elevation: 10, roll: 90 },
    ],
    corrections: { openUnresolved: 0, staleApplied: 0 },
  };

  // 当前版本：保留正式交付 / 双门槛 / 可导出口径
  const current = deriveStaleAwareStatus({
    status: currentStatus,
    freshness: analyzeVersionFreshness({ info: v1Info, status: currentStatus, pageModelSha: 'm1' }),
  });
  assert.equal(current.loop.state, 'completed');
  assert.match(current.loop.label, /可导出（当前版本）/);
  assert.match(current.loop.note, /当前版本的证据/);
  assert.match(current.diff.text, /双门槛通过/);
  assert.equal(current.delivery.dataset, 'formal');
  assert.match(current.delivery.text, /正式交付/);

  // v1 导出成功后会话模型更新为 v2：status 仍是 v1 的完成态，但所有旧成功文案失效
  const v2Info = { ...v1Info, modelVersion: { n: 2, sha: 'm2' } };
  const v2StaleStatus = { ...currentStatus, statusModelStale: true, _meta: { modelStale: true } };
  const afterModelSwitch = deriveStaleAwareStatus({
    status: v2StaleStatus,
    freshness: analyzeVersionFreshness({ info: v2Info, status: v2StaleStatus, pageModelSha: 'm2' }),
  });
  assert.equal(afterModelSwitch.loop.state, 'stale');
  assert.match(afterModelSwitch.loop.label, /旧版结论已失效/);
  assert.doesNotMatch(afterModelSwitch.loop.note, /当前版本的证据/);
  assert.match(afterModelSwitch.diff.text, /旧版结论已失效/);
  assert.equal(afterModelSwitch.delivery.dataset, 'stale');
  assert.doesNotMatch(afterModelSwitch.delivery.text, /正式交付|草稿预览/);
  assert.match(afterModelSwitch.delivery.text, /旧版结论已失效/);

  // 工作流侧同步锁定导出并标旧步骤
  const staleWorkflow = deriveWorkflowState(baseSnapshot({
    info: v2Info,
    pageModelSha: 'm2',
    status: v2StaleStatus,
    artifacts: [{ id: 'a1', kind: 'viewer', stale: true }, { id: 'a2', kind: 'booklet', stale: true }],
  }));
  assert.equal(staleWorkflow.exportOpts.canExport, false);
  assert.equal(staleWorkflow.freshness.modelStale, true);
  assert.equal(staleWorkflow.steps.find((s) => s.id === 'export').status, 'stale');

  // 照片 hash 变更：status.photos.photoHash 仍指向旧照片集 → 同样失效
  const photoChangedStatus = { ...currentStatus, photos: { photoHash: 'ph-old', manifestSha256: 'ms1' } };
  const afterPhotoChange = deriveStaleAwareStatus({
    status: photoChangedStatus,
    freshness: analyzeVersionFreshness({ info: v1Info, status: photoChangedStatus, pageModelSha: 'm1' }),
  });
  assert.equal(afterPhotoChange.freshness.photoStale, true);
  assert.equal(afterPhotoChange.loop.state, 'stale');
  assert.match(afterPhotoChange.diff.text, /旧版结论已失效/);
  assert.equal(afterPhotoChange.delivery.dataset, 'stale');

  // 页面模型版本与会话不一致（status 本身还没有 stale 标记）→ 旧成功文案同样失效
  const afterPageMismatch = deriveStaleAwareStatus({
    status: currentStatus,
    freshness: analyzeVersionFreshness({ info: v1Info, status: currentStatus, pageModelSha: 'm-old' }),
  });
  assert.equal(afterPageMismatch.loop.state, 'stale');
  assert.equal(afterPageMismatch.delivery.dataset, 'stale');

  // 版本恢复：服务端结论已按 v2 重跑，无 stale 标记 → 按最新状态重新渲染
  const v2FreshStatus = { ...currentStatus };
  const v2FreshInfo = { ...v1Info, modelVersion: { n: 2, sha: 'm2' }, photoHash: 'ph1' };
  const restored = deriveStaleAwareStatus({
    status: v2FreshStatus,
    freshness: analyzeVersionFreshness({ info: v2FreshInfo, status: v2FreshStatus, pageModelSha: 'm2' }),
  });
  assert.equal(restored.freshness.expired, false);
  assert.equal(restored.loop.state, 'completed');
  assert.match(restored.diff.text, /双门槛通过/);
  assert.equal(restored.delivery.dataset, 'formal');

  // 当前版本的草稿导出不得被误伤：formal=false 仍保留草稿提示
  const draftStatus = { ...currentStatus, delivery: { formal: false, reasons: ['机位覆盖不完整'] } };
  const draft = deriveStaleAwareStatus({
    status: draftStatus,
    freshness: analyzeVersionFreshness({ info: v1Info, status: draftStatus, pageModelSha: 'm1' }),
  });
  assert.equal(draft.delivery.dataset, 'draft');
  assert.match(draft.delivery.text, /草稿预览（非正式交付）/);
});

test('W3c: 版本切换后 aria-live 旧成功文案失效，不在新页面继续播报“导出完成可下载”', () => {
  const infoV1 = {
    ok: true, hasModel: true, modelVersion: { n: 1, sha: 'm1' }, photoVersion: 1, photoHash: 'ph1', photoCount: 2,
    photos: [
      { id: 'a', file: 'a.png', kind: 'exterior', azimuth: 0, elevation: 10, roll: 0 },
      { id: 'b', file: 'b.png', kind: 'exterior', azimuth: 90, elevation: 10, roll: 90 },
    ],
  };
  const statusV1 = {
    loopState: 'completed',
    evidence: { missing: [], checkBinding: 'match' },
    pose: { passed: true, measured: 2, scored: 2, assumed: [], unknown: [] },
    validate: { ok: true, errors: 0, structuralTotal: 0 },
    diff: { ok: true, score: 0.91, gatePassed: true },
    exportGate: { passed: true, reasons: [] },
    photos: { photoHash: 'ph1', manifestSha256: 'ms1' },
  };
  const keyV1 = analyzeVersionFreshness({ info: infoV1, status: statusV1, pageModelSha: 'm1' }).key;
  const base = baseSnapshot({
    info: infoV1,
    status: statusV1,
    pageModelSha: 'm1',
    wfState: { liveMessage: '导出完成：正式交付产物已登记，可在下方下载。', liveVersionKey: keyV1 },
  });

  // 同一版本：保留控制器刚刚播报的成功文案
  const sameVersion = deriveWorkflowState(base);
  assert.match(sameVersion.liveAnnouncement, /导出完成.*下载/);

  // 会话模型切 v2：即使 wfState.liveMessage 还在，也不得继续播报旧版成功文案
  const infoV2 = { ...infoV1, modelVersion: { n: 2, sha: 'm2' } };
  const switched = deriveWorkflowState({
    ...base,
    info: infoV2,
    status: { ...statusV1, statusModelStale: true, _meta: { modelStale: true } },
    pageModelSha: 'm2',
  });
  assert.doesNotMatch(switched.liveAnnouncement, /导出完成|可下载/);
  assert.match(switched.liveAnnouncement, /旧版|待校验|需重跑|版本/);

  // 照片 hash 变更同样触发旧文案失效
  const photoSwitched = deriveWorkflowState({
    ...base,
    status: { ...statusV1, photos: { photoHash: 'ph-changed' } },
  });
  assert.doesNotMatch(photoSwitched.liveAnnouncement, /导出完成|可下载/);
});

test('W4: 控制器走 /api/tasks 创建再运行白名单、防重、已标定保护与异常恢复', async () => {
  let state = baseSnapshot({
    info: {
      ok: true, hasModel: true, modelVersion: { n: 1, sha: 'm1' }, photoVersion: 1, photoHash: 'ph1', photoCount: 2,
      photos: [{ file: 'a.png', sha256: 'sa' }, { file: 'b.png', sha256: 'sb' }],
      corrections: { openUnresolved: 0, staleApplied: 0 },
    },
  });
  const calls = [];
  let seq = 0;
  let nextCreateResp = null;
  let nextRunResp = null;

  const ctrl = createWorkflowController({
    getState: () => state,
    apiFetch: async (url, opts) => {
      const body = opts?.body ? JSON.parse(opts.body) : null;
      calls.push({ url, method: opts?.method || 'GET', body });
      if (nextCreateResp) {
        const r = nextCreateResp;
        nextCreateResp = null;
        return r;
      }
      seq += 1;
      return { ok: true, httpStatus: 201, body: { ok: true, task: { id: `task-${seq}`, kind: body.kind, status: 'queued', params: body.params } } };
    },
    runTaskById: async (id) => {
      calls.push({ url: `/api/tasks/${id}/run`, method: 'POST' });
      if (nextRunResp) {
        const r = nextRunResp;
        nextRunResp = null;
        return r;
      }
      return { ok: true, httpStatus: 200, body: { ok: true, task: { id, status: 'ok' } } };
    },
    cancelTaskById: async () => ({ ok: true }),
    refreshAll: async () => true,
    pullModel: async () => true,
    triggerUpload: () => {},
    focusCorrections: () => {},
    focusArtifacts: () => {},
    onRender: () => {},
  });

  // 1) 非白名单 kind 拒绝
  const badKind = await ctrl.executeStageTask('photo-scaffold', {});
  assert.equal(badKind.ok, false);
  assert.equal(badKind.reason, 'unknown-kind');
  assert.equal(calls.length, 0);

  // 2) 防重复点击：并发触发两次 validate，只创建 1 个任务
  let holdResolve;
  const origApi = ctrl;
  void origApi;
  nextRunResp = null;
  const slowCtrl = createWorkflowController({
    getState: () => state,
    apiFetch: async (url, opts) => {
      const body = opts?.body ? JSON.parse(opts.body) : null;
      calls.push({ url, body });
      await new Promise((r) => { holdResolve = r; });
      return { ok: true, httpStatus: 201, body: { ok: true, task: { id: 'task-dup', kind: body.kind, status: 'queued' } } };
    },
    runTaskById: async (id) => ({ ok: true, httpStatus: 200, body: { ok: true, task: { id, status: 'ok' } } }),
    refreshAll: async () => true,
  });
  const p1 = slowCtrl.handleAction('validate');
  const p2 = slowCtrl.handleAction('validate');
  const r2 = await p2;
  assert.equal(r2.ok, false);
  assert.equal(r2.reason, 'busy');
  holdResolve();
  const r1 = await p1;
  assert.equal(r1.ok, true);
  assert.equal(calls.filter((c) => c.url === '/api/tasks').length, 1);

  // 3) 已有已标定清单时，即使入参带 init:true / forceReinit:true 也会被剥离并强制 init:false
  calls.length = 0;
  state = baseSnapshot({
    info: {
      ok: true, hasModel: true, modelVersion: { n: 1, sha: 'm1' }, photoVersion: 1, photoHash: 'ph1', photoCount: 1,
      photos: [{ id: 'a', file: 'a.png', kind: 'exterior', azimuth: 0, elevation: 15, roll: 0 }],
    },
  });
  const resInspect = await ctrl.executeStageTask('photo-inspect', { init: true, forceReinit: true, calibrate: false });
  assert.equal(resInspect.ok, true);
  assert.equal(calls[0].body.params.init, false);
  assert.equal('forceReinit' in calls[0].body.params, false);

  // 4) 409 version-conflict 不调用 /run，并写恢复状态
  calls.length = 0;
  nextCreateResp = { ok: false, httpStatus: 409, code: 'version-conflict', text: '版本已变', details: { expected: 'm1', current: 'm2' } };
  const conflictRes = await ctrl.handleAction('validate');
  assert.equal(conflictRes.ok, false);
  assert.equal(conflictRes.reason, 'version-conflict');
  assert.equal(calls.length, 1, '409 冲突时不得继续 POST /run');
  assert.equal(ctrl.getView().recovery.visible, true);

  // 5) 403 task-run-disabled 提示任务已入队需本机执行
  nextRunResp = { ok: false, httpStatus: 403, code: 'task-run-disabled', text: '未开放执行' };
  const disabledRun = await ctrl.handleAction('validate');
  assert.equal(disabledRun.ok, false);
  assert.equal(disabledRun.reason, 'task-run-disabled');
  assert.match(ctrl.getView().recovery.message, /未开放网页端执行/);

  // 6) HTTP 200 但 task.status === 'stale' 必须判为失败恢复，不得当作成功
  nextRunResp = { ok: true, httpStatus: 200, body: { ok: true, task: { id: 'task-stale', status: 'stale', error: { code: 'stale-input', message: '版本已变' } } } };
  const staleRes = await ctrl.handleAction('validate');
  assert.equal(staleRes.ok, false);
  assert.equal(staleRes.reason, 'stale-input');
  assert.match(ctrl.getView().recovery.title, /版本已过期/);

  // 7) 任务 failed 不自动重试，只给显式重试按钮
  const beforeFailCalls = calls.length;
  nextRunResp = { ok: true, httpStatus: 200, body: { ok: true, task: { id: 'task-fail', status: 'failed', error: { code: 'diagnose-failed', message: '诊断失败' } } } };
  const failRes = await ctrl.handleAction('diagnose');
  assert.equal(failRes.ok, false);
  assert.equal(calls.length - beforeFailCalls, 2, '失败后绝不自动重试');
  assert.ok(ctrl.getView().recovery.actions.some((a) => a.id === 'rec-retry'));

  // 8) 复用已排队的当前版本同参任务
  const hit = findReusableQueuedTask([
    { id: 't-old', kind: 'photo-export', status: 'queued', inputVersionCurrent: false, params: { exportKinds: ['viewer'] } },
    { id: 't-ok', kind: 'photo-export', status: 'queued', inputVersionCurrent: true, params: { exportKinds: ['viewer', 'ldraw'] } },
  ], 'photo-export', { exportKinds: ['viewer', 'ldraw'] });
  assert.equal(hit?.id, 't-ok');

  // 10) 版本切换后旧的“导出完成可下载”文案自动失效（与页面切换会话模型同效）
  state = baseSnapshot({
    info: {
      ok: true, hasModel: true, modelVersion: { n: 1, sha: 'v1' }, photoVersion: 1, photoHash: 'ph1', photoCount: 1,
      photos: [{ id: 'a', file: 'a.png', kind: 'exterior', azimuth: 0, elevation: 15, roll: 0 }],
    },
  });
  ctrl.state.liveMessage = '导出完成：正式交付产物已登记，可在下方下载。';
  ctrl.state.liveVersionKey = analyzeVersionFreshness(state).key;
  assert.match(ctrl.getView().liveAnnouncement, /导出完成.*下载/);
  state = {
    ...state,
    info: { ...state.info, modelVersion: { n: 2, sha: 'v2' } },
    status: { ...state.status, statusModelStale: true, _meta: { modelStale: true } },
    pageModelSha: 'v2',
  };
  assert.doesNotMatch(ctrl.getView().liveAnnouncement, /导出完成|可下载/);

  // 9) 网络异常（networkError: true）时给出断连恢复入口且不自动重试
  nextRunResp = { ok: false, httpStatus: 0, networkError: true, code: 'network-error', text: '与本地服务的连接失败' };
  const netFail = await ctrl.handleAction('validate');
  assert.equal(netFail.ok, false);
  assert.equal(netFail.reason, 'network-error');
  assert.equal(ctrl.getView().recovery.visible, true);
  assert.ok(ctrl.getView().recovery.actions.some((a) => a.action === 'refresh'));
});

test('W5: 真实会话服务 + 浏览器端到端：无模型→上传→检查→标定→校验→诊断→对账→导出与窄屏键盘验证', { skip: !CHROME && '缺少 Chrome/Edge，跳过真浏览器验证' }, async (t) => {
  const { chromium } = await import('playwright');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-wf-e2e-'));
  const sessionId = 'wf-e2e';
  const sessionDir = path.join(root, 'work', sessionId);
  fs.mkdirSync(sessionDir, { recursive: true });
  await buildViewer(root);

  const modelV1 = JSON.parse(fs.readFileSync(path.join(ROOT, 'examples/cottage.brick.json'), 'utf8'));
  const recordedCalls = [];

  const writeStatus = (patch) => {
    const file = path.join(sessionDir, 'status.json');
    const cur = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
    fs.writeFileSync(file, JSON.stringify({ schemaVersion: '2', writtenBy: 'photo-loop', ...cur, ...patch }, null, 2));
  };

  const executors = {
    'photo-inspect': async (ctx) => {
      recordedCalls.push({ kind: 'photo-inspect', params: ctx.params });
      const loopDir = path.join(sessionDir, 'loop');
      fs.mkdirSync(loopDir, { recursive: true });
      const manifestFile = path.join(loopDir, 'photos.json');
      const existing = fs.existsSync(manifestFile) ? JSON.parse(fs.readFileSync(manifestFile, 'utf8')) : null;
      const files = fs.readdirSync(path.join(sessionDir, 'photos')).filter((f) => /\.(png|jpe?g|webp)$/i.test(f)).sort();

      if (ctx.params?.calibrate) {
        assert.equal(Boolean(ctx.params?.init), false, '标定不得同时触发 init');
        const calibrated = (existing?.photos || files.map((f, i) => ({ id: `ph${i + 1}`, file: f, kind: 'exterior', azimuth: i * 90, elevation: 15 }))).map((p, i) => ({
          ...p, azimuth: Number.isFinite(p.azimuth) ? p.azimuth : i * 90, elevation: Number.isFinite(p.elevation) ? p.elevation : 15, roll: i * 90, poseSource: 'calibrated',
        }));
        fs.writeFileSync(manifestFile, JSON.stringify({ format: 'brickbuild-photos', version: '0.2', photos: calibrated }, null, 2));
        writeStatus({
          stage: 'inspect',
          loopState: 'pending-confirmation',
          loopReasons: ['尚未跑 validate 与 diff'],
          pose: { state: 'measured', passed: true, measured: calibrated.length, scored: calibrated.length, total: calibrated.length, assumed: [], unknown: [], photos: calibrated },
          evidence: { missing: [], complete: false, checkBinding: 'match' },
          photos: { count: calibrated.length, photoHash: ctx.task.inputVersion.photoHash, manifestSha256: 'msha-cal' },
          model: { sha256: ctx.task.inputVersion.modelSha },
        });
        return { pose: { passed: true, measured: calibrated.length } };
      }

      if (existing && existing.photos?.some((p) => Number.isFinite(p.roll)) && ctx.params?.init) {
        throw Object.assign(new Error('拒绝覆盖已标定清单'), { code: 'manifest-would-lose-pose' });
      }
      const nextPhotos = existing?.photos || files.map((f, i) => ({ id: `ph${i + 1}`, file: f, kind: 'exterior', azimuth: 0, elevation: 0 }));
      fs.writeFileSync(manifestFile, JSON.stringify({ format: 'brickbuild-photos', version: '0.2', photos: nextPhotos }, null, 2));
      writeStatus({
        stage: 'inspect',
        loopState: 'pose-unknown',
        loopReasons: ['机位未标定：缺 roll'],
        pose: { state: 'assumed', passed: false, measured: 0, scored: nextPhotos.length, total: nextPhotos.length, assumed: nextPhotos.map((p) => ({ id: p.id, file: p.file, missing: ['roll'] })), unknown: [], photos: nextPhotos },
        evidence: { missing: [], complete: false, checkBinding: 'match' },
        photos: { count: nextPhotos.length, photoHash: ctx.task.inputVersion.photoHash, manifestSha256: 'msha-init' },
        model: { sha256: ctx.task.inputVersion.modelSha },
      });
      return { pose: { passed: false, measured: 0 } };
    },
    'photo-validate': async (ctx) => {
      recordedCalls.push({ kind: 'photo-validate', params: ctx.params });
      writeStatus({
        stage: 'validate',
        loopState: 'pending-confirmation',
        loopReasons: ['缺少 diff 视觉对账证据'],
        validate: { ok: true, errors: 0, warnings: 0, structuralTotal: 0 },
        exportGate: { passed: false, reasons: ['没有与当前版本绑定的 diff 证据'] },
        model: { sha256: ctx.task.inputVersion.modelSha },
      });
      return { evaluation: { ok: true, errors: 0, structuralTotal: 0 } };
    },
    'photo-diagnose': async (ctx) => {
      recordedCalls.push({ kind: 'photo-diagnose', params: ctx.params });
      writeStatus({
        stage: 'diagnose',
        diagnose: { prescriptions: 0, renderMode: Boolean(ctx.params?.render) },
        model: { sha256: ctx.task.inputVersion.modelSha },
      });
      return { diagnose: { prescriptions: 0 } };
    },
    'photo-diff': async (ctx) => {
      recordedCalls.push({ kind: 'photo-diff', params: ctx.params });
      writeStatus({
        stage: 'diff',
        loopState: 'completed',
        loopReasons: [],
        diff: { ok: true, score: 0.86, gatePassed: true, nonDegraded: 2, degraded: [], reasons: [] },
        exportGate: { passed: true, reasons: [] },
        delivery: { formal: false, complete: false, reasons: ['机位覆盖不完整（仅 2 张样本）：草稿预览'] },
        model: { sha256: ctx.task.inputVersion.modelSha },
      });
      return { evaluation: { ok: true, score: 0.86, gatePassed: true } };
    },
    'photo-export': async (ctx) => {
      recordedCalls.push({ kind: 'photo-export', params: ctx.params });
      const kinds = Array.isArray(ctx.params?.exportKinds) && ctx.params.exportKinds.length ? ctx.params.exportKinds : EXPORT_KINDS;
      const exportsDir = path.join(sessionDir, 'exports');
      fs.mkdirSync(exportsDir, { recursive: true });
      const map = { viewer: 'viewer.html', booklet: 'booklet.pdf', ldraw: 'model.mpd' };
      const artifacts = kinds.map((k) => {
        const file = map[k];
        fs.writeFileSync(path.join(exportsDir, file), `stub ${k}\n`);
        return { kind: k, file: `exports/${file}`, note: null };
      });
      writeStatus({ stage: 'export', loopState: 'completed', model: { sha256: ctx.task.inputVersion.modelSha } });
      return { artifacts };
    },
  };

  const app = createSessionServer({ root, sessionId, executors, pollIntervalMs: 150, allowTaskRun: true, log: quietLog });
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

  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  const waitText = (sel, re, timeout = 20000) => page.waitForFunction(
    ({ sel, src }) => {
      const el = document.querySelector(sel);
      return el && new RegExp(src).test(el.textContent || '');
    },
    { sel, src: re.source }, { timeout },
  );

  // ① 打开无模型会话：明确提示缺少模型初稿，不假装自动还原
  await page.goto(`${baseUrl}/`);
  await page.waitForSelector('#session-loop:not([hidden])', { timeout: 20000 });
  await page.waitForSelector('#sl-workflow:not([hidden])', { timeout: 20000 });
  await waitText('#sl-wf-blockers', /缺少模型初稿/);
  assert.equal(await page.locator('[data-wf-step="validate"]').isDisabled(), true);
  assert.equal(await page.locator('#sl-wf-export-btn').isDisabled(), true);

  // ② 写入模型初稿 + 上传 2 张照片 → 引导「生成清单并检查」
  app.store.writeModel(modelV1);
  await page.click('#sl-refresh');
  await waitText('#sl-wf-primary', /上传照片/);

  const p1 = path.join(root, 'p1.png');
  const p2 = path.join(root, 'p2.png');
  fs.writeFileSync(p1, await png(100, '#d5803b'));
  fs.writeFileSync(p2, await png(100, '#0071e3'));
  await page.setInputFiles('#photo-files', [p1, p2]);
  await waitText('#sl-wf-primary', /生成清单并检查/);

  // ③ 检查清单 → 标定机位 → 结构校验 → 诊断 → 视觉对账
  await page.click('#sl-wf-primary');
  await waitText('#sl-wf-primary', /真实标定机位/);
  await waitText('#sl-pose', /机位待标定/);

  await page.click('#sl-wf-primary');
  await waitText('#sl-wf-primary', /运行结构校验/);
  await waitText('#sl-pose', /机位已标定/);

  await page.click('#sl-wf-primary');
  await waitText('#sl-wf-primary', /运行视觉对账/);

  // 触发一次诊断（验证白名单第 4 个 kind）
  await page.click('#sl-wf-diagnose');
  await waitText('#sl-wf-live', /诊断任务已完成/);

  await page.click('#sl-wf-primary');
  await waitText('#sl-wf-primary', /导出当前版本产物/);
  await waitText('#sl-wf-delivery-note', /草稿预览（非正式交付）/);

  // ④ 导出前取消勾选 booklet，只导出 viewer + ldraw
  await page.uncheck('[data-wf-export-kind="booklet"]');
  await page.click('#sl-wf-primary');
  await waitText('#sl-artifacts', /3D 网页/);
  await waitText('#sl-artifacts', /LDraw 文件/);
  assert.doesNotMatch(await page.locator('#sl-artifacts').innerText(), /拼装图纸/);
  const expCall = recordedCalls.find((c) => c.kind === 'photo-export');
  assert.deepEqual(expCall?.params?.exportKinds, ['viewer', 'ldraw']);

  // ⑤ 键盘导航与重渲染焦点保持
  await page.locator('[data-wf-step="validate"]').focus();
  await page.keyboard.press('ArrowRight');
  const focusedStep = await page.evaluate(() => document.activeElement?.getAttribute('data-wf-step'));
  assert.equal(focusedStep, 'diff', '方向键应在工作流步骤间移动焦点');
  await page.click('#sl-refresh');
  // 点刷新后测试重渲染焦点保持：先聚焦步骤按钮再触发 workflow render
  const keptFocus = await page.evaluate(() => {
    const btn = document.querySelector('[data-wf-step="inspect"]');
    btn.focus();
    window.dispatchEvent(new CustomEvent('bk:model'));
    return document.activeElement?.getAttribute('data-wf-step');
  });
  assert.equal(keptFocus, 'inspect', 'bk:model 重渲染后应保持工作流焦点');
  assert.equal(await page.locator('#sl-wf-live').getAttribute('aria-live'), 'polite');

  // ⑥ 模型换版 → 状态过期提示 + 导出锁定
  app.store.writeModel({ ...modelV1, meta: { ...(modelV1.meta || {}), name: 'cottage-v2' } });
  await waitText('#sl-wf-stale', /旧版模型/, 20000);
  assert.equal(await page.locator('#sl-wf-export-btn').isDisabled(), true, '模型换版后导出必须立即锁定');
  assert.equal((await httpJson(baseUrl, 'GET', '/api/snapshot')).body.artifacts.every((a) => a.stale), true);

  // ⑦ 窄屏 390×844 布局无横向溢出
  await page.setViewportSize({ width: 390, height: 844 });
  const narrowFit = await page.evaluate(() => {
    const wf = document.querySelector('#sl-workflow');
    const r = wf.getBoundingClientRect();
    return { width: r.width, scrollW: wf.scrollWidth, clientW: wf.clientWidth, overflow: wf.scrollWidth > wf.clientWidth + 2 };
  });
  assert.equal(narrowFit.overflow, false, `窄屏下 #sl-workflow 不得横向溢出：${JSON.stringify(narrowFit)}`);

  // ⑧ 模拟断连：拦截 /api/tasks 与 /api/info 返回网络错误 → 必须显示恢复入口，恢复路由后点击刷新恢复
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.route('**/api/tasks**', (route) => route.abort('failed'));
  await page.click('[data-wf-step="validate"]');
  await waitText('#sl-wf-recovery', /服务连接断开|刷新并恢复/, 15000);
  await page.unroute('**/api/tasks**');
  await page.click('#sl-wf-recovery [data-wf-action="refresh"]');
  await waitText('#sl-wf-live', /会话状态已刷新/, 15000);

  // ⑨ 无会话（离线查看器 file://）保持 #session-loop 隐藏
  const offlinePage = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const fileUrl = `file:///${path.join(root, 'dist', 'viewer.html').replace(/\\/g, '/')}`;
  await offlinePage.goto(fileUrl);
  await offlinePage.waitForFunction(() => document.body.dataset.boot === 'ready', null, { timeout: 20000 });
  const offlineLoopHidden = await offlinePage.evaluate(() => {
    const loop = document.getElementById('session-loop');
    const wf = document.getElementById('sl-workflow');
    return { loopHidden: Boolean(loop?.hidden), wfExists: Boolean(wf) };
  });
  assert.equal(offlineLoopHidden.loopHidden, true, '离线查看器下 #session-loop 必须保持隐藏');
  assert.equal(offlineLoopHidden.wfExists, false, '离线查看器下不得挂载 #sl-workflow');
  await offlinePage.close();

  assert.deepEqual(pageErrors, [], '页面不应有未捕获异常');
});
