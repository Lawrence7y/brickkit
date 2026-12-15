/**
 * BrickKit Beta 首页的渐进增强。
 *
 * 页面在没有 JS 时仍然可用：整模 / 爆炸图与初稿 / 精修切换都依赖原生单选按钮，
 * 所有入口都是普通链接。这里只补两件 CSS 做不到的事：
 *   1) 双图对比的分界滑块（无 JS 时停在 50% 的固定分界，仍可看两版结果）；
 *   2) 示例图片缺失时的文字占位，避免出现破图与空白框。
 */
(function () {
  'use strict';

  document.documentElement.classList.add('js');

  function setupCompareSplit() {
    var range = document.getElementById('cmp-range');
    var stage = document.getElementById('cmp-stage');
    if (!range || !stage) return;

    var output = document.getElementById('cmp-split-out');

    function apply() {
      var value = Number(range.value);
      if (!isFinite(value)) value = 50;
      value = Math.max(0, Math.min(100, Math.round(value)));
      stage.style.setProperty('--split', value + '%');
      if (output) output.textContent = value + '%';
    }

    range.addEventListener('input', apply);
    apply();
  }

  function markMissing(img) {
    if (img.getAttribute('data-missing') === '1') return;
    img.setAttribute('data-missing', '1');

    var frame = img.closest('[data-frame]') || img.parentNode;
    if (!frame || !frame.classList) return;
    frame.classList.add('is-missing');
    img.setAttribute('aria-hidden', 'true');

    var note = document.createElement('p');
    note.className = 'img-missing';
    note.textContent = '图片未就绪：' + (img.getAttribute('alt') || '示例渲染图');
    frame.appendChild(note);
  }

  function setupImageFallbacks() {
    var images = document.querySelectorAll('main img');
    Array.prototype.forEach.call(images, function (img) {
      img.addEventListener('error', function () { markMissing(img); });
      if (img.complete && img.naturalWidth === 0) markMissing(img);
    });
  }

  setupCompareSplit();
  setupImageFallbacks();
})();
