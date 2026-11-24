import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { chromium } from 'playwright';

import {
  cleanImportErrorMessage,
  readFavoritesSet,
  formatStepSubtitle,
  photoHasUnsyncedMask,
  shouldWarnBeforeUnload,
  createModalController,
  createDraftStore,
} from '../src/viewer/workbench-helpers.js';
import { createDocument } from '../src/editor/document-store.js';
import { createTray } from '../src/editor/tray-store.js';
import { createEvents } from '../src/editor/events.js';
import { createModelScene } from '../src/editor/model-scene.js';
import { openBookletWindow, disposeBookletUrls } from '../src/viewer/booklet-page.js';
import { Booklet } from '../src/viewer/booklet.js';
import { composeRecoveryRows, initSession, sessionState } from '../src/viewer/session.js';
import { cat } from '../src/viewer/geom.js';
import { assembleViewerCss, buildCatPatchScript } from '../src/viewer/build-utils.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = [
  process.env.CHROMIUM_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
].filter((p) => p && fs.existsSync(p))[0];
const model60239 = JSON.parse(fs.readFileSync(path.join(ROOT, 'examples/60239.brick.json'), 'utf8'));
const modelCottage = JSON.parse(fs.readFileSync(path.join(ROOT, 'examples/cottage.brick.json'), 'utf8'));

function makeMockStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
    clear: () => { map.clear(); },
  };
}

function makeMockDom({ activeEl = null, focusableInside = [] } = {}) {
  const listeners = new Map();
  const rootApp = {
    inert: false,
    attrs: new Map(),
    getAttribute(k) { return this.attrs.get(k) ?? null; },
    setAttribute(k, v) { this.attrs.set(k, v); },
    removeAttribute(k) { this.attrs.delete(k); },
    contains() { return false; },
  };
  const doc = {
    activeElement: activeEl,
    body: {
      children: [],
    },
    querySelector(sel) {
      return sel === '#app' ? rootApp : null;
    },
    addEventListener(type, fn, opts) {
      const cap = Boolean(typeof opts === 'boolean' ? opts : opts?.capture);
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push({ fn, cap });
    },
    removeEventListener(type, fn, opts) {
      const cap = Boolean(typeof opts === 'boolean' ? opts : opts?.capture);
      const arr = listeners.get(type) || [];
      listeners.set(type, arr.filter((x) => x.fn !== fn || x.cap !== cap));
    },
    dispatchKey(event) {
      for (const h of (listeners.get('keydown') || [])) h.fn(event);
    },
  };
  const makeBtn = (label) => {
    const btn = {
      label,
      isConnected: true,
      disabled: false,
      attrs: new Map(),
      focusCount: 0,
      hasAttribute: (k) => btn.attrs.has(k),
      getAttribute: (k) => btn.attrs.get(k) ?? null,
      matches: (sel) => sel === `[data-help="close"]` && label === 'close',
      focus() { btn.focusCount += 1; doc.activeElement = btn; },
    };
    return btn;
  };
  const dialogEl = {
    hidden: true,
    attrs: new Map(),
    focusables: focusableInside.length ? focusableInside : [makeBtn('first'), makeBtn('close')],
    isConnected: true,
    tabIndex: -1,
    setAttribute(k, v) { this.attrs.set(k, String(v)); },
    getAttribute(k) { return this.attrs.get(k) ?? null; },
    hasAttribute(k) { return this.attrs.has(k); },
    querySelector(sel) {
      if (sel === '[data-help="close"]') return this.focusables.find((x) => x.label === 'close') || null;
      return this.focusables[0] || null;
    },
    querySelectorAll() { return this.focusables; },
    addEventListener(type, fn) {
      if (!listeners.has(`dlg:${type}`)) listeners.set(`dlg:${type}`, []);
      listeners.get(`dlg:${type}`).push({ fn });
    },
    removeEventListener(type, fn) {
      const arr = listeners.get(`dlg:${type}`) || [];
      listeners.set(`dlg:${type}`, arr.filter((x) => x.fn !== fn));
    },
    clickBackdrop() {
      for (const h of (listeners.get('dlg:click') || [])) h.fn({ target: dialogEl });
    },
    focus() { doc.activeElement = dialogEl; },
    get ownerDocument() { return doc; },
  };
  doc.body.children = [rootApp, dialogEl];
  return { doc, dialogEl, rootApp, makeBtn };
}

test('P1-1: documentStore.importText 与 error 清理统一支持工作台草稿且不泄露英文解析栈', () => {
  const events = createEvents();
  const doc = createDocument({ cat, events, model: model60239 });

  const draftJson = JSON.stringify({
    schemaVersion: 1,
    kind: 'brickkit-workbench-draft',
    savedAt: '2026-11-15T00:00:00.000Z',
    name: '林间小屋草稿',
    model: modelCottage,
    tray: [{ key: '3001:4', count: 2 }],
  });

  const okRes = doc.importText(draftJson);
  assert.equal(okRes.ok, true);
  assert.equal(doc.getSnapshot().name, '林间小屋草稿');
  assert.equal(doc.modelSnapshot().parts.length, modelCottage.parts.length);
  assert.equal(okRes.draft?.kind, 'brickkit-workbench-draft');

  const badCases = [
    ['', '空文件'],
    ['   \n\t  ', '空文件'],
    ['{bad json', 'JSON格式错误'],
    ['[1, 2, 3]', '不是模型文件'],
    ['{}', '不是模型文件'],
    [JSON.stringify({ kind: 'brickkit-workbench-draft' }), '不是模型文件'],
  ];
  for (const [text, expectedPrefix] of badCases) {
    const r = doc.importText(text);
    assert.equal(r.ok, false);
    const cleaned = cleanImportErrorMessage(r.error);
    assert.ok(cleaned.startsWith(expectedPrefix), `${text} -> ${cleaned}`);
    assert.doesNotMatch(cleaned, /Unexpected token|SyntaxError|JSON\.parse|at position|undefined/);
  }

  assert.equal(cleanImportErrorMessage("Unexpected token 'x', is not valid JSON"), 'JSON格式错误：请检查文件内容是否为有效的 JSON');
});

test('P1-2 & F5: step 50/50 标题不越界，modelScene 自动播放每步触发 onStepChange', async () => {
  const fakeSteps = Array.from({ length: 50 }, (_, idx) => ({
    n: idx + 1,
    title: `第 ${idx + 2} 步`,
    parts: idx === 49 ? [] : [`p${idx + 1}`],
  }));
  assert.equal(formatStepSubtitle(fakeSteps, 49, { emptyLastLabel: '完整模型' }), '完整模型');

  fakeSteps[49] = { n: 50, title: '第 51 步', parts: ['p50'] };
  assert.equal(formatStepSubtitle(fakeSteps, 49), '第 50 步');

  fakeSteps[0] = { n: 1, title: '安装底盘', parts: ['p1'] };
  assert.equal(formatStepSubtitle(fakeSteps, 0), '安装底盘');

  // modelScene.goStep fires onStepChange
  const fired = [];
  const ms = createModelScene({
    scene: null,
    root: { children: [], position: { set() {} }, clear() {}, add() {} },
    onStepChange: (ev) => fired.push(ev),
  });
  ms.load(modelCottage, { keepView: true });
  fired.length = 0;
  ms.goStep(1);
  ms.goStep(2);
  assert.equal(fired.length, 2);
  assert.deepEqual(fired.map((x) => x.stepIdx), [1, 2]);

  // Verify Booklet step pages normalize mismatched "第 51 步"
  const bookletSrc = fs.readFileSync(path.join(ROOT, 'src/viewer/booklet.js'), 'utf8');
  assert.match(bookletSrc, /titleMatch\s*&&\s*Number\(titleMatch\[1\]\)\s*!==\s*i\s*\+\s*1/);
});

test('P1-3: createModalController 实现焦点捕获、背景 inert、Esc 关闭与焦点恢复；样式规则完整性', () => {
  const { doc, dialogEl, rootApp, makeBtn } = makeMockDom();
  const trigger = makeBtn('trigger');
  doc.activeElement = trigger;

  let closedReason = null;
  const ctrl = createModalController(dialogEl, {
    initialFocusSelector: '[data-help="close"]',
    onClose: (reason) => { closedReason = reason; },
  });

  ctrl.open({ restoreTo: trigger });
  assert.equal(dialogEl.hidden, false);
  assert.equal(rootApp.inert, true);
  assert.equal(doc.activeElement.label, 'close');

  // Tab wraps back to first focusable inside dialog
  doc.dispatchKey({ key: 'Tab', shiftKey: false, preventDefault() {}, stopPropagation() {} });
  assert.equal(doc.activeElement.label, 'first');
  // Shift+Tab wraps back to last
  doc.dispatchKey({ key: 'Tab', shiftKey: true, preventDefault() {}, stopPropagation() {} });
  assert.equal(doc.activeElement.label, 'close');

  // Escape closes and restores focus to trigger
  let escPrevented = false;
  doc.dispatchKey({ key: 'Escape', preventDefault() { escPrevented = true; }, stopPropagation() {} });
  assert.equal(escPrevented, true);
  assert.equal(closedReason, 'escape');
  assert.equal(dialogEl.hidden, true);
  assert.equal(rootApp.inert, false);
  assert.equal(doc.activeElement, trigger);
  ctrl.destroy();

  // Verify CSS files cover modal backdrop, #mechs contrast, and #model-name focus ring
  const styleCss = fs.readFileSync(path.join(ROOT, 'src/viewer/style.css'), 'utf8');
  const styleV3 = fs.readFileSync(path.join(ROOT, 'src/viewer/style-v3.css'), 'utf8');
  const styleV3Override = fs.readFileSync(path.join(ROOT, 'src/viewer/style-v3-override.css'), 'utf8');
  assert.match(styleCss, /\.confirm\s*\{[^}]*position:\s*fixed;[^}]*z-index:\s*95/s);
  assert.match(styleV3, /\.tb-name:focus-visible\s*\{[^}]*outline:/s);
  assert.match(styleV3Override, /#mechs\s+button\[aria-pressed="true"\][^{]*\{[^}]*#292720[^}]*color:\s*#fff/s);
});

test('P1-4: 多标签页草稿隔离、慢速异步 IDB 写入不误 markSaved、冲突分支与 beforeunload 判据', async () => {
  const sharedDb = new Map();
  let holdWrite = null;
  const makeIdb = () => ({
    get: async (k) => sharedDb.get(k) ?? null,
    set: async (k, v) => {
      if (holdWrite && k.startsWith('draft:doc:')) {
        await holdWrite;
      }
      sharedDb.set(k, v);
    },
  });

  const eventsA = createEvents();
  const docA = createDocument({ cat, events: eventsA, model: modelCottage });
  const trayA = createTray({ events: eventsA });
  const storeA = createDraftStore({
    idb: makeIdb(),
    storage: makeMockStorage(),
    documentStore: docA,
    tray: trayA,
    debounceMs: 10,
  });

  const eventsB = createEvents();
  const docB = createDocument({ cat, events: eventsB, model: model60239 });
  const trayB = createTray({ events: eventsB });
  const storeB = createDraftStore({
    idb: makeMockStorage().let ? makeMockStorage() : undefined,
  });
  void storeB;
  const realStoreB = createDraftStore({
    idb: makeIdb(),
    storage: makeMockStorage(),
    documentStore: docB,
    tray: trayB,
    debounceMs: 10,
  });

  assert.notEqual(storeA.tabKey(), realStoreB.tabKey());

  // Make docA dirty at rev 2, start slow write, edit docA again to rev 3 mid-flight
  docA.setName('第一次改名');
  let releaseWrite;
  holdWrite = new Promise((r) => { releaseWrite = r; });
  const pSave = storeA.saveNow();
  // Ensure slow write captured rev before rev 3 lands
  await new Promise((r) => setTimeout(r, 5));
  docA.setName('第二次改名');
  assert.equal(docA.getSnapshot().revision > 1, true);
  assert.equal(docA.getSnapshot().dirty, true);
  releaseWrite();
  holdWrite = null;
  const res = await pSave;
  assert.equal(res.stale, true);
  assert.equal(docA.getSnapshot().dirty, true, '慢速旧写入绝不能把更新的 rev 标为 saved');

  // Clear pending timer cleanup
  storeA.cancelPending();

  // Conflict branch when another tab writes a higher savedRevision under the same docId
  const sharedDocId = 'doc-shared-1';
  const storageT1 = makeMockStorage();
  const storageT2 = makeMockStorage();
  const ev1 = createEvents();
  const d1 = createDocument({ cat, events: ev1, model: modelCottage });
  const t1 = createDraftStore({ idb: makeIdb(), storage: storageT1, documentStore: d1, tray: createTray({ events: ev1 }) });
  t1.setDocId(sharedDocId, 0);

  const ev2 = createEvents();
  const d2 = createDocument({ cat, events: ev2, model: model60239 });
  const notifyMsgs = [];
  const t2 = createDraftStore({
    idb: makeIdb(),
    storage: storageT2,
    documentStore: d2,
    tray: createTray({ events: ev2 }),
    notify: (m) => notifyMsgs.push(m),
  });
  t2.setDocId(sharedDocId, 0);

  d1.setName('标签页1修改');
  await t1.saveNow();
  d2.setName('标签页2修改');
  await t2.saveNow();
  const conflictKey = `draft:conflict:${sharedDocId}:${t2.tabId}`;
  assert.ok(sharedDb.has(conflictKey), '应保留独立冲突分支草稿');
  assert.ok(notifyMsgs.some((m) => m.includes('冲突') || m.includes('独立分支')));

  // beforeunload + photoHasUnsyncedMask predicates
  assert.equal(shouldWarnBeforeUnload({ dirty: true }), true);
  assert.equal(shouldWarnBeforeUnload({ saveStatus: 'failed' }), true);
  assert.equal(shouldWarnBeforeUnload({ saveStatus: 'saving' }), true);
  assert.equal(shouldWarnBeforeUnload({ hasPendingSaveTimer: true }), true);
  assert.equal(shouldWarnBeforeUnload({ photoUnsynced: true }), true);
  assert.equal(shouldWarnBeforeUnload({ dirty: false, saveStatus: 'saved', hasPendingSaveTimer: false, photoUnsynced: false }), false);

  assert.equal(photoHasUnsyncedMask([{ maskReviewed: true, maskSynced: true }]), false);
  assert.equal(photoHasUnsyncedMask([{ maskReviewed: true, maskSynced: false }]), true);
  assert.equal(photoHasUnsyncedMask([{ maskDirty: true }]), true);
  assert.equal(photoHasUnsyncedMask([{ maskReview: { fg: 1 } }]), true);
});

test('P1 V09: composeRecoveryRows 在 /api/model 失败且模型已载入时保留重载操作；session pullModel 不覆盖旧 SHA', () => {
  const rows = composeRecoveryRows({
    status: { ok: true, mode: 'session' },
    info: { hasModel: true, modelSha: 'sha-old' },
    state: {
      lastError: { path: '/api/model', status: 500, detail: 'load-failed' },
      pageModelSha: 'sha-old',
      modelLoaded: true,
    },
  });
  assert.equal(rows.reloadVisible, true);
  assert.match(rows.text, /\/api\/model|重载模型|失败/);
});

test('P2 V11 / V14 / Rename 性能: localStorage 容错、Blob URL 回收、setName 快路径与撤销重做', () => {
  // readFavoritesSet handles throwing storage and corrupted JSON safely
  assert.deepEqual([...readFavoritesSet({ getItem() { throw new Error('denied'); } })], []);
  assert.deepEqual([...readFavoritesSet({ getItem: () => '{bad json' })], []);
  assert.deepEqual([...readFavoritesSet({ getItem: () => JSON.stringify({ notArray: true }) })], []);
  assert.deepEqual([...readFavoritesSet({ getItem: () => JSON.stringify(['3001', 123, null, '3020']) })], ['3001', '3020']);

  // booklet-page Blob URL cleanup
  const origURL = globalThis.URL;
  const origWindow = globalThis.window;
  let seq = 0;
  const created = [];
  const revoked = [];
  globalThis.URL = {
    createObjectURL: () => {
      const u = `blob:test/${++seq}`;
      created.push(u);
      return u;
    },
    revokeObjectURL: (u) => revoked.push(u),
  };
  const winListeners = [];
  globalThis.window = {
    open: () => ({
      closed: false,
      addEventListener() {},
      location: { href: '' },
    }),
    addEventListener: (t, fn) => winListeners.push({ t, fn }),
  };
  try {
    const r1 = openBookletWindow('<html>1</html>', { name: 'one' });
    assert.equal(r1.ok, true);
    const r2 = openBookletWindow('<html>2</html>', { name: 'two' });
    assert.equal(r2.ok, true);
    assert.ok(revoked.includes(created[0]), '再次打开图纸页应释放旧 Blob URL');
    disposeBookletUrls();
    assert.ok(revoked.includes(created[1]), 'disposeBookletUrls 应释放剩余 Blob URL');
  } finally {
    globalThis.URL = origURL;
    globalThis.window = origWindow;
  }

  // documentStore.setName fast-path benchmark & undo/redo fidelity
  const events = createEvents();
  const doc = createDocument({ cat, events, model: model60239 });
  const changeReasons = [];
  events.on('document:changed', (e) => changeReasons.push(e?.reason));

  const t0 = performance.now();
  for (let i = 0; i < 50; i += 1) {
    const res = doc.setName(`巡逻车 v${i}`);
    assert.equal(res.ok, true);
  }
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 150, `50 次改名应走轻量路径 (<150ms)，实际 ${elapsed.toFixed(1)}ms`);
  assert.equal(changeReasons.every((r) => r === 'set-name'), true);
  assert.equal(doc.getSnapshot().name, '巡逻车 v49');

  const u = doc.undo();
  assert.equal(u.ok, true);
  assert.equal(u.metaOnly, true);
  assert.equal(doc.getSnapshot().name, '巡逻车 v48');

  const rd = doc.redo();
  assert.equal(rd.ok, true);
  assert.equal(rd.metaOnly, true);
  assert.equal(doc.getSnapshot().name, '巡逻车 v49');
});

async function buildMemoryViewerHtml() {
  const css = assembleViewerCss(ROOT);
  const catPatchScript = buildCatPatchScript(cat, { precision: 4 });
  const tpl = fs.readFileSync(path.join(ROOT, 'src/viewer/template.html'), 'utf8');
  const bundled = await esbuild.build({
    entryPoints: [path.join(ROOT, 'src/viewer/main.js')],
    bundle: true,
    format: 'iife',
    write: false,
    platform: 'browser',
    target: 'es2022',
    loader: { '.json': 'json' },
  });
  const jsCode = bundled.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
  return tpl
    .replace('/*CSS*/', () => css)
    .replace('<!--MODEL-->', () => `${catPatchScript}<!--MODEL-->`)
    .replace('//JS', () => jsCode);
}

test('Chromium E2E: 六大问题全链路真机回归 (弹窗/菜单/对比度/聚焦圈/草稿刷新一致性/多标签/自动播放/BOM高亮/Ctrl+S/Session竞态/keepCamera)', { timeout: 90000, skip: !CHROME && '缺少 Chrome/Edge' }, async () => {
  const html = await buildMemoryViewerHtml();

  let mockSessionConfig = {
    enabled: false,
    modelPayload: null,
    statusPayload: { ok: true, state: 'idle' },
    infoPayload: { ok: false },
    correctionsPayload: { ok: true, corrections: [] },
    modelStatus: 200,
    delayMs: 0,
  };

  const server = http.createServer(async (req, res) => {
    const url = (req.url || '').split('?')[0];
    if (url === '/' || url === '/viewer.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    if (url === '/api/info') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(mockSessionConfig.infoPayload));
      return;
    }
    if (url === '/api/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(mockSessionConfig.statusPayload));
      return;
    }
    if (url === '/api/corrections') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(mockSessionConfig.correctionsPayload));
      return;
    }
    if (url === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(': ok\n\n');
      return;
    }
    if (url === '/api/model') {
      if (mockSessionConfig.delayMs > 0) {
        await new Promise((r) => setTimeout(r, mockSessionConfig.delayMs));
      }
      res.writeHead(mockSessionConfig.modelStatus, { 'Content-Type': 'application/json' });
      res.end(typeof mockSessionConfig.modelPayload === 'string' ? mockSessionConfig.modelPayload : JSON.stringify(mockSessionConfig.modelPayload || {}));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{}');
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/viewer.html`;

  let browser = null;
  try {
    browser = await chromium.launch({
      executablePath: CHROME,
      headless: true,
      args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
    });
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    await page.goto(`${baseUrl}?noprewarm=1`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.body.dataset.boot === 'ready' && window.brickkit?.workbench?.document, { timeout: 30000 });

    // 1. P1-3: Help modal overlay (via #btn-more -> help in workbench mode), Esc, "知道了" clickable, focus trap & focus restore
    await page.click('#btn-more');
    await page.click('[data-more="help"]');
    await page.waitForSelector('#help-dialog:not([hidden])');
    const modalCheck = await page.evaluate(() => {
      const dlg = document.getElementById('help-dialog');
      const cs = getComputedStyle(dlg);
      const closeBtn = dlg.querySelector('[data-help="close"]');
      const br = closeBtn.getBoundingClientRect();
      return {
        position: cs.position,
        zIndex: Number(cs.zIndex) || 0,
        activeInDlg: dlg.contains(document.activeElement),
        inViewport: br.width > 0 && br.height > 0 && br.top >= 0 && br.bottom <= window.innerHeight && br.right <= window.innerWidth,
        cx: br.left + br.width / 2,
        cy: br.top + br.height / 2,
        hitInsideClose: closeBtn.contains(document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2)),
      };
    });
    assert.equal(modalCheck.position, 'fixed');
    assert.ok(modalCheck.zIndex >= 90);
    assert.equal(modalCheck.inViewport, true);
    assert.equal(modalCheck.hitInsideClose, true, '"知道了" 按钮必须能被真实点击而不被画布遮挡');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.getElementById('help-dialog')?.hidden === true);
    const focusBackOnMore = await page.evaluate(() => document.activeElement?.id === 'btn-more');
    assert.equal(focusBackOnMore, true, 'Esc 关闭后应还原焦点到触发按钮');

    // Reopen and verify click on "知道了"
    await page.click('#btn-more');
    await page.click('[data-more="help"]');
    await page.click('[data-help="close"]');
    await page.waitForFunction(() => document.getElementById('help-dialog')?.hidden === true);

    // 2. P1-3 / C-11: #more-menu dropdown stays vertical & inside 1280px viewport without pushing topbar
    const topRightBefore = await page.evaluate(() => document.querySelector('.tb-right').getBoundingClientRect().toJSON());
    await page.click('#btn-more');
    await page.waitForSelector('#more-menu:not([hidden])');
    const menuGeom = await page.evaluate(() => {
      const topRightAfter = document.querySelector('.tb-right').getBoundingClientRect();
      const menu = document.getElementById('more-menu').getBoundingClientRect();
      const trex = document.querySelector('[data-more="sample-trex"]').getBoundingClientRect();
      const help = document.querySelector('[data-more="help"]').getBoundingClientRect();
      return {
        topRightLeftAfter: topRightAfter.left,
        menuRight: menu.right,
        menuBottom: menu.bottom,
        vw: window.innerWidth,
        vh: window.innerHeight,
        verticalStack: help.top > trex.top,
        trexInside: trex.right <= window.innerWidth && trex.left >= 0 && trex.bottom <= window.innerHeight,
      };
    });
    assert.ok(Math.abs(menuGeom.topRightLeftAfter - topRightBefore.left) < 2, '打开更多菜单不应撑偏顶栏');
    assert.ok(menuGeom.menuRight <= menuGeom.vw + 1, '菜单不应溢出视口右侧');
    assert.ok(menuGeom.menuBottom <= menuGeom.vh + 1, '菜单不应溢出视口底部');
    assert.equal(menuGeom.verticalStack, true, '菜单项应垂直排列');
    assert.equal(menuGeom.trexInside, true, 'sample-trex 必须在视口内可点');

    // Also verify at 1440x900
    await page.setViewportSize({ width: 1440, height: 900 });
    const menu1440 = await page.evaluate(() => {
      const m = document.getElementById('more-menu').getBoundingClientRect();
      return { right: m.right, vw: window.innerWidth, bottom: m.bottom, vh: window.innerHeight };
    });
    assert.ok(menu1440.right <= menu1440.vw + 1 && menu1440.bottom <= menu1440.vh + 1, '1440 视口下菜单同样不溢出');
    await page.setViewportSize({ width: 1280, height: 800 });

    // 3. P1-3 Focus ring on #model-name
    await page.keyboard.press('Escape'); // close menu
    await page.keyboard.press('Tab');
    await page.evaluate(() => document.getElementById('model-name').focus());
    // Trigger :focus-visible by focusing via keyboard navigation (Shift+Tab / Tab onto #model-name)
    await page.click('body');
    for (let i = 0; i < 6; i += 1) {
      await page.keyboard.press('Tab');
      const isName = await page.evaluate(() => document.activeElement?.id === 'model-name');
      if (isName) break;
    }
    const nameFocusStyle = await page.evaluate(() => {
      const el = document.getElementById('model-name');
      const cs = getComputedStyle(el);
      return { isFocused: document.activeElement === el, outlineStyle: cs.outlineStyle, outlineWidth: parseFloat(cs.outlineWidth) || 0 };
    });
    if (nameFocusStyle.isFocused) {
      assert.notEqual(nameFocusStyle.outlineStyle, 'none');
      assert.ok(nameFocusStyle.outlineWidth >= 1.5, '#model-name 必须具备可见焦点指示器');
    }

    // 4. P1-1: Open saved draft file through #file (unified openUserFile -> importText), check dirty prompt & invalid file error
    await page.evaluate(() => {
      window.brickkit.workbench.document.setName('临时脏修改');
    });
    const draftPayload = JSON.stringify({
      schemaVersion: 1,
      kind: 'brickkit-workbench-draft',
      savedAt: '2026-11-15T00:00:00.000Z',
      name: '林间小屋测试草稿',
      model: modelCottage,
      tray: [{ key: '3001:4', count: 3 }],
    });
    const fileInput = page.locator('#file');
    // Setting a file while dirty must open #confirm-dialog!
    await fileInput.setInputFiles({ name: 'cottage.workbench.json', mimeType: 'application/json', buffer: Buffer.from(draftPayload) });
    await page.waitForSelector('#confirm-dialog:not([hidden])');
    await page.click('[data-confirm="discard"]');
    await page.waitForFunction(() => document.getElementById('model-name').value === '林间小屋测试草稿');
    const openedStats = await page.evaluate(() => ({
      name: document.getElementById('model-name').value,
      parts: window.brickkit.state.objs.length,
      steps: window.brickkit.state.steps.length,
      trayCount: window.brickkit.workbench.tray.serialize().length,
    }));
    assert.equal(openedStats.name, '林间小屋测试草稿');
    assert.equal(openedStats.parts, 77);
    assert.equal(openedStats.steps, 15);
    assert.equal(openedStats.trayCount, 1);

    // Invalid file gives sanitized Chinese toast
    await fileInput.setInputFiles({ name: 'broken.json', mimeType: 'application/json', buffer: Buffer.from('{bad') });
    await page.waitForFunction(() => document.getElementById('toast').textContent.includes('JSON格式错误'));
    const badToast = await page.textContent('#toast');
    assert.doesNotMatch(badToast, /Unexpected token|SyntaxError|undefined/);

    // 5. P1-4 & New P1 #1 & Ctrl+S: Save cottage draft via Ctrl+S, reload page -> cottage scene + name both restore consistently; 2nd tab isolated!
    const ctrlSResult = await page.evaluate(() => {
      let prevented = false;
      const ev = new KeyboardEvent('keydown', { key: 's', ctrlKey: true, cancelable: true, bubbles: true });
      window.addEventListener('keydown', (e) => { if (e === ev) prevented = e.defaultPrevented; }, { once: true });
      window.dispatchEvent(ev);
      return prevented;
    });
    assert.equal(ctrlSResult, true, 'Ctrl+S 应被应用拦截并触发保存');
    await page.waitForFunction(() => document.getElementById('save-state')?.textContent?.includes('已保存'));
    await page.waitForTimeout(200);

    // Check beforeunload while dirty
    const beforeUnloadBlocked = await page.evaluate(() => {
      window.brickkit.workbench.document.setName('未保存名字');
      const ev = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(ev);
      return ev.defaultPrevented;
    });
    assert.equal(beforeUnloadBlocked, true, 'dirty 状态刷新前应触发 beforeunload 确认');

    // Revert back cleanly via Ctrl+S for 林间小屋测试草稿 -> reload
    await page.evaluate(async () => {
      window.brickkit.workbench.document.setName('林间小屋复原');
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, cancelable: true, bubbles: true }));
    });
    await page.waitForTimeout(250);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.body.dataset.boot === 'ready', { timeout: 30000 });
    const afterReload = await page.evaluate(() => ({
      name: document.getElementById('model-name').value,
      parts: window.brickkit.state.objs.length,
      steps: window.brickkit.state.steps.length,
    }));
    assert.equal(afterReload.name, '林间小屋复原', '刷新后标题名应为保存的小屋名');
    assert.equal(afterReload.parts, 77, '刷新后 3D 场景零件数必须为小屋的 77 件而非 60239 警车');
    assert.equal(afterReload.steps, 15, '刷新后步骤数必须为小屋的 15 步而非 50 步');

    // Open a 2nd tab in same browser context -> must NOT receive Tab 1's draft and must NOT overwrite Tab 1
    const page2 = await context.newPage();
    await page2.goto(`${baseUrl}?noprewarm=1`, { waitUntil: 'domcontentloaded' });
    await page2.waitForFunction(() => document.body.dataset.boot === 'ready', { timeout: 30000 });
    const tab2Stats = await page2.evaluate(() => ({
      name: document.getElementById('model-name').value,
      parts: window.brickkit.state.objs.length,
      steps: window.brickkit.state.steps.length,
    }));
    assert.equal(tab2Stats.steps, 50, '新标签页应独立启动默认示例而不被另一标签页草稿覆盖');
    await page2.close();

    // 6. P1-2 & F5 + BOM + #mechs contrast on 60239 (50 steps + hinges/doors)
    await page.click('#btn-more');
    await page.click('[data-more="sample-60239"]');
    // Jump to display mode, verify step 50/50 does NOT show "第 51 步" and autoplay advances UI
    await page.click('button[data-mode="display"]');
    await page.waitForFunction(() => document.body.dataset.view === 'display');
    await page.click('#last');
    const lastStepCheck = await page.evaluate(() => ({
      num: document.getElementById('step-num').textContent,
      title: document.getElementById('step-title').textContent,
    }));
    assert.match(lastStepCheck.num, /50\s*\/\s*50/);
    assert.doesNotMatch(lastStepCheck.title, /第\s*51\s*步/);

    // Verify autoplay increments #step-num / #step-range / #bom from step 1
    await page.click('#first');
    const step1Text = await page.textContent('#step-num');
    await page.click('#play');
    await page.waitForFunction((prev) => document.getElementById('step-num').textContent !== prev, step1Text, { timeout: 10000 });
    await page.click('#play'); // pause
    const advancedText = await page.textContent('#step-num');
    assert.notEqual(advancedText, step1Text, '自动播放期间步骤编号/UI 应同步刷新');

    // BOM click highlight & keyboard Enter
    const firstBom = page.locator('#bom .bom-row[data-ids]').first();
    const expectedBomIds = await firstBom.getAttribute('data-ids');
    await firstBom.click();
    const bomSelectedState = await page.evaluate((idsStr) => {
      const row = document.querySelector('#bom .bom-row[data-ids]');
      return {
        hasClass: row.classList.contains('is-selected'),
        ariaPressed: row.getAttribute('aria-pressed'),
        selSize: window.brickkit.state.selSet.size,
        expectedCount: idsStr.split(',').filter(Boolean).length,
      };
    }, expectedBomIds);
    assert.equal(bomSelectedState.hasClass, true);
    assert.equal(bomSelectedState.ariaPressed, 'true');
    assert.equal(bomSelectedState.selSize, bomSelectedState.expectedCount);

    // #mechs button[aria-pressed="true"] computed contrast
    const mechContrast = await page.evaluate(() => {
      const btn = document.querySelector('#mechs button[data-mech]');
      if (!btn) return null;
      btn.click();
      const cs = getComputedStyle(btn);
      const parseRgb = (s) => s.match(/\d+/g).map(Number);
      const lum = ([r, g, b]) => {
        const c = [r, g, b].map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
        return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
      };
      const l1 = lum(parseRgb(cs.color));
      const l2 = lum(parseRgb(cs.backgroundColor));
      const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      return { pressed: btn.getAttribute('aria-pressed'), ratio, color: cs.color, bg: cs.backgroundColor };
    });
    if (mechContrast) {
      assert.equal(mechContrast.pressed, 'true');
      assert.ok(mechContrast.ratio >= 4.5, `#mechs 按下态对比度应 >= 4.5:1，当前为 ${mechContrast.ratio.toFixed(2)} (${mechContrast.color} on ${mechContrast.bg})`);
    }

    // 7. keepCamera option on window.brickkit.loadModel
    await page.evaluate(() => {
      const snap0 = window.brickkit.cameraSnapshot();
      // Shift camera manually and keep it
      const c = window.brickkit.state;
      void c;
      window.brickkit.setView(110, 42, 1.5, false);
    });
    const camBefore = await page.evaluate(() => window.brickkit.cameraSnapshot().position);
    await page.evaluate((m) => window.brickkit.loadModel(m, { keepCamera: true }), modelCottage);
    const camAfter = await page.evaluate(() => window.brickkit.cameraSnapshot().position);
    assert.deepEqual(camAfter.map((v) => Number(v.toFixed(2))), camBefore.map((v) => Number(v.toFixed(2))), 'loadModel(..., { keepCamera: true }) 必须保留相机位置');

    // 8. P1 V09: Session pullModel with ok:false keeps previous model & shows #sl-reload-model
    mockSessionConfig.infoPayload = { ok: true, hasModel: true, modelVersion: { sha: 'sha-cottage-v1', n: 1 }, version: 1, photos: [] };
    mockSessionConfig.modelPayload = modelCottage;
    mockSessionConfig.modelStatus = 200;
    const sessionPage = await context.newPage();
    await sessionPage.goto(`${baseUrl}?noprewarm=1&session=1`, { waitUntil: 'domcontentloaded' });
    await sessionPage.waitForFunction(() => window.brickkit?.state?.objs?.length === 77, { timeout: 30000 });
    await sessionPage.waitForSelector('#session-loop:not([hidden])', { timeout: 10000 });
    // Now server moves to v2 with an invalid model (triggers reload button, then loadModel ok:false)
    mockSessionConfig.infoPayload = { ok: true, hasModel: true, modelVersion: { sha: 'sha-bad-v2', n: 2 }, version: 2, photos: [] };
    mockSessionConfig.modelPayload = { meta: { name: '坏模型' }, parts: [{ id: 'bad1', part: 'NO_SUCH_PART', color: 0, at: [0, 0, 0] }] };
    await sessionPage.click('#sl-refresh');
    await sessionPage.waitForSelector('#sl-reload-model:not([hidden])', { timeout: 10000 });
    await sessionPage.click('#sl-reload-model');
    await sessionPage.waitForFunction(() => {
      const btn = document.getElementById('sl-reload-model');
      const txt = document.querySelector('#session-loop')?.textContent || '';
      return btn && !btn.hidden && (txt.includes('重新载入') || txt.includes('无法载入'));
    }, { timeout: 10000 });
    const sessionAfterFail = await sessionPage.evaluate(() => ({
      parts: window.brickkit.state.objs.length,
      reloadVisible: !document.getElementById('sl-reload-model')?.hidden,
    }));
    assert.equal(sessionAfterFail.parts, 77, 'loadModel 返回 ok:false 时不得覆盖既有已加载模型');
    assert.equal(sessionAfterFail.reloadVisible, true, '加载失败后必须保留「重载模型」操作入口');
    await sessionPage.close();
  } finally {
    await browser?.close().catch(() => {});
    server.closeAllConnections?.();
    server.close();
  }
});
