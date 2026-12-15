// 独立拼装图纸页（补充规范 §五）。
//
// 为什么要拆出来：旧实现把长图纸塞进工作台文档流，于是：
//   · 图纸高度直接改变 #scroll-track 的进度基准，进入图纸后滚动进度失真；
//   · 返回搭建要先退出 book 模式、再复位主渲染，二者耦合，导致返回后画布空白
//     （实测 out/r2-baseline/report.json findings.bookReturn：canvas 非背景像素 0）；
//   · 打印时只能靠 @media print 把工作台整页藏起来，长图纸还会卡住主循环。
//
// 现在：工作台**保持不动**（滚位、待选区、选择、颜色、关节姿态、撤销历史、未保存状态全在），
// 图纸在新标签页里以**自包含 HTML**（Blob URL）打开——离线可用、不依赖服务器、
// 不读原页面的 DOM 或全局变量，数据来自点击那一刻的模型快照。
//
// 版本标识：快照里带 `modelRevision` + `modelName` + 生成时间；页面上明确显示，
// 让用户知道「这份图纸对应哪一版模型」，改完模型再开新页会得到新快照，
// 旧页面**不会**被悄悄更新（它就是一份静态 HTML）。

import { Booklet } from './booklet.js';
import { stepPlan } from '../core/core.js';

const BOOKLET_CSS = `
:root{--ink:#20242B;--text2:#687180;--border:#E0E4EA;--accent:#3769E8;--bg:#EFF1F4;color-scheme:light}
*{box-sizing:border-box}
html,body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;-webkit-font-smoothing:antialiased}
header{position:sticky;top:0;z-index:5;display:flex;align-items:center;gap:16px;flex-wrap:wrap;padding:10px 20px;background:rgba(255,255,255,.94);backdrop-filter:saturate(1.6) blur(14px);border-bottom:1px solid var(--border)}
header h1{margin:0;font-size:15px;font-weight:700;white-space:nowrap}
header .meta{font-size:12px;color:var(--text2);font-variant-numeric:tabular-nums}
header .spacer{flex:1}
.btn{min-height:34px;padding:0 12px;border:1px solid var(--border);border-radius:9px;background:#fff;cursor:pointer;font:inherit;font-size:13px}
.btn:hover{background:#F5F6F8}
.btn.primary{background:var(--ink);border-color:var(--ink);color:#fff}
.btn.primary:hover{background:#3A4048}
.btn[disabled]{opacity:.45;cursor:not-allowed}
label.opt{display:flex;align-items:center;gap:8px;font-size:13px;cursor:pointer}
#status{padding:8px 20px;font-size:12px;color:var(--text2)}
#status progress{width:140px;height:4px}
#pages{display:flex;flex-direction:column;align-items:center;gap:24px;padding:24px 20px 56px;max-width:1160px;margin:0 auto}
.p-page{--stud:1.5cqw;position:relative;width:100%;aspect-ratio:297/210;background:#fff;border-radius:4px;box-shadow:0 0 0 1px rgba(0,0,0,.04),0 2px 6px rgba(0,0,0,.04),0 12px 32px rgba(0,0,0,.06);container-type:inline-size;overflow:hidden;display:flex;flex-direction:column;padding:3.4cqw 3.8cqw 2.2cqw}
footer{display:flex;justify-content:center;gap:12px;padding:0 20px 48px}
.empty{padding:40px 20px;text-align:center;color:var(--text2)}
@page{size:A4 landscape;margin:0}
@media print{
  html,body{height:auto;background:#fff}
  header,#status,footer{display:none!important}
  #pages{display:block;padding:0;max-width:none}
  .p-page{width:297mm;height:210mm;aspect-ratio:auto;border-radius:0;box-shadow:none;break-after:page;page-break-after:always;break-inside:avoid;page-break-inside:avoid;-webkit-print-color-adjust:exact;print-color-adjust:exact}
  .p-page:last-child{break-after:auto;page-break-after:auto}
}
`;

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/**
 * 从模型快照生成一份**自包含**图纸 HTML 字符串。
 *
 * @param {object} arg
 * @param {object} arg.model          模型快照（点击那一刻的，之后改动不影响本页）
 * @param {number} [arg.revision]     模型版本号（写进页面，便于对照）
 * @param {string} [arg.workspaceUrl] 原工作台的 URL（「返回搭建」用）
 * @param {(done:number,total:number)=>boolean} [arg.onProgress] 生成进度；返回 false 表示取消
 * @param {object} [arg.booklet]      可复用 Booklet 实例（省一次 WebGL 上下文）
 * @returns {Promise<{html:string, pages:number, cancelled:boolean}>}
 */
export async function buildBookletPageHtml({
  model, revision = null, workspaceUrl = '', onProgress = null, booklet = null, fade = false,
} = {}) {
  const plan = stepPlan(model);
  const bk = booklet || new Booklet();
  bk.load(model, plan);

  const parts = [];
  let cancelled = false;
  let count = 0;
  await bk.build({ fade }, (html, i, total) => {
    // 旧 book 的页面根类是 `.page`，这里换成 `.p-page` 避免与工作台历史样式混淆
    parts.push(html.replace(/class="page\b/g, 'class="p-page'));
    count = i + 1;
    if (onProgress && onProgress(count, total) === false) { cancelled = true; return false; }
    return true;
  });
  if (cancelled) return { html: '', pages: count, cancelled: true };

  const name = model?.meta?.name || '未命名搭建';
  const stamp = new Date().toLocaleString('zh-CN', { hour12: false });
  const rev = Number.isFinite(Number(revision)) ? `v${revision}` : 'v—';
  const partCount = (model?.parts || []).length;

  const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>拼装图纸 · ${esc(name)}</title>
<style>${BOOKLET_CSS}</style></head>
<body>
<header>
  <h1>拼装图纸 · ${esc(name)}</h1>
  <span class="meta">${esc(rev)} · ${partCount} 个零件 · ${count} 页 · 生成于 ${esc(stamp)}</span>
  <span class="spacer"></span>
  <button class="btn" id="btn-back">返回搭建</button>
  <button class="btn primary" id="btn-print">打印 / 保存 PDF</button>
</header>
<div id="status">共 ${count} 页 · A4 横版。这是一份独立快照，之后在工作台里的改动不会更新本页。</div>
<main id="pages">${parts.join('')}</main>
<footer>
  <button class="btn" id="btn-back2">返回搭建</button>
  <button class="btn" id="btn-print2">打印 / 保存 PDF</button>
</footer>
<script>
(function(){
  var WORKSPACE = ${JSON.stringify(workspaceUrl)};
  function back(){
    // 「返回搭建」的语义是回到**搭建视图**，不是回到"原标签页的当前滚位"。
    // 工作台的模型/待选区/选择/颜色/关节姿态/历史/未保存状态本来就都还在（本页从未替换它），
    // 这里只请求它退出展示态、回到首屏搭建。用 postMessage 而不是直接改 opener 的 location：
    // location 赋值会整页重载，等于把用户没保存的编辑状态丢掉。
    try {
      if (window.opener && !window.opener.closed) {
        window.opener.postMessage({ type: 'brickkit:back-to-build' }, '*');
        window.opener.focus();
        return;
      }
    } catch (e) { /* 跨源隔离：落到下面的导航 */ }
    if (WORKSPACE) { location.href = WORKSPACE; return; }
    document.getElementById('status').textContent = '无法自动返回：请切到原来的工作台标签页继续编辑（本页不会修改你的模型）。';
  }
  function print(){ window.print(); }
  ['btn-back','btn-back2'].forEach(function(id){ var b=document.getElementById(id); if(b) b.addEventListener('click', back); });
  ['btn-print','btn-print2'].forEach(function(id){ var b=document.getElementById(id); if(b) b.addEventListener('click', print); });
})();
</script>
</body></html>`;
  return { html, pages: count, cancelled: false };
}

const trackedUrls = new Map();
let lastBookletUrl = null;
let pagehideBound = false;

export function revokeBookletUrl(url) {
  if (!url) return false;
  trackedUrls.delete(url);
  if (lastBookletUrl === url) lastBookletUrl = null;
  try {
    URL.revokeObjectURL(url);
    return true;
  } catch {
    return false;
  }
}

export function disposeBookletUrls() {
  for (const url of Array.from(trackedUrls.keys())) revokeBookletUrl(url);
  if (lastBookletUrl) revokeBookletUrl(lastBookletUrl);
}

/**
 * 打开独立图纸页。Blob URL + noopener 之外的显式窗口引用（需要 opener 才能"返回搭建"）。
 *
 * 若浏览器拦截弹窗（返回 null），**不吞操作**：返回失败原因与一个可点击的 data URL 兜底，
 * 由调用方展示为链接/下载。
 */
export function openBookletWindow(html, { name = 'model' } = {}) {
  // 清理已关闭弹窗及上一轮遗留的 Blob URL，防止反复生成图纸导致内存泄漏
  for (const [oldUrl, oldWin] of Array.from(trackedUrls.entries())) {
    if (!oldWin || oldWin.closed) revokeBookletUrl(oldUrl);
  }
  if (lastBookletUrl) revokeBookletUrl(lastBookletUrl);

  let blobUrl = '';
  try {
    blobUrl = URL.createObjectURL(new Blob([html], { type: 'text/html' }));
  } catch (e) {
    return { ok: false, reason: `无法生成图纸文件：${e.message}` };
  }
  lastBookletUrl = blobUrl;

  if (!pagehideBound && typeof globalThis.addEventListener === 'function') {
    pagehideBound = true;
    globalThis.addEventListener('pagehide', disposeBookletUrls);
  }

  let win = null;
  try {
    win = window.open(blobUrl, '_blank');
  } catch {
    win = null;
  }
  if (!win) {
    trackedUrls.set(blobUrl, null);
    return {
      ok: false,
      reason: '浏览器拦截了新标签页。你可以用下面的链接直接打开，或先下载再打开',
      url: blobUrl,
      download: `${name}.booklet.html`,
    };
  }
  trackedUrls.set(blobUrl, win);
  try {
    win.addEventListener?.('pagehide', () => revokeBookletUrl(blobUrl), { once: true });
    win.addEventListener?.('unload', () => revokeBookletUrl(blobUrl), { once: true });
  } catch { /* ignore cross-origin or partial mocks */ }
  return { ok: true, url: blobUrl, window: win };
}
