import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { chromium } from 'playwright';

import { cat, partGeometry } from '../src/viewer/geom.js';
import { createThumbnails } from '../src/editor/thumbnails.js';
import {
  geometryAudit,
  setLdrawPack,
  onLdrawPackReady,
  hasLdrawPack,
  partDisplayGeometry,
} from '../src/editor/display-geometry.js';
import { createGeomRefresh } from '../src/viewer/geom-refresh.js';
import { createVirtualGrid } from '../src/editor/library/virtual-grid.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const chromeExe = [
  process.env.CHROMIUM_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].filter(Boolean).find((p) => fs.existsSync(p));

function inspectUnderside(id) {
  const d = cat.parts[id];
  assert.ok(d, `catalog must contain part ${id}`);
  const g = partGeometry(id);
  const pos = g.main.getAttribute('position').array;
  const nor = g.main.getAttribute('normal').array;
  const H = d.h * 0.4;
  let totalDown = 0;
  let flatBottom = 0;
  let recessed = 0;
  for (let i = 0; i < pos.length; i += 3) {
    if (nor[i + 1] < -0.5) {
      totalDown++;
      if (pos[i + 1] > 0.04 && pos[i + 1] < H - 0.01) recessed++;
      else if (pos[i + 1] <= 0.01) flatBottom++;
    }
  }
  return { d, totalDown, flatBottom, recessed };
}

test('Issue #2a-1: antistudCenter 圆件 14769 生成底腔凹陷，而无底孔圆滑件 2654 保持平底实心', () => {
  const r14769 = inspectUnderside('14769');
  assert.equal(Boolean(r14769.d.antistudCenter), true, '14769 应标记 antistudCenter');
  assert.ok(r14769.recessed > 0, `14769 底面应包含凹腔顶壁顶点 (recessed=${r14769.recessed})`);
  assert.ok(r14769.flatBottom > 0, '14769 外圈底沿应存在贴地顶点');

  const r2654 = inspectUnderside('2654');
  assert.equal(r2654.recessed, 0, '2654 无底孔受体，底面必须保持平底实心');
  assert.ok(r2654.flatBottom > 0, '2654 应具有平底面片');
});

test('Issue #2a-2: Z 向跨越拱门 (2339/5843) 与倒置拱门 (78666/18653/6806) 生成真实镂空底腔', () => {
  for (const id of ['2339', '5843', '78666', '18653', '6806', '3307', '3659', '6182']) {
    const info = inspectUnderside(id);
    assert.ok(
      info.recessed > 0,
      `拱门 ${id} (${info.d.size}, h=${info.d.h}) 必须具有凹陷下表面顶点，实测 recessed=${info.recessed}`,
    );
  }
});

test('Issue #2a-3: 多盒分支底座/轮拱/支架 (30029/4212b/30131/35446/50745/28324/99781) 具备底面凹腔', () => {
  for (const id of ['30029', '4212b', '30131', '35446', '50745', '28324', '99781', '4865b']) {
    const info = inspectUnderside(id);
    assert.ok(
      info.recessed > 0,
      `零件 ${id} (${info.d.kind}) 必须具有凹陷底腔顶点，实测 recessed=${info.recessed}`,
    );
  }
});

test('Issue #2b-1: 缩略图缓存按 param/real 分层，不把参数化图锁死在持久层，且保留 thumbPersistKey 正则尾缀', async () => {
  let realReadyFlag = false;
  const store = new Map();
  const persist = {
    async get(k) { return store.get(k) ?? null; },
    async set(k, v) { store.set(k, v); },
    async delete(k) { store.delete(k); },
  };
  let renderCount = 0;
  const thumbs = createThumbnails({
    persist,
    isRealReady: () => realReadyFlag,
    _renderer: {
      async warmup() { return true; },
      async renderAsync(partId) {
        renderCount++;
        return {
          url: `data:image/png;base64,${realReadyFlag ? 'REAL' : 'PARAM'}_${partId}_${renderCount}`,
          canvas: null,
          real: realReadyFlag,
          source: realReadyFlag ? 'ldraw-pack' : 'param',
        };
      },
    },
  });

  try {
    const paramKey = thumbs.keyOf('3001', 15);
    assert.match(paramKey, /:param:3001@15$/, '未就绪时 keyOf 应包含 :param: 层级并保持 :partId@color 尾缀');
    assert.equal(paramKey.match(/:([^:]+)@[^@]*$/)?.[1], '3001', 'main.js thumbPersistKey 正则必须能提取 partId');

    // 1. 真实几何未就绪时渲染参数化缩略图：不应写入 ldraw 模式的持久化存储
    const rParam = await thumbs.get('3001', { color: 15 });
    assert.equal(rParam.real, false);
    assert.equal(rParam.tier, 'param');
    assert.equal(store.size, 0, 'ldraw 模式下临时参数化缩略图不得永久写入 IndexedDB');

    // 2. 即使持久层中残留旧版无标签条目或 param 条目，真实几何就绪后也必须重新渲染真实图
    realReadyFlag = true;
    const realKey = thumbs.keyOf('3001', 15);
    assert.match(realKey, /:real:3001@15$/, '真实几何就绪后 keyOf 应切换为 :real: 层级');
    store.set(realKey, JSON.stringify({ v: 1, tier: 'param', real: false, url: 'data:image/png;base64,STALE_PARAM' }));

    assert.equal(thumbs.getSync('3001', 15), null, '真实几何就绪后 getSync 不得返回旧参数化缓存');
    const rReal = await thumbs.get('3001', { color: 15 });
    assert.equal(rReal.real, true);
    assert.equal(rReal.tier, 'real');
    assert.match(rReal.url, /REAL_3001_/);
    assert.ok(store.has(realKey), '真实几何缩略图应写入持久层');
    assert.equal(thumbs.getSync('3001', 15)?.url, rReal.url);

    // 3. invalidateParametric 只清理 param 条目，不误删已就绪的 real 条目
    thumbs.invalidateParametric(['3001']);
    assert.equal(thumbs.getSync('3001', 15)?.url, rReal.url, 'invalidateParametric 不应删除 real 缓存');

    // 4. invalidateParts 同时清理内存与持久层的 real/param/legacy 键
    thumbs.invalidateParts(['3001']);
    assert.equal(thumbs.getSync('3001', 15), null);
    assert.equal(store.has(realKey), false);
  } finally {
    thumbs.dispose();
  }
});

test('Issue #2b-2: cancelPending() 在上一帧渲染在途时被调用，紧随其后的 get(3001) 不饿死、不复用已取消 Promise', async () => {
  let releaseFirstRender = null;
  let callIndex = 0;
  const thumbs = createThumbnails({
    isRealReady: () => true,
    _renderer: {
      async warmup() { return true; },
      renderAsync(partId) {
        callIndex++;
        if (callIndex === 1) {
          return new Promise((resolve) => {
            releaseFirstRender = () => resolve({
              url: `data:image/png;base64,FIRST_${partId}`,
              canvas: null,
              real: true,
            });
          });
        }
        return Promise.resolve({
          url: `data:image/png;base64,SECOND_${partId}_${callIndex}`,
          canvas: null,
          real: true,
        });
      },
    },
  });

  try {
    // 启动第 1 次 3001 渲染并使其处于在途状态
    const p1 = thumbs.get('3001', { color: 4 });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(typeof releaseFirstRender, 'function', '第 1 次渲染应已进入 renderAsync');

    // 模拟打开零件库后立刻输入搜索词触发 cancelPending() + 立即重请求 3001
    thumbs.cancelPending();
    const p2 = thumbs.get('3001', { color: 4 });
    assert.notEqual(p1, p2, 'cancelPending 后新请求不得复用到已作废的旧 pending Promise');

    // 释放第 1 次在途渲染，验证队列继续消费 p2 而不会把 running 置 false 后停摆
    releaseFirstRender();
    const [res1, res2] = await Promise.all([p1, p2]);
    assert.equal(res1, null, '被 cancelPending 作废的旧请求应解析为 null');
    assert.ok(res2 && res2.real === true, '紧随其后的新请求必须成功完成渲染');
    assert.match(res2.url, /^data:image\/png;base64,SECOND_3001_/);
  } finally {
    thumbs.dispose();
  }
});

test('Issue #2b-3: setLdrawPack 清理非 pack-loading 的 param 审计记录并触发 onLdrawPackReady 与 createGeomRefresh 联动刷新', async () => {
  geometryAudit.sources.set('3001', { source: 'param', why: 'early-sync-fallback' });
  geometryAudit.misses.add('3001');

  const packEvents = [];
  const off = onLdrawPackReady((ev) => packEvents.push(ev));

  const invalidatedParam = [];
  let refreshedThumbs = 0;
  let detailRefreshedPart = null;
  let stageRefreshed = 0;

  const prevDocument = globalThis.document;
  globalThis.document = { body: { dataset: { boot: 'ready' } } };

  createGeomRefresh({
    perfMark: () => {},
    catalogIndex: { clearStatsCache: () => {} },
    thumbnails: {
      invalidateParametric: (ids) => invalidatedParam.push(ids),
      invalidateParts: () => {},
    },
    getLibraryUI: () => ({
      refreshThumbs: () => { refreshedThumbs++; },
      dialog: {
        isOpen: () => true,
        grid: { cardRects: () => ({ '3001': { top: 0, height: 100 } }) },
        detail: {
          isOpen: () => true,
          partId: '3001',
          adapter: {
            setPart: (pid) => { detailRefreshedPart = pid; return { ok: true, real: true }; },
          },
        },
      },
    }),
    modelScene: {
      S: {
        model: { parts: [{ part: '3001' }] },
        steps: [{ n: 1 }],
        stepIdx: 0,
        playing: false,
        sel: null,
        hidden: new Set(),
        emode: 'layer',
        explode: { cur: 0, target: 0 },
      },
      load: () => { stageRefreshed++; },
    },
    jointDrag: { active: false, refresh: () => {} },
    requestRender: () => {},
    documentStore: { modelSnapshot: () => ({ parts: [{ part: '3001' }] }), subscribe: () => () => {} },
    events: { on: () => () => {}, emit: () => {} },
  });

  try {
    const fakeSource = {
      has: (id) => id === '3001',
      build: (_id, color) => ({
        groups: { [color]: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]) },
        lines: new Float32Array(0),
        stats: { tris: 1 },
      }),
    };
    setLdrawPack({ source: fakeSource, meta: { version: 'test' } });

    assert.equal(hasLdrawPack(), true);
    assert.equal(geometryAudit.sources.has('3001'), false, 'setLdrawPack 必须清除已被包覆盖的 param 审计项');
    assert.equal(geometryAudit.misses.has('3001'), false, 'setLdrawPack 必须清除已被包覆盖的 misses 项');
    assert.equal(packEvents.length, 1);
    assert.deepEqual(packEvents[0].upgraded, ['3001']);

    const built = partDisplayGeometry('3001');
    assert.equal(built.real, true, '清除旧 param 记录后 partDisplayGeometry 应返回 real=true');

    await new Promise((r) => setTimeout(r, 10));
    assert.ok(invalidatedParam.length >= 1, 'createGeomRefresh 应调用 thumbnails.invalidateParametric');
    assert.ok(refreshedThumbs >= 1, 'createGeomRefresh 应触发打开状态零件库的 refreshThumbs()');
    assert.equal(detailRefreshedPart, '3001', 'createGeomRefresh 应原地刷新详情页当前零件');
    assert.ok(stageRefreshed >= 1, 'createGeomRefresh 应刷新舞台几何');
  } finally {
    off();
    setLdrawPack({ source: null, meta: null });
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
  }
});

test('Issue #2b-4: virtual-grid.js 将跨帧 buildBatch 存入 rafToken 并在 dispose() 时取消且推进 paintGeneration', () => {
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCaf = globalThis.cancelAnimationFrame;
  /**
   * 确定性时间源。
   *
   * 根因：`virtual-grid.js` 的 `buildBatch` 用真实 `performance.now()` 做 `CARD_BUDGET_MS = 6`
   * 的单帧预算检查。并行 `npm test`（同时跑几十个文件、CPU 被打满）时，真实时钟在两张卡之间
   * 就能走完 6ms，于是第一批只建了 1 张就让出主线程，`initialChildCount` 变成 1——
   * 断言本身没错，错的是「用墙钟给并行的测试定预算」。
   *
   * 这里把它换成单调、步进极小的假时钟：预算永远走不完，第一批必然建满 `CARDS_PER_BATCH = 6`。
   * 断言一条不放宽（6 张、rAF 排上、dispose 取消、paintGeneration 守卫全保留）。
   */
  const prevPerformance = globalThis.performance;
  const TIME_STEP_MS = 0.001;
  let fakeNow = 1000;
  globalThis.performance = {
    now: () => { fakeNow += TIME_STEP_MS; return fakeNow; },
    timeOrigin: typeof prevPerformance?.timeOrigin === 'number' ? prevPerformance.timeOrigin : 0,
  };
  const scheduledRafs = new Map();
  const cancelledRafs = [];
  let nextRafId = 100;

  globalThis.requestAnimationFrame = (cb) => {
    const id = ++nextRafId;
    scheduledRafs.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    cancelledRafs.push(id);
    scheduledRafs.delete(id);
  };

  function makeFakeDoc() {
    function makeNode(tag) {
      const attrs = new Map();
      const classes = new Set();
      const listeners = new Map();
      const node = {
        tagName: String(tag).toUpperCase(),
        ownerDocument: null,
        parentNode: null,
        children: [],
        dataset: {},
        style: { setProperty(k, v) { this[k] = v; } },
        clientWidth: 800,
        clientHeight: 600,
        scrollTop: 0,
        textContent: '',
        get className() { return [...classes].join(' '); },
        set className(v) {
          classes.clear();
          String(v || '').split(/\s+/).filter(Boolean).forEach((c) => classes.add(c));
        },
        get firstChild() { return this.children[0] || null; },
        get nextSibling() {
          if (!this.parentNode) return null;
          const idx = this.parentNode.children.indexOf(this);
          return idx >= 0 ? (this.parentNode.children[idx + 1] || null) : null;
        },
        classList: {
          add: (...cs) => cs.forEach((c) => classes.add(c)),
          remove: (...cs) => cs.forEach((c) => classes.delete(c)),
          toggle: (c, force) => (force === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (force ? classes.add(c) : classes.delete(c))),
          contains: (c) => classes.has(c),
        },
        setAttribute(k, v) {
          attrs.set(k, String(v));
          if (k === 'class') String(v).split(/\s+/).filter(Boolean).forEach((c) => classes.add(c));
          if (k.startsWith('data-')) {
            const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
            this.dataset[camel] = String(v);
          }
        },
        getAttribute(k) { return attrs.get(k) ?? null; },
        removeAttribute(k) { attrs.delete(k); },
        append(...nodes) {
          for (const n of nodes) {
            if (n && typeof n === 'object') {
              n.remove?.();
              n.parentNode = this;
              this.children.push(n);
            }
          }
        },
        removeChild(child) {
          const idx = this.children.indexOf(child);
          if (idx >= 0) {
            this.children.splice(idx, 1);
            child.parentNode = null;
          }
        },
        insertBefore(newNode, refNode) {
          newNode.remove?.();
          newNode.parentNode = this;
          if (!refNode) {
            this.children.push(newNode);
            return newNode;
          }
          const idx = this.children.indexOf(refNode);
          if (idx >= 0) this.children.splice(idx, 0, newNode);
          else this.children.push(newNode);
          return newNode;
        },
        remove() {
          if (this.parentNode) this.parentNode.removeChild(this);
        },
        addEventListener(type, fn) {
          if (!listeners.has(type)) listeners.set(type, []);
          listeners.get(type).push(fn);
        },
        removeEventListener(type, fn) {
          const arr = listeners.get(type);
          if (!arr) return;
          const i = arr.indexOf(fn);
          if (i >= 0) arr.splice(i, 1);
        },
        getBoundingClientRect() { return { left: 0, top: 0, width: 800, height: 600 }; },
        querySelector(sel) {
          const cls = sel.startsWith('.') ? sel.slice(1) : null;
          const visit = (el) => {
            for (const c of el.children || []) {
              if (cls && c.classList?.contains(cls)) return c;
              const hit = visit(c);
              if (hit) return hit;
            }
            return null;
          };
          return visit(this);
        },
        querySelectorAll() { return []; },
      };
      return node;
    }
    const doc = {
      defaultView: null,
      createElement(tag) {
        const n = makeNode(tag);
        n.ownerDocument = doc;
        return n;
      },
      createElementNS(_ns, tag) {
        const n = makeNode(tag);
        n.ownerDocument = doc;
        return n;
      },
    };
    return doc;
  }

  try {
    const doc = makeFakeDoc();
    const mount = doc.createElement('div');
    const items = Array.from({ length: 40 }, (_, i) => ({
      partId: `p${i}`,
      name: `Part ${i}`,
      zh: `零件 ${i}`,
      sizeLabel: '2×4',
      category: 'brick',
    }));

    const grid = createVirtualGrid({
      mount,
      items: () => items,
      thumbnails: {
        getSync: () => null,
        get: () => new Promise(() => {}),
      },
      colors: cat.colors,
      onOpen: () => {},
      autoPaint: false,
    });

    grid.paint(true);
    const initialChildCount = grid.canvas.children.length;
    assert.equal(initialChildCount, 6, '首帧应只构建首个 BATCH (6 张卡片) 并让出主线程');
    assert.ok(scheduledRafs.size >= 1, '未建完的 buildBatch 应通过 requestAnimationFrame 排入 rafToken');

    const pendingCallbacks = [...scheduledRafs.values()];
    grid.dispose();
    assert.ok(cancelledRafs.length >= 1, 'dispose() 必须调用 cancelAnimationFrame(rafToken)');

    // 即使残留的 rAF 回调在 dispose 后被强行触发，paintGeneration 守卫也必须阻止任何 DOM 写入
    const countAfterDispose = grid.canvas.children.length;
    for (const cb of pendingCallbacks) cb();
    assert.equal(grid.canvas.children.length, countAfterDispose, 'dispose() 后跨帧 buildBatch 绝不能再修改 DOM');
  } finally {
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCaf;
    if (prevPerformance === undefined) delete globalThis.performance;
    else globalThis.performance = prevPerformance;
  }
});

test(
  'Issue #2b-5 & #2c (Browser E2E): 零件库打开后立即搜索 3001 不卡在加载中占位；详情页同件几何热升级保持用户旋转后的底面视角',
  { skip: !chromeExe && '需要 Chrome 或 Edge 执行 WebGL 与真实 DOM 测试' },
  async () => {
    const entryCode = `
      import * as THREE from 'three';
      import { cat } from './src/viewer/geom.js';
      import { createCatalogIndex } from './src/editor/catalog-index.js';
      import { createThumbnails } from './src/editor/thumbnails.js';
      import { createLibraryDialog } from './src/editor/library/library-dialog.js';
      import { createDetailMountFactory } from './src/viewer/detail-mount.js';
      import { partDisplayGeometry } from './src/editor/display-geometry.js';

      window.__TEST_BOOT__ = {
        THREE,
        cat,
        createCatalogIndex,
        createThumbnails,
        createLibraryDialog,
        createDetailMountFactory,
        partDisplayGeometry,
      };
    `;

    const bundled = await esbuild.build({
      stdin: {
        contents: entryCode,
        resolveDir: ROOT,
        sourcefile: 'test-entry.js',
        loader: 'js',
      },
      bundle: true,
      format: 'iife',
      write: false,
      logLevel: 'silent',
    });
    const jsText = bundled.outputFiles[0].text;

    const browser = await chromium.launch({
      executablePath: chromeExe,
      headless: true,
      args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox'],
    });

    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await page.setContent('<!doctype html><html><head><meta charset="utf-8"></head><body><div id="app" style="width:1200px;height:760px;"></div></body></html>');
      await page.addScriptTag({ content: jsText });

      // 1) 验证 #2b P2：open() 后立刻（首帧完成前）输入 3001 搜索，卡片不卡在“加载中”占位
      const searchResult = await page.evaluate(async () => {
        const { cat, createCatalogIndex, createThumbnails, createLibraryDialog } = window.__TEST_BOOT__;
        const mount = document.getElementById('app');
        const catalogIndex = createCatalogIndex({ cat });

        let renderCall = 0;
        const REAL_3001_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
        const thumbs = createThumbnails({
          isRealReady: () => true,
          _renderer: {
            async warmup() { return true; },
            async renderAsync(partId) {
              renderCall++;
              // 模拟首屏预渲染在途 25ms，此时用户立刻输入 3001 触发 cancelPending
              await new Promise((r) => setTimeout(r, 25));
              return {
                url: partId === '3001' ? REAL_3001_URL : ('data:image/png;base64,OTHER_' + partId),
                canvas: null,
                real: true,
                source: 'ldraw',
              };
            },
          },
        });

        const dlg = createLibraryDialog({
          mount,
          events: { on: () => () => {}, emit: () => {} },
          catalogIndex,
          tray: {
            list: () => [],
            add: () => ({ ok: true }),
            counts: () => ({ kinds: 0, total: 0 }),
            clear: () => {},
          },
          thumbnails: thumbs,
          colors: cat.colors,
          detailMount: () => ({ dispose() {} }),
        });

        dlg.open();
        // 在首帧 afterPaint 完成前立刻搜索 3001（复现 recheck.mjs 的时序）
        const input = dlg.el.querySelector('input[type="search"]');
        input.value = '3001';
        input.dispatchEvent(new Event('input', { bubbles: true }));

        const deadline = performance.now() + 1500;
        let cardImgSrc = '';
        let allCatBtnText = '';
        while (performance.now() < deadline) {
          const card = dlg.grid?.cardEl('3001');
          const img = card?.querySelector('.wb-lib-card-thumb');
          cardImgSrc = img?.getAttribute('src') || '';
          allCatBtnText = dlg.catButtons.get('all')?.querySelector('.wb-lib-cat-count')?.textContent || '';
          if (cardImgSrc === REAL_3001_URL && allCatBtnText !== '' && allCatBtnText !== '0') break;
          await new Promise((r) => setTimeout(r, 20));
        }

        dlg.dispose();
        thumbs.dispose();
        return {
          hasGrid: Boolean(dlg.grid),
          cardImgSrc,
          matchedRealUrl: cardImgSrc === REAL_3001_URL,
          allCatBtnText,
          renderCall,
        };
      });

      assert.equal(searchResult.hasGrid, true, 'open() 后立即输入搜索词仍必须挂载虚拟网格');
      assert.equal(searchResult.matchedRealUrl, true, `3001 卡片缩略图必须从加载中占位升级为真实 PNG，实测 src=${searchResult.cardImgSrc.slice(0, 60)}`);
      assert.ok(Number(searchResult.allCatBtnText) > 0, `onQueryChanged 早于首帧时分类计数仍必须完成绘制，实测 ${searchResult.allCatBtnText}`);

      // 2) 验证 #2c：详情页真实几何升级与重挂时保留用户的相机旋转角度、缩放与颜色
      const detailResult = await page.evaluate(async () => {
        const { THREE, createDetailMountFactory, partDisplayGeometry } = window.__TEST_BOOT__;
        const createDetailMount = createDetailMountFactory({
          scene: { environment: null },
          V3: THREE.Vector3,
          modelScene: {
            geometryOf: (pid) => partDisplayGeometry(pid),
          },
        });
        const detailMount = createDetailMount();
        const container = document.createElement('div');
        container.style.cssText = 'width:240px;height:240px;';
        document.body.appendChild(container);

        // 初次挂载 14769
        const ad = detailMount(container, '14769', { color: 14, view: { az: 40, el: 20 } });
        await new Promise((r) => requestAnimationFrame(r));
        const initSnap = ad.debugSummary();

        // 用户旋转到底面观察 (el: 20 - 75 = -55) 并拉近镜头
        ad.orbitBy(-15, -75);
        ad.zoomBy(0.8);
        await new Promise((r) => requestAnimationFrame(r));
        const orbitedSnap = ad.debugSummary();

        // 再追加一段尚未经过 rAF flush 的 pending 旋转 (+5, -5)，紧接着触发同件几何升级 setPart('14769')（不传色号）
        ad.orbitBy(5, -5);
        ad.setPart('14769');
        const upgradedSnap = ad.debugSummary();

        // 再次通过 detailMount 原地重挂同一零件（处于可见态）
        detailMount(container, '14769', { color: 14, preserveView: true });
        const remountedSnap = ad.debugSummary();

        // 切换到不同零件 3001：应当重置回初始配置视角 (40, 20)
        ad.setPart('3001', 4);
        const switchedSnap = ad.debugSummary();

        // 旋转后调用 resetView()：应重置回初始配置视角 (40, 20)
        ad.orbitBy(20, 15);
        await new Promise((r) => requestAnimationFrame(r));
        ad.resetView();
        const resetSnap = ad.debugSummary();

        ad.dispose();
        container.remove();
        return { initSnap, orbitedSnap, upgradedSnap, remountedSnap, switchedSnap, resetSnap };
      });

      assert.equal(detailResult.initSnap.az, 40);
      assert.equal(detailResult.initSnap.el, 20);
      assert.equal(detailResult.orbitedSnap.az, 25);
      assert.equal(detailResult.orbitedSnap.el, -55);
      assert.equal(detailResult.upgradedSnap.az, 30, '同件 setPart 升级应保留已旋转角度并结算在途 pendingAz');
      assert.equal(detailResult.upgradedSnap.el, -60, '同件 setPart 升级应保留底面仰角并结算在途 pendingEl');
      assert.equal(detailResult.upgradedSnap.dist, detailResult.orbitedSnap.dist, '同件 setPart 升级应保留用户缩放距离');
      assert.equal(detailResult.remountedSnap.az, 30, '同件 detailMount 重挂不得将视角重置回顶视');
      assert.equal(detailResult.remountedSnap.el, -60, '同件 detailMount 重挂不得将底面仰角重置回顶视');
      assert.equal(detailResult.switchedSnap.az, 40, '切换到不同零件时应重置方位角为初始配置视角 40°');
      assert.equal(detailResult.switchedSnap.el, 20, '切换到不同零件时应重置仰角为初始配置视角 20°');
      assert.equal(detailResult.resetSnap.az, 40, 'resetView() 应重置方位角为初始配置视角 40°');
      assert.equal(detailResult.resetSnap.el, 20, 'resetView() 应重置仰角为初始配置视角 20°');
    } finally {
      await browser.close();
    }
  },
);
