/**
 * 图纸（booklet）宿主：新标签页入口、内联图纸生成、弹窗拦截兜底浮层。
 *
 * 从 `src/viewer/main.js` 抽出的高内聚功能域（F22 行数预算收口）。行为与抽离前逐字一致：
 * 同一个 Booklet 生成器、同一份 DOM（#pages / #book-status / #book-progress / #btn-print）、
 * 同一个调试旗标 window.__bookReady。
 *
 * 依赖全部经显式 ctx 注入（仿 shadow.js / xray-ui.js / viewer-io.js 的工厂模式）；
 * 本模块不引用 main.js 的模块级单例，也不含任何套装名/套装号条件分支。
 */
import { stepPlan } from '../core/core.js';
import { Booklet } from './booklet.js';
import { buildBookletPageHtml, openBookletWindow } from './booklet-page.js';

export function createBookletHost(ctx) {
  const {
    $, display, documentStore, modelScene, notify, booting, syncGlobalModeSwitch, bookState,
  } = ctx;

  // 在途生成计数与延迟启动计时器由调用方持有（切换模式/返回搭建都会读写），
  // 这里只经 bookState 访问，避免同一份状态在两处各存一份。
  let bookletBusy = false;
  /** 生成中请求取消（由「取消生成」按钮置位；生成器下一页边界读到后停下）。 */
  let cancelBookletRequest = null;
  async function openBookletPage() {
    if (booting()) { notify('模型正在载入，完成后再操作', true); return { ok: false, reason: 'booting' }; }
    if (bookletBusy) { notify('图纸正在生成，请稍候'); return { ok: false, reason: 'busy' }; }
    const m = documentStore.modelSnapshot();
    if (!(m.parts || []).length) {
      notify('模型里还没有零件，先添加零件再打开图纸', true);
      return { ok: false, reason: 'empty' };
    }
    bookletBusy = true;
    const btn = $('#btn-open-book');
    const prev = btn?.textContent;
    if (btn) { btn.disabled = true; btn.textContent = '正在生成…'; }
    /**
     * 生成过程要逐页栅格化，实测本机 18 页需要 13~16 秒（SwiftShader）。
     * 旧实现只把按钮文字从「正在生成…」改成「正在生成 3/18…」，**没有任何取消入口**，
     * 用户在这十几秒里只能干等，也无法知道还能不能退出。补充规范 §五要求
     * 「图纸生成中可取消/返回」，所以这里给顶栏的同一个按钮挂上取消语义：
     * 生成期间再点一次即取消（`onProgress` 返回 false 会让生成器在下一页边界停下）。
     */
    if (btn) {
      btn.disabled = false;
      btn.textContent = '取消生成';
      btn.dataset.bookCancel = '1';
    }
    let cancelledByUser = false;
    cancelBookletRequest = () => { cancelledByUser = true; notify('正在取消…'); };
    notify('正在生成图纸…');
    try {
      const snap = JSON.parse(JSON.stringify(m));
      snap.meta = { ...(snap.meta || {}), name: documentStore.getSnapshot().name || snap.meta?.name };
      const rev = documentStore.getSnapshot().revision;
      const res = await buildBookletPageHtml({
        model: snap,
        revision: rev,
        workspaceUrl: location.href.split('#')[0],
        onProgress: (done, total) => {
          if (btn && !cancelledByUser) btn.textContent = `取消生成（${done}/${total}）`;
          return !cancelledByUser;
        },
      });
      if (res.cancelled) {
        if (cancelledByUser) notify('已取消生成图纸');
        return { ok: false, reason: 'cancelled' };
      }
      if (!res.pages) {
        notify('这份模型没有可生成图纸的步骤', true);
        return { ok: false, reason: 'no-steps' };
      }
      const safeName = (documentStore.getSnapshot().name || 'model').replace(/[\/:*?"<>|]/g, '_');
      const opened = openBookletWindow(res.html, { name: safeName });
      if (!opened.ok) {
        // 不吞操作：给出可点击链接 + 下载入口（浏览器拦截弹窗时用户仍有路可走）
        notify(opened.reason || '无法打开图纸页', true);
        showBookletFallback(opened);
        return opened;
      }
      notify(`图纸已在新标签页打开（${res.pages} 页，${revLabel(rev)}）`);
      return { ok: true, pages: res.pages, url: opened.url };
    } catch (err) {
      console.error(err);
      notify(`图纸生成失败：${err.message}`, true);
      return { ok: false, reason: 'error', error: err.message };
    } finally {
      bookletBusy = false;
      cancelBookletRequest = null;
      if (btn) {
        btn.disabled = false;
        btn.textContent = prev || '打开图纸';
        delete btn.dataset.bookCancel;
      }
    }
  }

  async function buildInlineBooklet() {
    const S = modelScene.S;
    const pages = $('#pages');
    const status = $('#book-status');
    const bar = $('#book-progress');
    const printBtn = $('#btn-print');
    const fadeEl = $('#book-fade');
    if (!pages) { window.__bookReady = true; return; }
    const job = ++bookState.job;
    S.bookDirty = false;
    window.__bookReady = false;
    pages.innerHTML = '';
    pages.setAttribute('aria-busy', 'true');
    if (printBtn) printBtn.disabled = true;
    if (bar) { bar.hidden = false; bar.value = 0; }
    if (status) status.textContent = '正在生成图纸…';
    try {
      const m = documentStore.modelSnapshot();
      const plan = S.plan || stepPlan(m);
      const report = S.report || modelScene.validateModel(m);
      if (!S.book) {
        S.book = new Booklet();
        S.book.init();
        await new Promise((r) => requestAnimationFrame(r));
        if (job !== bookState.job) return;
      }
      const bookStat = { ldraw: 0, fallback: 0, fallbackKeys: new Set(), via: { embedded: 0, displayReal: 0, displayParam: 0, directParam: 0 } };
      // 姿态能力探测（tools/60239-single-pass-evaluate.mjs:probeBookletPoseSupport）会按
      // /geometryFor\s*:\s*\(([^)]*)\)/ 读**本模块**源码并检查参数含 pose；
      // 本模块即该回调的实现处，三参签名（part, color, pose）不得改动。
      S.book.load(m, plan, {
        report,
        geometryFor: (part, color, pose) => modelScene.geomFor({ part, color, pose }, bookStat),
      });
      let count = 0;
      await S.book.build({ fade: Boolean(fadeEl?.checked) }, (html, i, total) => {
        if (job !== bookState.job) return false;
        pages.insertAdjacentHTML('beforeend', html);
        count = i + 1;
        if (status) status.textContent = `正在生成图纸 ${count} / ${total}`;
        if (bar) { bar.max = total; bar.value = count; }
      });
      if (job !== bookState.job) return;
      if (status) status.textContent = `共 ${count} 页 · A4 横版`;
      if (printBtn) printBtn.disabled = false;
      window.__bookReady = true;
    } catch (err) {
      console.error(err);
      if (status) status.textContent = `生成失败：${err.message}`;
      window.__bookReady = true;
    } finally {
      if (job === bookState.job) {
        pages.removeAttribute('aria-busy');
        if (bar) bar.hidden = true;
      }
    }
  }

  /**
   * CLI 直连与测试用内联图纸（`brickkit viewer --view book` / `#view=book`）。
   * 使用与 `[data-mode="book"]` 完全一致的 `Booklet` 渲染到 `<section id="book"><div id="pages">`，
   * 确保 `#pages .page` / `S.book` / `window.__bookReady` 口径统一。
   */
  async function renderDirectBookletInPage() {
    if ($('#view3d')) $('#view3d').hidden = true;
    if ($('#book')) $('#book').hidden = false;
    document.body.dataset.mode = 'book';
    display.mode = 'book';
    syncGlobalModeSwitch('book', { animate: false });
    const m = documentStore.modelSnapshot();
    if (!(m.parts || []).length) { window.__bookReady = true; return; }
    await buildInlineBooklet();
  }

  const revLabel = (r) => (Number.isFinite(Number(r)) ? `v${r}` : 'v—');

  /** 弹窗被拦截时的兜底入口：一个真链接 + 一个下载按钮，不用 toast 冒充成功。 */
  /**
   * 图纸弹窗被拦截时的兜底浮层。
   *
   * 旧实现把 `.wb-book-fallback`（一个**静态流式 div**）append 进 `#mount-inplace`。
   * `#mount-inplace` 是 `.wb-asm-mount`，它的子元素靠各自样式定位，而 fallback 自己没有
   * 任何 `position` / `z-index`——它落在 `#viewport`（`#stage` 内的绝对定位层，滚动过渡时
   * 更会变成 `z-index:15` 的 fixed 层）**下面**。实测鼠标点在「在新标签页打开图纸」上，
   * `document.elementFromPoint()` 100% 命中 `HTMLCanvasElement`，两个链接一个都点不到，
   * 弹窗拦截这条兜底路径等于不存在。
   *
   * 现在三件事一起做，缺一条用户仍然点不到：
   *   1. 定位：`position:fixed` 钉在视口右上（顶栏下方），不依赖父容器的流式布局；
   *   2. 层叠：`z-index` 高于 `#viewport.is-fixed`(15)、`#display-bar`(45) 与 `#topbar`(40)；
   *   3. 可聚焦：两个链接是真实 `<a>`，`Tab` 能到、`Enter` 能开；出现时把焦点移到
   *      「在新标签页打开图纸」，并支持 `Esc` 关闭（把焦点还给触发按钮）。
   * 另外 `window.open` 被拦时浏览器通常也吞掉了用户手势，所以这里**不**自动重试打开，
   * 只保证「点得到、键盘到得了」。
   */
  let fallbackReturnFocus = null;
  function showBookletFallback(info) {
    document.querySelector('.wb-book-fallback')?.remove();
    const box = document.createElement('div');
    box.className = 'wb-book-fallback';
    box.setAttribute('role', 'alertdialog');
    box.setAttribute('aria-label', '图纸无法自动打开');
    const title = document.createElement('p');
    title.className = 'wb-book-fallback-title';
    title.textContent = '浏览器拦截了新标签页。请用下面的入口打开图纸：';
    const a = document.createElement('a');
    a.className = 'wb-book-fallback-btn is-primary';
    a.href = info.url || '#';
    a.target = '_blank';
    a.rel = 'noopener';
    a.textContent = '在新标签页打开图纸';
    const dl = document.createElement('a');
    dl.className = 'wb-book-fallback-btn';
    dl.href = info.url || '#';
    dl.download = info.download || 'booklet.html';
    dl.textContent = '下载图纸 HTML';
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'wb-book-fallback-close';
    close.textContent = '关闭';
    const dismiss = () => {
      box.remove();
      document.removeEventListener('keydown', onKey, true);
      if (fallbackReturnFocus?.isConnected) fallbackReturnFocus.focus();
      fallbackReturnFocus = null;
    };
    const onKey = (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); dismiss(); }
    };
    close.addEventListener('click', dismiss);
    document.addEventListener('keydown', onKey, true);
    box.append(title, a, dl, close);
    document.body.append(box);
    fallbackReturnFocus = document.activeElement;
    a.focus();
  }


  return {
    openBookletPage,
    buildInlineBooklet,
    renderDirectBookletInPage,
    showBookletFallback,
    revLabel,
    /** 是否有图纸任务在跑（按钮据此决定「生成中」还是「打开图纸」）。 */
    isBusy: () => bookletBusy,
    /** 生成中再次点击入口 = 取消；无在途任务时返回 false，让调用方继续走打开流程。 */
    tryCancel: () => {
      if (!bookletBusy || !cancelBookletRequest) return false;
      cancelBookletRequest();
      return true;
    },
  };
}
