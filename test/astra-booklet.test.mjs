// 拼装图纸 PDF 分页（Astra 回归）：一个 `.page` 必须**恰好**印在**一张** A4 上。
//
// 本轮修的真身（`out/astra-ab/kit/model.booklet.pdf`）：DOM 里 20 个 `.page`，PDF 却是 22 页，
// 且前两页全白。原因**不是**「某个 `.page` 太高被页缝切开」，而是 v3 的
// `#scroll-track{height:200vh}`（屏幕上的滚动行程）留在打印文档流里，打印态 200vh 按纸张高度
// 解析 = 2 整页空白，把整份图纸整体后移两页。次生风险是 `.page{overflow:hidden}`：
// 纸面装不下的内容会被静默裁掉，页数仍可能对得上。
//
// 修法：
//   · `src/viewer/style.css` 的 `@media print` 清掉屏幕专用占位（`#scroll-track`、`#footer`、
//     `#book` 的 `100vh` 最小高度），并给 `.page` 补 `break-inside:avoid`；
//   · 独立图纸页模板 `booklet-page.js` 的 `BOOKLET_CSS` 同步补 `break-inside:avoid`；
//   · `booklet.js` 抽出纯函数 `auditPrintPagination`，把「页数一致 / 逐页对齐 / 未截断」
//     变成可断言的判据——不再靠肉眼看 PDF。
//
// 本文件钉死四件事：
//   ① 纯函数正例 + 反例：页数多/少、整体后移、纸高不是 A4、单个 `.page` 高度不符、内容溢出、
//      空白页、非法入参（只测「能报」不测「不误报」等于没测）；
//   ② `src/viewer/style.css` 打印块必须清掉滚动行程与视口最小高度，`.page` 必须是 A4 且不跨页；
//   ③ `booklet-page.js` 的打印模板同样不许跨页；
//   ④ 浏览器实测：把模型真的印成 PDF，断言「PDF 页数 == DOM `.page` 数、逐页 top 对齐、
//      无内部溢出、纸面是 A4 横版」。优先用 `out/astra-ab/kit/model.brick.json`（本缺陷的复现件），
//      没有该产物时退化成内置小模型（同样走 `#view=book` + `page.pdf()` 的真实路径）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  A4_LANDSCAPE_MM, auditPrintPagination, pdfPageOfTop, pxPerMm,
} from '../src/viewer/booklet.js';
import { mergeCatalogParts } from '../src/core/core.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PAGE_H = pxPerMm(A4_LANDSCAPE_MM.h);   // 210mm → 793.70px
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

// ════════════════════════════════════════════════════════════════════════
// ① 纯函数：A4 换算 + 分页对账（正例 + 反例）
// ════════════════════════════════════════════════════════════════════════
const alignedPages = (n) => Array.from({ length: n }, (_, i) => ({ topPx: i * PAGE_H, heightPx: PAGE_H, overflowPx: 0 }));
const codesOf = (r) => r.problems.map((p) => p.code);

test('A4 横版纸高换算与「top 偏移 → 第几张纸」映射', () => {
  assert.deepEqual(A4_LANDSCAPE_MM, { w: 297, h: 210 });
  assert.ok(Math.abs(PAGE_H - 793.7008) < 1e-3, `210mm 应换算成 793.70px，实际 ${PAGE_H}`);
  assert.equal(pdfPageOfTop(0, PAGE_H), 1);
  assert.equal(pdfPageOfTop(PAGE_H, PAGE_H), 2);
  assert.equal(pdfPageOfTop(PAGE_H * 2, PAGE_H), 3);
  // 缺陷现场：200vh@900px = 1800px 的空白，把第 1 个 .page 顶到第 3 张纸上
  assert.equal(pdfPageOfTop(1800, PAGE_H), 3);
  // 非法入参返回 null，不抛错、不返回 NaN
  assert.equal(pdfPageOfTop(Number.NaN, PAGE_H), null);
  assert.equal(pdfPageOfTop(0, 0), null);
});

test('对账正例：20 个 .page → 20 页、逐页对齐、无溢出才是 ok', () => {
  const r = auditPrintPagination({
    domPages: 20, pdfPages: 20, pages: alignedPages(20), pageHeightPx: PAGE_H, blankPdfPages: [],
  });
  assert.deepEqual(r.problems, []);
  assert.equal(r.ok, true);
});

test('对账反例（缺陷现场）：DOM 20 / PDF 22 + 前两页空白 + 整体后移两页 → 三种问题都要报', () => {
  const shifted = alignedPages(20).map((p) => ({ ...p, topPx: p.topPx + 2 * PAGE_H }));
  const r = auditPrintPagination({
    domPages: 20, pdfPages: 22, pages: shifted, pageHeightPx: PAGE_H, blankPdfPages: [1, 2],
  });
  assert.equal(r.ok, false);
  const codes = codesOf(r);
  assert.ok(codes.includes('page-count-mismatch'), 'PDF 比 DOM 多 2 页必须报');
  assert.equal(codes.filter((c) => c === 'blank-pdf-page').length, 2, '两张空白页必须各报一条');
  assert.equal(codes.filter((c) => c === 'page-not-aligned').length, 20, '整体后移后每个 .page 都不在页首');
  // 定位到具体页面：第 1 个 .page 被印在第 3 张纸上
  const first = r.problems.find((p) => p.code === 'page-not-aligned');
  assert.equal(first.page, 1);
  assert.match(first.detail, /第 3 张纸/);
});

test('对账反例：页数比 DOM 少、单个 .page 高度不符、纸面不是 A4 都要报', () => {
  const fewer = auditPrintPagination({ domPages: 20, pdfPages: 19, pages: alignedPages(20), pageHeightPx: PAGE_H });
  assert.ok(codesOf(fewer).includes('page-count-mismatch'), 'PDF 页数少于 DOM 必须报（页面被合并/丢失）');

  const wrongHeight = alignedPages(3).map((p, i) => (i === 1 ? { ...p, heightPx: PAGE_H / 2 } : p));
  const r1 = auditPrintPagination({ domPages: 3, pdfPages: 3, pages: wrongHeight, pageHeightPx: PAGE_H });
  const h1 = r1.problems.filter((p) => p.code === 'page-height-mismatch');
  assert.equal(h1.length, 1, '只有第 2 个 .page 高度不对，应只报一条');
  assert.equal(h1[0].page, 2);

  // 纸面是 Letter（279.4mm）而不是 A4 横版：即使逐页对齐也必须报
  const letter = pxPerMm(279.4);
  const r2 = auditPrintPagination({ domPages: 2, pdfPages: 2, pages: alignedPages(2).map((p) => ({ ...p })), pageHeightPx: letter });
  assert.ok(codesOf(r2).includes('paper-height-mismatch'), '纸高不是 210mm 必须报');
});

test('对账反例：内容超出纸面（会被 overflow:hidden 裁掉）即使页数一致也要报', () => {
  const pages = alignedPages(20).map((p, i) => (i === 17 ? { ...p, overflowPx: 886 } : p));
  const r = auditPrintPagination({ domPages: 20, pdfPages: 20, pages, pageHeightPx: PAGE_H });
  assert.equal(r.ok, false);
  assert.deepEqual(codesOf(r), ['content-truncated'], '页数对齐、只有第 18 页被截断');
  assert.equal(r.problems[0].page, 18);
});

test('对账入参：非法页数 / 缺纸高必须明确报错，不能静默通过', () => {
  const r = auditPrintPagination({ domPages: 0, pdfPages: 0, pages: [], pageHeightPx: null });
  assert.equal(r.ok, false);
  const codes = codesOf(r);
  assert.ok(codes.includes('dom-pages-invalid'));
  assert.ok(codes.includes('pdf-pages-invalid'));
  assert.ok(codes.includes('page-height-missing'));
  // 空参数不抛错（诊断入口可能拿到半成品数据）
  assert.equal(auditPrintPagination().ok, false);
});

// ════════════════════════════════════════════════════════════════════════
// ② 打印样式：屏幕专用的文档流占位必须在打印态清零
// ════════════════════════════════════════════════════════════════════════
/** 抽取 CSS/JS 源码里 `@media print{…}` 的块体（配对大括号，允许内部有规则）。
 *  必须要求 `@media print` 后面紧跟 `{`：源码注释里会提到「@media print」而不带规则体。 */
function printBlockOf(css) {
  const m = /@media\s+print\s*\{/.exec(css);
  if (!m) return '';
  const open = m.index + m[0].length - 1;
  let depth = 0;
  for (let i = open; i < css.length; i++) {
    if (css[i] === '{') depth++;
    else if (css[i] === '}') { depth--; if (!depth) return css.slice(open + 1, i); }
  }
  return css.slice(open + 1);
}
/** 取块内某个选择器（精确匹配选择器整体）的声明体；找不到返回 null。 */
function declarationsOf(block, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`(?:^|[}\\n\\s])${escaped}\\s*\\{([^}]*)\\}`).exec(block);
  return m ? m[1] : null;
}

test('工作台打印样式：@page 是 A4 横版，打印态清掉 #scroll-track 与视口最小高度', () => {
  const css = fs.readFileSync(path.join(ROOT, 'src/viewer/style.css'), 'utf8');
  assert.match(css, /@page\{size:A4 landscape;margin:0\}/, '必须显式声明 A4 横版纸面（preferCSSPageSize 依赖它）');
  const block = printBlockOf(css);
  assert.ok(block.length > 0, 'style.css 必须有 @media print 块');

  // 真凶：v3 的 #scroll-track{height:200vh}。打印态不清掉它 = 2 整页空白（astra 22 vs 20）。
  assert.match(block, /#scroll-track[^{}]*\{[^}]*display:\s*none\s*!important/,
    '打印态必须 display:none 掉 #scroll-track：200vh 只是屏幕滚动行程，打印时按纸高解析会多出两页空白');
  // book-direct 的 #book{min-height:100vh}：打印时 1 个纸高，单页图纸会因此多印一页空白。
  const book = declarationsOf(block, '#book');
  assert.ok(book, '打印块必须有 #book 规则');
  assert.match(book, /min-height:\s*0\s*!important/, '#book 在打印态的 min-height 必须清零（100vh 会变成 1 个纸高）');
  assert.match(book, /overflow:\s*visible/, '#book 打印态必须去掉滚动容器语义，否则长图纸被裁在容器里');
  // 文档流里其他屏幕专用块（顶栏/舞台/工具栏/toast/页脚）也必须隐藏，否则第一个 .page 会整体偏移。
  assert.match(block, /#appbar[^{}]*#view3d[^{}]*\{[^}]*display:\s*none\s*!important/, '顶栏与舞台必须隐藏');
  assert.match(block, /#footer[^{}]*\{[^}]*display:\s*none\s*!important/, '页脚必须隐藏（它会把 .page 整体往下顶）');
});

test('工作台打印样式：.page 是固定 A4 单容器，且不允许跨页', () => {
  const block = printBlockOf(fs.readFileSync(path.join(ROOT, 'src/viewer/style.css'), 'utf8'));
  const decl = declarationsOf(block, '.page');
  assert.ok(decl, '打印块必须有 .page 规则');
  assert.match(decl, /width:\s*297mm/, '.page 打印宽度必须是 297mm');
  assert.match(decl, /height:\s*210mm/, '.page 打印高度必须是 210mm');
  assert.match(decl, /break-inside:\s*avoid/, '.page 是单个容器，必须禁止跨页断开');
  assert.match(decl, /page-break-inside:\s*avoid/, '旧浏览器前缀 page-break-inside 必须一起写');
  assert.match(decl, /break-after:\s*page/, '每个 .page 之后必须强制分页');
  assert.match(block, /\.page:last-child\{[^}]*break-after:\s*auto/, '最后一页之后不能再分页（否则多一页空白）');
  // 类名碰撞：侧栏「可开合」列表项的 `.mech{border-top:1px solid var(--hair)}` 也会命中图纸的可开合页
  // （`class="page mech"`），打印时那 1px 会变成压在纸顶边的米色发丝线。
  assert.match(block, /\.page\.mech\{[^}]*border-top:\s*0/, '打印态必须清掉 .page.mech 从侧栏继承的 1px 上边框');
});

test('独立图纸页模板（BOOKLET_CSS）：.p-page 同样是 A4 单容器且不许跨页', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/viewer/booklet-page.js'), 'utf8');
  const block = printBlockOf(src);
  assert.ok(block.length > 0, 'booklet-page.js 的 BOOKLET_CSS 必须有 @media print 块');
  const decl = declarationsOf(block, '.p-page');
  assert.ok(decl, '打印块必须有 .p-page 规则');
  assert.match(decl, /width:\s*297mm/);
  assert.match(decl, /height:\s*210mm/);
  assert.match(decl, /break-inside:\s*avoid/);
  assert.match(decl, /page-break-inside:\s*avoid/);
});

// ════════════════════════════════════════════════════════════════════════
// ③ 浏览器实测：真印一份 PDF，页数/对齐/截断/纸面四件事一次断言
// ════════════════════════════════════════════════════════════════════════
const chrome = [process.env.CHROMIUM_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].filter(Boolean).find((f) => fs.existsSync(f));
const DIST = path.join(ROOT, 'dist/viewer.html');
const PDFJS = path.join(ROOT, 'node_modules/pdfjs-dist/legacy/build/pdf.mjs');
const ASTRA = path.join(ROOT, 'out/astra-ab/kit/model.brick.json');

/** 内置退化模型（没有 astra 产物时用）：参数化几何可用，4 步 → 封面 + 4 步 + 清单。 */
function fallbackModel() {
  return {
    format: 'brickbuild', version: '0.2',
    meta: { name: '图纸打印分页回归', front: '+z' },
    parts: [
      { id: 'p1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 1 },
      { id: 'p2', part: '3001', color: 4, at: [0, 3, 0], rot: 0, up: '+y', snot: 0, step: 2 },
      { id: 'p3', part: '3020', color: 15, at: [0, 6, 0], rot: 0, up: '+y', snot: 0, step: 3 },
      { id: 'p4', part: '3003', color: 15, at: [4, 0, 0], rot: 0, up: '+y', snot: 0, step: 4 },
    ],
    steps: [{ n: 1, title: '底板' }, { n: 2, title: '第二层' }, { n: 3, title: '顶层板' }, { n: 4, title: '侧面散件' }],
  };
}

/** 读出 PDF 每页的纸面尺寸与可提取文字（文字为空 = 空白页）。 */
async function readPdfPages(file) {
  const pdfjs = await import(pathToFileURL(PDFJS).href);
  const doc = await pdfjs.getDocument({ data: new Uint8Array(fs.readFileSync(file)), disableFontFace: true }).promise;
  const pages = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const p = await doc.getPage(i);
    const vp = p.getViewport({ scale: 1 });
    const tc = await p.getTextContent();
    pages.push({ w: vp.width, h: vp.height, text: tc.items.map((t) => t.str).join('').replace(/\s+/g, '') });
  }
  if (doc.destroy) await doc.destroy().catch(() => {});
  return pages;
}

test('浏览器：打印 PDF 的页数/对齐/截断与 A4 纸面全部达标（astra 复现件优先）', {
  skip: (!chrome && '缺少 Chrome/Edge') || (!fs.existsSync(DIST) && '缺少 dist/viewer.html：先运行 node build.mjs')
    || (!fs.existsSync(PDFJS) && '缺少 pdfjs-dist'),
}, async () => {
  const { chromium } = await import('playwright');
  // 优先用本缺陷的复现件；没有 out/ 产物时用内置模型（仍然走同一条 #view=book + page.pdf 路径）。
  const useAstra = fs.existsSync(ASTRA);
  const model = useAstra ? readJSON('out/astra-ab/kit/model.brick.json') : fallbackModel();
  // astra 用官方 LDraw 几何（与 CLI `booklet --geom ldraw` 同一条烘焙路径）；
  // 退化模型用参数化几何（booklet-camera 已验证 3001/3020/3003 有参数化网格）。
  let baked = null;
  if (useAstra) {
    const { bakeForBOM } = await import('../src/core/export/ldraw-bundle.js');
    baked = bakeForBOM(model, { parts: mergeCatalogParts(readJSON('catalog/parts-ldraw.json').parts, readJSON('catalog/parts.json').parts) });
  }
  const viewer = fs.readFileSync(DIST, 'utf8');
  const geomTag = baked
    ? `<script>window.__LDRAW_GEOM__=${JSON.stringify(baked).replace(/</g, '\\u003c')}</script><script>window.__GEOM_PARAM__=false</script>`
    : '<script>window.__GEOM_PARAM__=true</script>';
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-astra-print-'));
  const tmp = path.join(tmpDir, 'v.html');
  const pdfPath = path.join(tmpDir, 'booklet.pdf');
  fs.writeFileSync(tmp, viewer.replace('<!--MODEL-->', () => `<script>window.__BRICK_MODEL__=${JSON.stringify(model).replace(/</g, '\\u003c')}</script>${geomTag}`));
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors = []; page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(pathToFileURL(tmp).href + '#view=book');
    await page.waitForFunction(() => window.__bookReady === true, null, { timeout: 300000 });
    await page.waitForFunction(() => [...document.querySelectorAll('#pages img')].every((img) => img.complete && img.naturalWidth > 0), null, { timeout: 120000 });
    await page.evaluate(() => document.fonts.ready);
    const domPages = await page.locator('#pages .page').count();
    assert.ok(domPages >= 2, `DOM 至少应有封面 + 内容页，实际 ${domPages}`);

    // 打印媒体下逐页实测：top / 高 / 内部溢出（overflow:hidden 的裁切量）
    await page.emulateMedia({ media: 'print' });
    const geo = await page.evaluate(() => {
      const els = [...document.querySelectorAll('#pages .page')];
      return {
        pages: els.map((el) => {
          const b = el.getBoundingClientRect();
          return { topPx: b.top + window.scrollY, heightPx: b.height, overflowPx: el.scrollHeight - el.clientHeight };
        }),
      };
    });
    assert.ok(geo.pages.length === domPages, `实测页数 ${geo.pages.length} ≠ DOM .page 数 ${domPages}`);
    // 打印排版与视口高度无关：所有 .page 顶部必须是纸高的整数倍（不依赖 900px 视口）
    assert.equal(geo.pages[0].topPx, 0, '打印态第一个 .page 必须从文档顶部开始（任何前导空白都会变成空白页）');

    await page.pdf({ path: pdfPath, printBackground: true, preferCSSPageSize: true });
    const pdfPages = await readPdfPages(pdfPath);
    const blankPdfPages = pdfPages.map((p, i) => (!p.text ? i + 1 : 0)).filter(Boolean);

    const audit = auditPrintPagination({
      domPages,
      pdfPages: pdfPages.length,
      pages: geo.pages,
      pageHeightPx: geo.pages[0]?.heightPx ?? null,
      blankPdfPages,
    });
    assert.deepEqual(audit.problems, [], `分页对账未通过（${useAstra ? 'astra 复现件' : '内置模型'}）：\n${
      audit.problems.map((p) => `  · [${p.code}] ${p.detail}`).join('\n')}`);

    // 纸面 = A4 横版（PDF 单位 pt：1px = 0.75pt）
    const ptPerPx = 0.75;
    const wantW = pxPerMm(A4_LANDSCAPE_MM.w) * ptPerPx, wantH = pxPerMm(A4_LANDSCAPE_MM.h) * ptPerPx;
    for (const [i, p] of pdfPages.entries()) {
      assert.ok(Math.abs(p.w - wantW) < 2 && Math.abs(p.h - wantH) < 2,
        `第 ${i + 1} 页纸面 ${p.w.toFixed(1)}×${p.h.toFixed(1)}pt 不是 A4 横版（应 ${wantW.toFixed(1)}×${wantH.toFixed(1)}pt）`);
    }
    assert.deepEqual(errors, [], '图纸生成过程中不应有页面异常');
  } finally {
    await browser.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
