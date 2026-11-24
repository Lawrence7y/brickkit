/**
 * 生成包含 4 种 UI 风格实时切换器的「黄灰小飞船」交互展厅页面：
 *   1. Apple 极简毛玻璃胶囊风
 *   2. 暗黑摄影棚展厅风
 *   3. 乐高实体说明书画册风（左上角当步零件清单盒 + 右下角大号页码）
 *   4. 纯净展厅 ↔ 专业工作台双态模式（支持亮/暗切换 + 一键展开完整工作台）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const inArg = process.argv.indexOf('--in');
const outArg = process.argv.indexOf('--out');
const inFile = inArg >= 0 && process.argv[inArg + 1]
  ? path.resolve(inArg >= 0 ? process.argv[inArg + 1] : '')
  : path.join(ROOT, 'out', 'yellow-gray-spaceship', 'yellow-gray-spaceship.viewer.html');
const outFile = outArg >= 0 && process.argv[outArg + 1]
  ? path.resolve(process.argv[outArg + 1])
  : path.join(ROOT, 'out', 'yellow-gray-spaceship', 'style-showcase.html');

if (!fs.existsSync(inFile)) {
  throw new Error(`找不到源查看器 HTML：${inFile}（请先运行 brickkit viewer 生成）`);
}

const curatedParts = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog', 'parts.json'), 'utf8')).parts;
const ldrawPath = path.join(ROOT, 'catalog', 'parts-ldraw.json');
const ldrawParts = fs.existsSync(ldrawPath) ? JSON.parse(fs.readFileSync(ldrawPath, 'utf8')).parts : {};
const colorsJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog', 'colors.json'), 'utf8')).colors;

const html = fs.readFileSync(inFile, 'utf8');
const modelMatch = html.match(/window\.(?:__BRICK_MODEL__|__MODEL__)\s*=\s*(\{[\s\S]*?\})\s*(?:;|<\/script>)/);
let usedPartMeta = {};
let usedColorMeta = {};
if (modelMatch) {
  try {
    const model = JSON.parse(modelMatch[1]);
    for (const p of model.parts || []) {
      const def = curatedParts[p.part] || ldrawParts[p.part];
      if (def) {
        usedPartMeta[p.part] = { zh: def.zh || def.name || p.part, name: def.name || p.part };
      }
      const c = colorsJson[String(p.color)];
      if (c) {
        usedColorMeta[String(p.color)] = { hex: c.hex, zh: c.zh || c.name || String(p.color) };
      }
    }
  } catch { /* fallback empty */ }
}

const css = `
/* ═══════════ BrickKit 4-Style Live Showcase Overlay ═══════════ */
html, body {
  transition: background 0.35s ease, color 0.3s ease;
}
body[data-ui=v3][data-showcase-theme="apple"],
body[data-showcase-theme="apple"],
body[data-ui=v3][data-showcase-theme="apple"] #stage {
  background: radial-gradient(circle at 50% 42%, #ffffff 0%, #edf2f8 56%, #d5ddeb 100%) !important;
}
body[data-ui=v3][data-showcase-theme="dark"],
body[data-showcase-theme="dark"],
body[data-ui=v3][data-showcase-theme="dark"] #stage {
  background: radial-gradient(circle at 50% 42%, #283042 0%, #141925 58%, #080a0f 100%) !important;
}
body[data-ui=v3][data-showcase-theme="booklet"],
body[data-showcase-theme="booklet"],
body[data-ui=v3][data-showcase-theme="booklet"] #stage {
  background: radial-gradient(circle at 50% 45%, #fefcf7 0%, #f1ebdc 62%, #dfd6c1 100%) !important;
}
body[data-showcase-theme] #viewport {
  background: transparent !important;
}
body[data-showcase-clean="true"] #chrome-top,
body[data-showcase-clean="true"] #stage-meta-row,
body[data-showcase-clean="true"] #mount-toolbar,
body[data-showcase-clean="true"] #mount-hud,
body[data-showcase-clean="true"] #mount-inplace,
body[data-showcase-clean="true"] #mount-paint,
body[data-showcase-clean="true"] #mount-joint,
body[data-showcase-clean="true"] #statusbar,
body[data-showcase-clean="true"] #scroll-grip,
body[data-showcase-clean="true"] #btn-scroll-down,
body[data-showcase-clean="true"] #axes-hint,
body[data-showcase-clean="true"] #stepbar,
body[data-showcase-clean="true"] #tree,
body[data-showcase-clean="true"] #props {
  opacity: 0 !important;
  pointer-events: none !important;
  visibility: hidden !important;
}

#style-showcase-root {
  position: fixed;
  inset: 0;
  z-index: 420;
  pointer-events: none;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
}
#style-showcase-root * { box-sizing: border-box; }
.ss-pill, .ss-card { pointer-events: auto; }

/* 顶部风格切换胶囊（始终保留，方便一键体验 4 种风格） */
.ss-top-bar {
  position: fixed;
  top: 14px;
  left: 50%;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 6px;
  border-radius: 999px;
  backdrop-filter: blur(20px) saturate(160%);
  -webkit-backdrop-filter: blur(20px) saturate(160%);
  box-shadow: 0 10px 30px rgba(15, 23, 42, 0.14), inset 0 1px 0 rgba(255, 255, 255, 0.55);
  transition: all 0.25s ease;
  max-width: calc(100vw - 24px);
  overflow-x: auto;
}
.ss-top-bar.is-light {
  background: rgba(255, 255, 255, 0.72);
  border: 1px solid rgba(15, 23, 42, 0.08);
  color: #1e293b;
}
.ss-top-bar.is-dark {
  background: rgba(18, 22, 32, 0.78);
  border: 1px solid rgba(255, 255, 255, 0.12);
  color: #f1f5f9;
  box-shadow: 0 12px 34px rgba(0, 0, 0, 0.45), inset 0 1px 0 rgba(255, 255, 255, 0.08);
}
.ss-style-btn {
  border: 0;
  background: transparent;
  color: inherit;
  padding: 7px 14px;
  border-radius: 999px;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  opacity: 0.75;
  transition: all 0.2s ease;
}
.ss-style-btn:hover { opacity: 1; background: rgba(148, 163, 184, 0.16); }
.ss-top-bar.is-light .ss-style-btn.active {
  background: #0f172a;
  color: #ffffff;
  opacity: 1;
  box-shadow: 0 3px 10px rgba(15, 23, 42, 0.22);
}
.ss-top-bar.is-dark .ss-style-btn.active {
  background: #f5cd2f;
  color: #111827;
  opacity: 1;
  box-shadow: 0 3px 12px rgba(245, 205, 47, 0.35);
}

/* 右上角风格说明/双态操作栏 */
.ss-right-actions {
  position: fixed;
  top: 14px;
  right: 16px;
  display: flex;
  align-items: center;
  gap: 8px;
}
.ss-btn {
  border: 1px solid rgba(15, 23, 42, 0.1);
  background: rgba(255, 255, 255, 0.78);
  color: #0f172a;
  backdrop-filter: blur(18px);
  -webkit-backdrop-filter: blur(18px);
  border-radius: 999px;
  padding: 8px 14px;
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
  box-shadow: 0 6px 20px rgba(15, 23, 42, 0.1);
  transition: all 0.2s ease;
}
.ss-btn:hover { transform: translateY(-1px); }
.ss-btn.is-dark {
  background: rgba(18, 22, 32, 0.8);
  border-color: rgba(255, 255, 255, 0.14);
  color: #f8fafc;
}
.ss-btn.primary {
  background: #0f172a;
  color: #fff;
}
.ss-btn.is-dark.primary {
  background: #f5cd2f;
  color: #111827;
}

/* 左上角标题与风格徽章 / 画册零件盒 */
.ss-left-stack {
  position: fixed;
  top: 72px;
  left: 20px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  max-width: 268px;
}
.ss-hero-badge {
  padding: 12px 16px;
  border-radius: 16px;
  backdrop-filter: blur(20px);
  -webkit-backdrop-filter: blur(20px);
  transition: all 0.25s ease;
}
.ss-hero-badge.is-light {
  background: rgba(255, 255, 255, 0.68);
  border: 1px solid rgba(15, 23, 42, 0.08);
  color: #0f172a;
  box-shadow: 0 8px 24px rgba(15, 23, 42, 0.08);
}
.ss-hero-badge.is-dark {
  background: rgba(18, 22, 32, 0.72);
  border: 1px solid rgba(255, 255, 255, 0.12);
  color: #f8fafc;
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.4);
}
.ss-hero-title { font-size: 16px; font-weight: 700; letter-spacing: -0.01em; margin: 0; }
.ss-hero-sub { font-size: 12px; opacity: 0.72; margin: 3px 0 0; line-height: 1.45; }

/* 风格 3：说明书左上角零件盒 */
.ss-parts-box {
  border-radius: 16px;
  padding: 12px 14px;
  background: rgba(255, 253, 248, 0.92);
  border: 1.5px solid #d6cbb3;
  box-shadow: 0 12px 30px rgba(82, 68, 43, 0.12);
  color: #2c2519;
  max-height: 52vh;
  overflow-y: auto;
}
.ss-parts-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 12px;
  font-weight: 700;
  padding-bottom: 8px;
  margin-bottom: 8px;
  border-bottom: 1px solid #e5dcc8;
  color: #6b5d44;
}
.ss-parts-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}
.ss-part-chip {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 6px 8px;
  border-radius: 10px;
  background: #f5efe1;
  border: 1px solid #e4dac4;
}
.ss-swatch {
  width: 16px;
  height: 16px;
  border-radius: 5px;
  border: 1px solid rgba(0, 0, 0, 0.18);
  flex: none;
}
.ss-part-info { min-width: 0; flex: 1; }
.ss-part-qty { font-size: 12.5px; font-weight: 800; color: #1f1910; }
.ss-part-name { font-size: 10.5px; color: #6e6149; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

/* 底部悬浮控制舱（风格 1 / 2 / 4 展厅态） */
.ss-dock {
  position: fixed;
  bottom: 22px;
  left: 50%;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 10px 18px;
  border-radius: 999px;
  backdrop-filter: blur(22px) saturate(165%);
  -webkit-backdrop-filter: blur(22px) saturate(165%);
  transition: all 0.25s ease;
  max-width: calc(100vw - 32px);
}
.ss-dock.is-light {
  background: rgba(255, 255, 255, 0.76);
  border: 1px solid rgba(15, 23, 42, 0.08);
  color: #0f172a;
  box-shadow: 0 14px 36px rgba(15, 23, 42, 0.14), inset 0 1px 0 rgba(255, 255, 255, 0.75);
}
.ss-dock.is-dark {
  background: rgba(18, 22, 32, 0.8);
  border: 1px solid rgba(255, 255, 255, 0.14);
  color: #f8fafc;
  box-shadow: 0 16px 40px rgba(0, 0, 0, 0.5), inset 0 1px 0 rgba(255, 255, 255, 0.08);
}
.ss-dock-group { display: flex; align-items: center; gap: 6px; }
.ss-sep { width: 1px; height: 22px; background: currentColor; opacity: 0.15; }
.ss-ico-btn {
  width: 32px;
  height: 32px;
  border-radius: 999px;
  border: 0;
  background: rgba(148, 163, 184, 0.18);
  color: inherit;
  font-size: 13px;
  font-weight: 700;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.ss-ico-btn:hover { background: rgba(148, 163, 184, 0.3); }
.ss-ico-btn.play { background: #0f172a; color: #fff; }
.ss-dock.is-dark .ss-ico-btn.play { background: #f5cd2f; color: #111827; }
.ss-step-readout { font-size: 13px; font-weight: 700; min-width: 52px; text-align: center; font-variant-numeric: tabular-nums; }
.ss-range { width: 120px; accent-color: #0f172a; cursor: pointer; }
.ss-dock.is-dark .ss-range { accent-color: #f5cd2f; }
.ss-lbl { font-size: 12px; font-weight: 600; opacity: 0.78; white-space: nowrap; }

/* 风格 3：右下角杂志风大步骤码 + 翻页器 */
.ss-booklet-pager {
  position: fixed;
  right: 26px;
  bottom: 24px;
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 14px 20px;
  border-radius: 20px;
  background: rgba(255, 253, 248, 0.94);
  border: 1.5px solid #d6cbb3;
  box-shadow: 0 14px 34px rgba(82, 68, 43, 0.15);
  color: #2c2519;
}
.ss-booklet-num {
  font-size: 32px;
  font-weight: 800;
  line-height: 1;
  letter-spacing: -0.03em;
  font-variant-numeric: tabular-nums;
}
.ss-booklet-total { font-size: 14px; font-weight: 600; opacity: 0.5; margin-left: 2px; }
.ss-booklet-meta { font-size: 12px; color: #6e6149; margin-top: 2px; max-width: 150px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ss-page-btn {
  width: 38px;
  height: 38px;
  border-radius: 12px;
  border: 1px solid #d6cbb3;
  background: #f5efe1;
  color: #2c2519;
  font-size: 16px;
  font-weight: 700;
  cursor: pointer;
}
.ss-page-btn:hover { background: #e8dec8; }

.ss-hidden { display: none !important; }
`;

const js = `
(function initStyleShowcase() {
  const PART_META = ${JSON.stringify(usedPartMeta).replace(/</g, '\\u003c')};
  const COLOR_META = ${JSON.stringify(usedColorMeta).replace(/</g, '\\u003c')};

  const STYLE_INFO = {
    apple: {
      title: '风格 1 · 极简毛玻璃胶囊',
      sub: '95% 纯净画布 + 摄影棚径向柔光 + 默认隐去网格与坐标轴',
    },
    dark: {
      title: '风格 2 · 暗黑摄影棚展厅',
      sub: '深邃石墨渐变背景 + ABS 塑料高光与明黄细节瞬间跳出',
    },
    booklet: {
      title: '风格 3 · 乐高说明书画册',
      sub: '左上角当步零件清单盒 + 右下角大号步骤翻页器，零工程干扰',
    },
    dual: {
      title: '风格 4 · 纯净展厅 ↔ 专业工作台',
      sub: '默认纯净展示模型；需要微调时点击右上角「展开专业工作台」',
    },
  };

  let curStyle = 'apple';
  let dualTheme = 'dark';
  let dualWorkbenchOpen = false;

  const styleEl = document.createElement('style');
  styleEl.id = 'style-showcase-css';
  styleEl.textContent = ${JSON.stringify(css)};
  document.head.appendChild(styleEl);

  const root = document.createElement('div');
  root.id = 'style-showcase-root';
  root.innerHTML = [
    '<div class="ss-top-bar ss-pill is-light" id="ss-top-bar">',
    '  <button class="ss-style-btn active" data-ss="apple">1. 极简毛玻璃</button>',
    '  <button class="ss-style-btn" data-ss="dark">2. 暗黑摄影棚</button>',
    '  <button class="ss-style-btn" data-ss="booklet">3. 说明书画册</button>',
    '  <button class="ss-style-btn" data-ss="dual">4. 双态切换</button>',
    '</div>',
    '<div class="ss-right-actions" id="ss-right-actions">',
    '  <button class="ss-btn ss-pill ss-hidden" id="ss-theme-toggle">🌙 暗黑展厅</button>',
    '  <button class="ss-btn ss-pill primary ss-hidden" id="ss-wb-toggle">🛠️ 展开专业工作台</button>',
    '  <button class="ss-btn ss-pill" id="ss-reset-cam" title="重置相机视角">↺ 重置视角</button>',
    '</div>',
    '<div class="ss-left-stack">',
    '  <div class="ss-hero-badge ss-card is-light" id="ss-hero-badge">',
    '    <p class="ss-hero-title" id="ss-title">黄灰小飞船 · 风格 1</p>',
    '    <p class="ss-hero-sub" id="ss-sub"></p>',
    '  </div>',
    '  <div class="ss-parts-box ss-card ss-hidden" id="ss-parts-box">',
    '    <div class="ss-parts-head"><span id="ss-parts-step">第 13 步零件</span><span id="ss-parts-qty"></span></div>',
    '    <div class="ss-parts-grid" id="ss-parts-grid"></div>',
    '  </div>',
    '</div>',
    '<div class="ss-dock ss-pill is-light" id="ss-dock">',
    '  <div class="ss-dock-group">',
    '    <button class="ss-ico-btn" id="ss-prev" title="上一步">◀</button>',
    '    <button class="ss-ico-btn play" id="ss-play" title="自动播放/暂停">▶</button>',
    '    <button class="ss-ico-btn" id="ss-next" title="下一步">▶|</button>',
    '    <span class="ss-step-readout" id="ss-step-readout">13/13</span>',
    '    <input class="ss-range" id="ss-step-range" type="range" min="0" max="12" value="12">',
    '  </div>',
    '  <div class="ss-sep"></div>',
    '  <div class="ss-dock-group">',
    '    <span class="ss-lbl">爆炸拆解</span>',
    '    <input class="ss-range" id="ss-explode-range" type="range" min="0" max="100" value="0" style="width:92px">',
    '    <span class="ss-lbl" id="ss-explode-val">0%</span>',
    '  </div>',
    '</div>',
    '<div class="ss-booklet-pager ss-card ss-hidden" id="ss-booklet-pager">',
    '  <button class="ss-page-btn" id="ss-b-prev">‹</button>',
    '  <div>',
    '    <div><span class="ss-booklet-num" id="ss-b-cur">13</span><span class="ss-booklet-total" id="ss-b-tot">/ 13</span></div>',
    '    <div class="ss-booklet-meta" id="ss-b-title">尾翼与后喷口</div>',
    '  </div>',
    '  <button class="ss-page-btn" id="ss-b-next">›</button>',
    '</div>',
  ].join('');
  document.body.appendChild(root);

  const $id = (id) => document.getElementById(id);

  function setGridVisible(visible) {
    const boxes = [
      ['#grid-xz', visible],
      ['#grid-xy', false],
      ['#grid-yz', false],
    ];
    for (const [sel, want] of boxes) {
      const el = document.querySelector(sel);
      if (el && el.checked !== want) {
        el.checked = want;
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }
  }

  function getModelObj() {
    return window.__BRICK_MODEL__ || window.__MODEL__ || {};
  }

  function sortedSteps() {
    const parts = getModelObj().parts || [];
    const set = new Set(parts.map((p) => p.step || 1));
    return Array.from(set).sort((a, b) => a - b);
  }

  function renderPartsBox() {
    const srcRange = document.getElementById('step-range');
    const idx = srcRange ? Number(srcRange.value) : 0;
    const steps = sortedSteps();
    const curStepNum = steps[idx] ?? (idx + 1);
    const total = Math.max(1, steps.length);

    $id('ss-step-readout').textContent = (idx + 1) + '/' + total;
    $id('ss-b-cur').textContent = String(idx + 1).padStart(2, '0');
    $id('ss-b-tot').textContent = '/ ' + String(total).padStart(2, '0');
    const titleEl = document.getElementById('step-title');
    $id('ss-b-title').textContent = (titleEl && titleEl.textContent) || ('第 ' + curStepNum + ' 步');

    if (srcRange) {
      const ssStep = $id('ss-step-range');
      ssStep.min = srcRange.min || '0';
      ssStep.max = srcRange.max || String(total - 1);
      ssStep.value = srcRange.value;
    }

    const parts = (getModelObj().parts || []).filter((p) => (p.step || 1) === curStepNum);
    const groups = new Map();
    for (const p of parts) {
      const k = p.part + '|' + p.color;
      if (!groups.has(k)) groups.set(k, { part: p.part, color: p.color, qty: 0 });
      groups.get(k).qty += 1;
    }
    const items = Array.from(groups.values());
    $id('ss-parts-step').textContent = '第 ' + (idx + 1) + ' 步用料';
    $id('ss-parts-qty').textContent = '共 ' + parts.length + ' 件';
    const grid = $id('ss-parts-grid');
    grid.innerHTML = items.map((it) => {
      const col = COLOR_META[String(it.color)] || { hex: '#cbd5e1', zh: String(it.color) };
      const pm = PART_META[it.part] || { zh: it.part };
      return '<div class="ss-part-chip">'
        + '<span class="ss-swatch" style="background:' + col.hex + '"></span>'
        + '<div class="ss-part-info">'
        + '<div class="ss-part-qty">×' + it.qty + '</div>'
        + '<div class="ss-part-name" title="' + pm.zh + ' (' + it.part + ')">' + pm.zh + '</div>'
        + '</div></div>';
    }).join('');
  }

  function applyStyle(style) {
    curStyle = style;
    const isDark = style === 'dark' || (style === 'dual' && dualTheme === 'dark' && !dualWorkbenchOpen);
    const isBooklet = style === 'booklet';
    const isClean = style !== 'dual' || !dualWorkbenchOpen;

    document.body.dataset.showcaseClean = isClean ? 'true' : 'false';
    if (!isClean) {
      delete document.body.dataset.showcaseTheme;
    } else {
      document.body.dataset.showcaseTheme = isDark ? 'dark' : (isBooklet ? 'booklet' : 'apple');
    }

    setGridVisible(!isClean);

    document.querySelectorAll('.ss-style-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.ss === style);
    });

    const topBar = $id('ss-top-bar');
    const hero = $id('ss-hero-badge');
    const dock = $id('ss-dock');
    const themeBtn = $id('ss-theme-toggle');
    const wbBtn = $id('ss-wb-toggle');
    const resetBtn = $id('ss-reset-cam');
    const partsBox = $id('ss-parts-box');
    const pager = $id('ss-booklet-pager');

    topBar.classList.toggle('is-dark', isDark);
    topBar.classList.toggle('is-light', !isDark);
    hero.classList.toggle('is-dark', isDark);
    hero.classList.toggle('is-light', !isDark);
    dock.classList.toggle('is-dark', isDark);
    dock.classList.toggle('is-light', !isDark);
    resetBtn.classList.toggle('is-dark', isDark);
    themeBtn.classList.toggle('is-dark', isDark);
    wbBtn.classList.toggle('is-dark', isDark);

    const info = STYLE_INFO[style];
    const mObj = getModelObj();
    const modelName = (mObj.meta && mObj.meta.name) || 'BrickKit';
    $id('ss-title').textContent = modelName + ' · ' + info.title;
    $id('ss-sub').textContent = info.sub;

    hero.classList.toggle('ss-hidden', !isClean);
    dock.classList.toggle('ss-hidden', !isClean || isBooklet);
    partsBox.classList.toggle('ss-hidden', !isBooklet);
    pager.classList.toggle('ss-hidden', !isBooklet);
    resetBtn.classList.toggle('ss-hidden', !isClean);

    const isDual = style === 'dual';
    themeBtn.classList.toggle('ss-hidden', !isDual || dualWorkbenchOpen);
    wbBtn.classList.toggle('ss-hidden', !isDual);
    themeBtn.textContent = dualTheme === 'dark' ? '☀️ 切到亮色' : '🌙 切到暗黑';
    wbBtn.textContent = dualWorkbenchOpen ? '✨ 收起为纯净展厅' : '🛠️ 展开专业工作台';

    const rightActions = $id('ss-right-actions');
    if (isDual && dualWorkbenchOpen) {
      topBar.style.top = 'auto';
      topBar.style.bottom = '46px';
      rightActions.style.top = 'auto';
      rightActions.style.bottom = '46px';
    } else {
      topBar.style.top = '14px';
      topBar.style.bottom = 'auto';
      rightActions.style.top = '14px';
      rightActions.style.bottom = 'auto';
    }

    renderPartsBox();
  }

  document.querySelectorAll('.ss-style-btn').forEach((b) => {
    b.addEventListener('click', () => applyStyle(b.dataset.ss));
  });
  $id('ss-theme-toggle').addEventListener('click', () => {
    dualTheme = dualTheme === 'dark' ? 'light' : 'dark';
    applyStyle('dual');
  });
  $id('ss-wb-toggle').addEventListener('click', () => {
    dualWorkbenchOpen = !dualWorkbenchOpen;
    applyStyle('dual');
  });
  $id('ss-reset-cam').addEventListener('click', () => document.getElementById('btn-reset')?.click());
  $id('ss-prev').addEventListener('click', () => document.getElementById('prev')?.click());
  $id('ss-next').addEventListener('click', () => document.getElementById('next')?.click());
  $id('ss-play').addEventListener('click', () => document.getElementById('play')?.click());
  $id('ss-b-prev').addEventListener('click', () => document.getElementById('prev')?.click());
  $id('ss-b-next').addEventListener('click', () => document.getElementById('next')?.click());

  $id('ss-step-range').addEventListener('input', (e) => {
    const src = document.getElementById('step-range');
    if (src) {
      src.value = e.target.value;
      src.dispatchEvent(new Event('input', { bubbles: true }));
    }
  });
  $id('ss-explode-range').addEventListener('input', (e) => {
    const src = document.getElementById('explode');
    $id('ss-explode-val').textContent = e.target.value + '%';
    if (src) {
      src.value = e.target.value;
      src.dispatchEvent(new Event('input', { bubbles: true }));
    }
  });

  window.addEventListener('keydown', (e) => {
    if (e.target && /INPUT|TEXTAREA|SELECT/.test(e.target.tagName)) return;
    if (e.key === '1') applyStyle('apple');
    if (e.key === '2') applyStyle('dark');
    if (e.key === '3') applyStyle('booklet');
    if (e.key === '4') applyStyle('dual');
  });

  // 监听原生步骤变化，实时刷新零件盒和步骤读数
  const stepObserver = new MutationObserver(renderPartsBox);
  const stepNumEl = document.getElementById('step-num');
  if (stepNumEl) stepObserver.observe(stepNumEl, { childList: true, subtree: true, characterData: true });
  document.getElementById('step-range')?.addEventListener('input', renderPartsBox);

  // 等工作台启动就绪后再隐藏网格与坐标轴
  const bootTimer = setInterval(() => {
    if (document.body.dataset.boot !== 'booting') {
      clearInterval(bootTimer);
      applyStyle(curStyle);
    }
  }, 120);
  applyStyle('apple');
})();
`;

const closeIdx = html.lastIndexOf('</body>');
if (closeIdx < 0) {
  throw new Error(`找不到闭合的 </body> 标签：${inFile}`);
}
const injected = html.slice(0, closeIdx)
  + `<script id="style-showcase-js">${js}<` + `/script>\n`
  + html.slice(closeIdx);
fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, injected, 'utf8');
console.log(JSON.stringify({ ok: true, file: outFile, bytes: injected.length, partMetaCount: Object.keys(usedPartMeta).length }));
