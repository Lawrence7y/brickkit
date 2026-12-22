// Phase25-D：Beta 离线发布包的独立契约验收（纯单测，无浏览器、无网络、无外部环境）。
//
// 被测对象：tools/check-beta.mjs（D 自己的黑盒验收器）。
// 全部夹具在 os.tmpdir() 下用纯 Node 合成：真实可解码的 PNG（zlib + CRC）、结构完整的
// JPEG、可被 pdfjs 真实打开的 A4 横版 PDF（xref 偏移按字节算），不读 any 仓库历史 out/ 产物，
// 也不依赖 B/A/C 是否已交付。
//
// 覆盖：有效包全绿 → 缺文件/坏链接/外部 CDN/根绝对路径/图像尺寸与透明底/初稿抄袭精修/
// 初稿带人工先验/坏 PDF/纵向 PDF/本地路径与个人数据泄露/首页入口与初稿标签/检查器只读/
// 缺浏览器不得算通过。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {parseArgs, resolveChromium, stripShaderPiConstants} from '../tools/check-beta.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHECKER = path.join(ROOT, 'tools/check-beta.mjs');
const A4 = {width: 841.89, height: 595.28};

// ───────────────────────── 合成素材（纯 Node） ─────────────────────────

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/** 真实可解码的 PNG：8bit RGBA，中心区域不透明、四周透明（或全不透明）。 */
function pngBytes(width, height, {opaqueAll = false} = {}) {
  const bpp = 4;
  const raw = Buffer.alloc(height * (1 + width * bpp));
  for (let y = 0; y < height; y++) {
    const off = y * (1 + width * bpp);
    raw[off] = 0; // filter: None
    for (let x = 0; x < width; x++) {
      const p = off + 1 + x * bpp;
      const inBox = x >= width / 4 && x < width * 3 / 4 && y >= height / 4 && y < height * 3 / 4;
      raw[p] = 219; raw[p + 1] = 72; raw[p + 2] = 36;
      raw[p + 3] = opaqueAll || inBox ? 255 : 0;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** 结构完整的 JPEG（SOI/APP0/DQT/SOF0/DHT/SOS/COM/EOI），文件体积 > 10KB。 */
function jpegBytes(width, height) {
  const seg = (marker, data) => {
    const len = Buffer.alloc(2);
    len.writeUInt16BE(data.length + 2);
    return Buffer.concat([Buffer.from([0xff, marker]), len, data]);
  };
  const dqt = Buffer.concat([Buffer.from([0]), Buffer.alloc(64, 16)]);
  const sof = Buffer.alloc(15); // 8bit / h / w / 3 分量
  sof[0] = 8;
  sof.writeUInt16BE(height, 1);
  sof.writeUInt16BE(width, 3);
  sof[5] = 3;
  for (let i = 0; i < 3; i++) {
    sof[6 + i * 3] = i + 1;
    sof[7 + i * 3] = 0x11;
    sof[8 + i * 3] = 0;
  }
  const dht = Buffer.concat([Buffer.from([0x00]), Buffer.from([0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0]), Buffer.alloc(12, 0)]);
  const sos = Buffer.from([3, 1, 0, 2, 0x11, 3, 0x11, 0, 0x3f, 0]);
  const comment = Buffer.alloc(12 * 1024, 0x20); // 体积补足，模拟真实照片
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    seg(0xe0, Buffer.from('JFIF\0\x01\x01\0\0\x01\0\0\x01\0\0', 'latin1')),
    seg(0xdb, dqt),
    seg(0xc0, sof),
    seg(0xc4, dht),
    seg(0xfe, comment),
    seg(0xda, sos),
    Buffer.from([0x11, 0x22, 0x33, 0x44]),
    Buffer.from([0xff, 0xd9]),
  ]);
}

/**
 * 可被 pdfjs 真实打开的最小 PDF：正确 xref 偏移、A4 横版/纵版、带文字内容。
 * 额外支持隐私语义的几种真实载体：文档信息（Info）、注释（/Contents）、XMP 元数据、
 * 以及「没有页面引用、只有原始字节」的游离流（用于复现压缩流伪字节误报）。
 */
function pdfBytes({
  pages = 1,
  landscape = true,
  text = 'BrickKit Beta manual',
  pageTexts = null,
  info = null,
  annotations = [],
  xmp = null,
  stray = [],
} = {}) {
  const esc = (s) => s.replace(/[()\\]/g, (m) => `\\${m}`);
  const box = landscape ? `[0 0 ${A4.width} ${A4.height}]` : `[0 0 ${A4.height} ${A4.width}]`;
  const objs = new Map();
  let next = 3 + pages * 2; // 页面与内容对象占 3..(3+2*pages-1)
  const fontId = next++;
  const pageIds = [];
  const contentIds = [];
  for (let i = 0; i < pages; i++) { pageIds.push(3 + i * 2); contentIds.push(4 + i * 2); }

  const annotIds = [];
  for (const ann of annotations) {
    const id = next++;
    annotIds.push(id);
    const uri = ann.url ? ` /A << /S /URI /URI (${esc(ann.url)}) >>` : '';
    objs.set(id, `<< /Type /Annot /Subtype /Text /Rect [40 38 62 60] /Contents (${esc(ann.contents || '')})${uri} >>`);
  }

  let infoId = null;
  if (info && Object.keys(info).length) {
    infoId = next++;
    const pairs = Object.entries(info).map(([k, v]) => `/${k} (${esc(v)})`).join(' ');
    objs.set(infoId, `<< ${pairs} >>`);
  }

  let xmpId = null;
  if (xmp) {
    xmpId = next++;
    objs.set(xmpId, `<< /Type /Metadata /Subtype /XML /Length ${Buffer.byteLength(xmp)} >>\nstream\n${xmp}\nendstream`);
  }

  objs.set(1, `<< /Type /Catalog /Pages 2 0 R${xmpId ? ` /Metadata ${xmpId} 0 R` : ''} >>`);
  objs.set(2, `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages} >>`);
  for (let i = 0; i < pages; i++) {
    const body = (pageTexts && pageTexts[i]) || text;
    const content = `BT /F1 16 Tf 40 60 Td (${esc(body)}) Tj ET`;
    const annots = annotIds.length ? ` /Annots [${annotIds.map((id) => `${id} 0 R`).join(' ')}]` : '';
    objs.set(pageIds[i], `<< /Type /Page /Parent 2 0 R /MediaBox ${box} /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentIds[i]} 0 R${annots} >>`);
    objs.set(contentIds[i], `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`);
  }
  objs.set(fontId, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');

  // 游离流：无人引用，pdfjs 不会把它当正文/注释/元数据，只在原始字节里出现。
  for (const [id, raw] of stray) {
    objs.set(id, `<< /Length ${Buffer.byteLength(raw)} >>\nstream\n${raw}\nendstream`);
  }

  let out = '%PDF-1.4\n';
  const offsets = new Map();
  for (const id of [...objs.keys()].sort((a, b) => a - b)) {
    offsets.set(id, Buffer.byteLength(out));
    out += `${id} 0 obj\n${objs.get(id)}\nendobj\n`;
  }
  const xrefStart = Buffer.byteLength(out);
  const maxId = Math.max(...objs.keys());
  out += `xref\n0 ${maxId + 1}\n0000000000 65535 f \n`;
  for (let id = 1; id <= maxId; id++) {
    const off = offsets.get(id);
    out += off === undefined ? '0000000000 65535 f \n' : `${String(off).padStart(10, '0')} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${maxId + 1} /Root 1 0 R${infoId ? ` /Info ${infoId} 0 R` : ''} >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

// ───────────────────────── 合成「有效发布包」 ─────────────────────────

const MODELS = [
  {id: 'cottage', name: '林间小屋', parts: 77, steps: 15},
  {id: 'lantern', name: '粉紫灯笼', parts: 88, steps: 16},
  {id: 'mecha', name: '四翼机甲', parts: 87, steps: 12},
];

function brickModel(partsCount, stepsCount, seed) {
  const parts = [];
  for (let i = 0; i < partsCount; i++) {
    parts.push({
      id: `p${String(i + 1).padStart(3, '0')}`,
      part: String(3001 + ((i + seed) % 40)),
      color: 1 + ((i + seed) % 12),
      at: [(i + seed) % 9, Math.floor(i / 9) % 7, (i * 2 + seed) % 11],
      snot: 0,
      step: (i % stepsCount) + 1,
      module: 'base',
      note: '',
    });
  }
  const steps = [];
  for (let s = 1; s <= stepsCount; s++) steps.push({index: s, title: `第 ${s} 步`, parts: parts.filter((p) => p.step === s).map((p) => p.id)});
  return {format: 'brickbuild', version: '0.2', meta: {name: `fixture-${seed}`, front: '+z'}, parts, steps};
}

function modelPage(id, name, partCount, stepsCount) {
  return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>${name} · 单文件工作台</title>
<style>:root{--paper:#f7f6f1;--ink:#142e2c}body{margin:0;background:var(--paper);color:var(--ink);font-family:system-ui,sans-serif}</style>
</head>
<body>
<div id="book" class="book-bar"><span class="book-status">书本视图</span></div>
<p>${name}：${partCount} 件 ${stepsCount} 步，可直接在工作台里改件、改色。</p>
<script>
(function(){
  var params = new URLSearchParams(location.hash.slice(1));
  var view = params.get('view');
  window.__bookReady = true;
  window.__fixtureView = view;
})();
</script>
</body>
</html>`;
}

const HOME_JS = `(function(){
  'use strict';
  var tabs = document.querySelectorAll('[data-model]');
  var gallery = document.getElementById('gallery');
  Array.prototype.forEach.call(tabs, function(btn){
    btn.addEventListener('click', function(){
      Array.prototype.forEach.call(tabs, function(b){ b.setAttribute('aria-selected', b === btn ? 'true' : 'false'); });
      if (gallery) gallery.setAttribute('data-current', btn.getAttribute('data-model'));
    });
  });
})();
`;

const PHOTOS_JS = `(function(){
  'use strict';
  var input = document.querySelector('input[type="file"]');
  var list = document.getElementById('faces');
  var out = document.getElementById('checklist');
  function render(){
    list.textContent = '';
    Array.prototype.forEach.call(input.files, function(f){
      var li = document.createElement('li');
      li.className = 'face-slot';
      var img = document.createElement('img');
      img.src = URL.createObjectURL(f);
      li.appendChild(img);
      li.appendChild(document.createTextNode(f.name + ' ' + Math.round(f.size / 1024) + 'KB'));
      list.appendChild(li);
    });
  }
  input.addEventListener('change', render);
  document.getElementById('make-list').addEventListener('click', function(){
    var items = Array.prototype.map.call(input.files, function(f){
      return {name: f.name, bytes: f.size, face: f.name.replace(/\\.[a-z]+$/, '')};
    });
    var blob = new Blob([JSON.stringify({items: items}, null, 2)], {type: 'application/json'});
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'capture-checklist.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    out.textContent = '已生成清单：' + items.length + ' 张';
  });
})();
`;

function indexHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>BrickKit Beta</title>
<link rel="stylesheet" href="./style.css">
</head>
<body>
<header>
  <span class="wordmark">BrickKit <small>Beta</small></span>
  <nav class="main-nav">
    <a href="./index.html">首页</a>
    <a href="#gallery" data-model="cottage" aria-selected="true">示例</a>
    <a href="#compare">图纸对比</a>
    <a href="./photos.html">拍摄引导</a>
  </nav>
</header>
<main>
  <section id="gallery">
    <h2>整理好的示例</h2>
    <button type="button" data-model="cottage">小屋</button>
    <button type="button" data-model="lantern">灯笼</button>
    <button type="button" data-model="mecha">机甲</button>
    <ul class="gallery-list">
      <li><a href="./models/cottage.html">林间小屋（整理示例 · 77 件 15 步）</a></li>
      <li><a href="./models/lantern.html">粉紫灯笼（整理示例 · 精修 88 件 16 步）</a></li>
      <li><a href="./models/mecha.html">四翼机甲（整理示例 · 87 件 12 步）</a></li>
      <li><a href="./models/lantern-draft.html">粉紫灯笼自动初稿（原始照片基线，未精修）</a></li>
    </ul>
  </section>
  <section id="compare">
    <h2>图纸与拍摄</h2>
    <ul>
      <li><a href="./manuals/cottage.pdf" download>小屋 PDF 图纸</a></li>
      <li><a href="./manuals/lantern.pdf" download>灯笼 PDF 图纸</a></li>
      <li><a href="./manuals/mecha.pdf" download>机甲 PDF 图纸</a></li>
      <li><a href="./photos.html">六面拍摄引导（本机处理，不上传）</a></li>
    </ul>
  </section>
  <p class="note">小屋门框的精细碰撞尚未完全验证，装配时请留意。</p>
</main>
<script src="./home.js"></script>
</body>
</html>`;
}

function photosHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>拍摄引导 · BrickKit Beta</title>
<link rel="stylesheet" href="./style.css">
<link rel="stylesheet" href="./photos.css">
</head>
<body>
<header><span class="wordmark">BrickKit <small>Beta</small></span><nav><a href="./index.html">返回首页</a></nav></header>
<main>
  <h1>六面拍摄引导</h1>
  <p>正面、背面、左侧、右侧、顶面、底面各一张，共六张。照片只在本机读取，不上传。</p>
  <input type="file" accept="image/*" multiple>
  <ul id="faces" class="face-grid"></ul>
  <button type="button" id="make-list">生成清单</button>
  <p id="checklist" class="checklist-note"></p>
</main>
<script src="./photos.js"></script>
</body>
</html>`;
}

function modelMarkdownHtml(id, name) {
  return modelPage(id, name, 1, 1);
}

/** 生成一个结构完整的有效发布包；返回目录。调用方负责删除。 */
function buildValidPackage() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-beta-pkg-'));
  const write = (rel, data) => {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), {recursive: true});
    fs.writeFileSync(abs, data);
  };
  write('index.html', indexHtml());
  write('style.css', `:root{--paper:#f7f6f1;--ink:#142e2c;--accent:#db4824}\nbody{margin:0;background:var(--paper);color:var(--ink);font-family:system-ui,-apple-system,"Noto Sans SC",sans-serif}\nh1{font-weight:500;letter-spacing:.02em}\n.card{border:1px solid rgba(20,46,44,.18);border-radius:12px}\n`);
  write('home.js', HOME_JS);
  write('photos.html', photosHtml());
  write('photos.js', PHOTOS_JS);
  write('photos.css', `.face-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;list-style:none;padding:0}\n.face-slot img{width:100%;border-radius:10px}\n`);
  for (const m of MODELS) {
    write(`models/${m.id}.html`, modelPage(m.id, m.name, m.parts, m.steps));
    write(`models/${m.id}.brick.json`, `${JSON.stringify(brickModel(m.parts, m.steps, m.id.length + m.parts), null, 1)}\n`);
    write(`manuals/${m.id}.pdf`, pdfBytes({pages: 2, landscape: true, text: `${m.name} 第 P 页`}));
  }
  // 初稿：灯笼原始照片基线（10×10×36、无人工先验），零件/步骤与精修不同
  const draft = brickModel(40, 9, 777);
  draft.meta = {name: '粉紫灯笼 自动初稿（原始照片基线）', footprint: '10x10x36', baseline: 'lantern_gt_side_flat_1.jpg'};
  write('models/lantern-draft.html', modelMarkdownHtml('lantern-draft', '灯笼自动初稿'));
  write('models/lantern-draft.brick.json', `${JSON.stringify(draft, null, 1)}\n`);
  for (const file of ['images/cottage.png', 'images/lantern.png', 'images/mecha.png', 'images/cottage-exploded.png', 'images/lantern-draft.png']) {
    write(file, pngBytes(1000, 800));
  }
  write('images/lantern-photo.jpg', jpegBytes(1200, 1600));
  return dir;
}

// ───────────────────────── 运行与断言辅助 ─────────────────────────

function runChecker(dir, args = [], env = {}) {
  const res = spawnSync(process.execPath, [CHECKER, '--dir', dir, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    windowsHide: true,
    env: {...process.env, ...env},
    timeout: 120000,
  });
  assert.equal(res.error, undefined, `检查器进程无法启动：${res.error && res.error.message}`);
  return res;
}

function reportOf(res) {
  let parsed;
  try {
    parsed = JSON.parse(res.stdout);
  } catch (e) {
    assert.fail(`--json 输出不是合法 JSON（stdout 前 400 字）：${String(res.stdout).slice(0, 400)}；stderr：${String(res.stderr).slice(0, 400)}`);
  }
  return parsed;
}

const check = (report, id) => {
  const hit = report.checks.find((c) => c.id === id);
  assert.ok(hit, `缺少检查项 ${id}；实有：${report.checks.map((c) => c.id).join(', ')}`);
  return hit;
};

const failureText = (report, id) => {
  const hit = check(report, id);
  assert.equal(hit.status, 'fail', `期望 ${id} 失败，实际 ${hit.status}：${hit.detail}`);
  return hit.detail;
};

function withPackage(t, mutate = () => {}) {
  const dir = buildValidPackage();
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  mutate(dir);
  return dir;
}

const pkgWrite = (dir, rel, data) => {
  const abs = path.join(dir, rel);
  fs.mkdirSync(path.dirname(abs), {recursive: true});
  fs.writeFileSync(abs, data);
};
const pkgEdit = (dir, rel, fn) => pkgWrite(dir, rel, fn(fs.readFileSync(path.join(dir, rel), 'utf8')));

function treeHash(dir) {
  const parts = [];
  const walk = (d) => {
    for (const entry of fs.readdirSync(d, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))) {
      const abs = path.join(d, entry.name);
      if (entry.isDirectory()) walk(abs);
      else parts.push(`${path.relative(dir, abs)}:${fs.statSync(abs).size}:${crc32(fs.readFileSync(abs))}`);
    }
  };
  walk(dir);
  return parts.join('|');
}

// ───────────────────────── 用例 ─────────────────────────

test('有效发布包：全部静态检查通过，CLI 退出码 0', (t) => {
  const dir = withPackage(t);
  const res = runChecker(dir, ['--json']);
  const report = reportOf(res);
  assert.equal(res.status, 0, `期望退出 0，实际 ${res.status}；失败项：${JSON.stringify(report.failures)}`);
  assert.equal(report.ok, true);
  assert.deepEqual(report.failures, []);
  assert.ok(report.checks.length >= 15, `检查项太少：${report.checks.length}`);
  for (const id of ['files/required', 'models/editable', 'models/draft', 'models/html', 'pages/root',
    'pages/links', 'pages/no-module-fetch', 'home/entries', 'home/labels', 'images/png', 'images/jpg',
    'pdf/readable', 'pdf/a4-landscape', 'offline/no-network', 'offline/no-absolute',
    'offline/no-heavy-initial', 'privacy/no-local-paths', 'privacy/no-personal-data']) {
    const hit = check(report, id);
    assert.equal(hit.status, 'pass', `${id} 应为 pass，实际 ${hit.status}：${hit.detail}`);
  }
  // 默认（无 --browser）不得假装浏览器检查通过：不应出现 browser/* 通过项
  assert.equal(report.checks.some((c) => c.id.startsWith('browser/') && c.status === 'pass'), false);
});

test('默认目录就是 out/beta，且目录不存在时如实失败而非崩溃', () => {
  assert.equal(parseArgs([]).dir, path.join(ROOT, 'out/beta'));
  const res = spawnSync(process.execPath, [CHECKER, '--json'], {cwd: os.tmpdir(), encoding: 'utf8', windowsHide: true, timeout: 120000});
  const report = reportOf(res);
  // P54-15C：dir 走安全展示口径（仓库内路径转相对名），不再暴露绝对路径。
  assert.equal(report.dir, 'out/beta');
  if (!fs.existsSync(path.join(ROOT, 'out/beta'))) {
    assert.equal(res.status, 1);
    assert.match(failureText(report, 'files/required'), /不存在/);
  }
  assert.equal(parseArgs(['--dir', 'x', '--browser']).browser, true);
  assert.throws(() => parseArgs(['--nope']), /未知参数/);
});

test('必需静态文件缺失：直接失败并点名文件', (t) => {
  const dir = withPackage(t, (d) => fs.rmSync(path.join(d, 'style.css')));
  const report = reportOf(runChecker(dir, ['--json']));
  assert.match(failureText(report, 'files/required'), /style\.css/);
  assert.match(failureText(report, 'pages/links'), /style\.css/);
});

test('内部链接指向不存在的模型页：失败并点名链接', (t) => {
  const dir = withPackage(t, (d) => pkgEdit(d, 'index.html', (h) => h.replace('<li><a href="./models/mecha.html">', '<li><a href="./models/ghost.html">')));
  const report = reportOf(runChecker(dir, ['--json']));
  const detail = failureText(report, 'pages/links');
  assert.match(detail, /ghost\.html/);
  assert.match(failureText(report, 'home/entries'), /机甲/);
});

test('外部 CDN 脚本（离线包不可接受）与根绝对路径都被拦下', (t) => {
  const dir = withPackage(t, (d) => {
    pkgEdit(d, 'index.html', (h) => h.replace('</main>', '<script src="https://cdn.example.net/viewer.js"></script></main>'));
    pkgEdit(d, 'photos.html', (h) => h.replace('<ul id="faces"', '<img src="/images/cottage.png" alt="x"><ul id="faces"'));
  });
  const report = reportOf(runChecker(dir, ['--json']));
  assert.match(failureText(report, 'offline/no-network'), /cdn\.example\.net/);
  assert.match(failureText(report, 'offline/no-absolute'), /images\/cottage\.png/);
});

test('PNG 尺寸不符 / 无透明像素 / 文件损坏：图像检查失败', (t) => {
  const dir = withPackage(t, (d) => {
    pkgWrite(d, 'images/cottage.png', pngBytes(800, 800));
    pkgWrite(d, 'images/mecha.png', pngBytes(1000, 800, {opaqueAll: true}));
    const broken = fs.readFileSync(path.join(d, 'images/lantern.png'));
    broken[broken.length - 20] ^= 0xff; // 破坏结尾，CRC/数据不完整
    pkgWrite(d, 'images/lantern.png', broken);
  });
  const report = reportOf(runChecker(dir, ['--json']));
  const detail = failureText(report, 'images/png');
  assert.match(detail, /cottage\.png 实际 800×800/);
  assert.match(detail, /mecha\.png.*没有(?:任何)?透明像素/);
  assert.match(detail, /lantern\.png/);
});

test('JPEG 方向不对或无图像数据：照片检查失败', (t) => {
  const dir = withPackage(t, (d) => pkgWrite(d, 'images/lantern-photo.jpg', jpegBytes(1600, 1200)));
  assert.match(failureText(reportOf(runChecker(dir, ['--json'])), 'images/jpg'), /不是竖直/);

  const dir2 = withPackage(t, (d) => pkgWrite(d, 'images/lantern-photo.jpg', 'not a jpeg at all'));
  assert.match(failureText(reportOf(runChecker(dir2, ['--json'])), 'images/jpg'), /不是 JPEG|SOI/);
});

test('初稿直接抄精修（零件/坐标/步骤相同）：初稿检查失败', (t) => {
  const dir = withPackage(t, (d) => {
    fs.copyFileSync(path.join(d, 'models/lantern.brick.json'), path.join(d, 'models/lantern-draft.brick.json'));
  });
  const report = reportOf(runChecker(dir, ['--json']));
  assert.match(failureText(report, 'models/draft'), /完全相同/);
});

test('初稿带人工先验（evidence / confirmed）：初稿检查失败', (t) => {
  const dir = withPackage(t, (d) => {
    const file = path.join(d, 'models/lantern-draft.brick.json');
    const model = JSON.parse(fs.readFileSync(file, 'utf8'));
    model.parts[0].evidence = ['lantern_gt_side_flat_1'];
    model.parts[1].status = 'confirmed';
    model.meta.observations = 'lantern.observations.v10.json';
    pkgWrite(d, 'models/lantern-draft.brick.json', JSON.stringify(model));
  });
  const report = reportOf(runChecker(dir, ['--json']));
  const detail = failureText(report, 'models/draft');
  assert.match(detail, /evidence/);
  assert.match(detail, /confirmed/);
  assert.match(detail, /observations/);
});

test('可编辑模型件数/步数不符合契约：失败并给出实际值', (t) => {
  const dir = withPackage(t, (d) => pkgWrite(d, 'models/mecha.brick.json', JSON.stringify(brickModel(80, 12, 5))));
  const report = reportOf(runChecker(dir, ['--json']));
  assert.match(failureText(report, 'models/editable'), /80 件，契约 87 件/);
});

test('坏 PDF：无法读取 + 横版检查一并失败', (t) => {
  const dir = withPackage(t, (d) => pkgWrite(d, 'manuals/mecha.pdf', Buffer.from('this is not a pdf')));
  const report = reportOf(runChecker(dir, ['--json']));
  assert.match(failureText(report, 'pdf/readable'), /mecha\.pdf/);
  failureText(report, 'pdf/a4-landscape');
});

test('A4 纵向 PDF：可读但不满足横版', (t) => {
  const dir = withPackage(t, (d) => pkgWrite(d, 'manuals/cottage.pdf', pdfBytes({pages: 1, landscape: false})));
  const report = reportOf(runChecker(dir, ['--json']));
  assert.equal(check(report, 'pdf/readable').status, 'pass');
  assert.match(failureText(report, 'pdf/a4-landscape'), /cottage\.pdf.*纵向/);
});

test('本地绝对路径与个人数据泄露：两条隐私检查分别失败', (t) => {
  const dir = withPackage(t, (d) => {
    pkgEdit(d, 'home.js', (code) => `${code}\n// local build root: D:\\Project\\brickkit\\out\\beta\n`);
    pkgEdit(d, 'index.html', (h) => h.replace('</main>', '<p>联系：someone.private@mailbox.test</p></main>'));
  });
  const report = reportOf(runChecker(dir, ['--json']));
  assert.match(failureText(report, 'privacy/no-local-paths'), /home\.js.*Windows 绝对路径/);
  assert.match(failureText(report, 'privacy/no-personal-data'), /index\.html.*邮箱/);
});

test('首页缺初稿入口 / 初稿被标成精修示例：分别失败', (t) => {
  const missing = withPackage(t, (d) => pkgEdit(d, 'index.html', (h) => h.replace(/\s*<li><a href="\.\/models\/lantern-draft\.html">[^<]*<\/a><\/li>/g, '')));
  assert.match(failureText(reportOf(runChecker(missing, ['--json'])), 'home/entries'), /自动初稿页/);

  const mislabeled = withPackage(t, (d) => pkgEdit(d, 'index.html', (h) => h
    .replace('粉紫灯笼自动初稿（原始照片基线，未精修）', '粉紫灯笼（整理示例 · 精修）')));
  const detail = failureText(reportOf(runChecker(mislabeled, ['--json'])), 'home/labels');
  assert.match(detail, /初稿\/自动|完全相同/);
});

test('首页锚点缺失（#compare）：锚点检查失败', (t) => {
  const dir = withPackage(t, (d) => pkgEdit(d, 'index.html', (h) => h.replace('<section id="compare">', '<section class="compare">')));
  const report = reportOf(runChecker(dir, ['--json']));
  const detail = failureText(report, 'pages/links');
  assert.match(detail, /#compare|compare/);
});

test('根页面使用 ES module 或 fetch 读取本地文件：失败（file:// 会失效）', (t) => {
  const dir = withPackage(t, (d) => {
    pkgEdit(d, 'photos.html', (h) => h.replace('<script src="./photos.js"></script>', '<script type="module" src="./photos.js"></script>'));
    pkgEdit(d, 'home.js', (code) => `${code}\nfetch('./models/cottage.brick.json');\n`);
  });
  const report = reportOf(runChecker(dir, ['--json']));
  const detail = failureText(report, 'pages/no-module-fetch');
  assert.match(detail, /type="module"/);
  assert.match(detail, /fetch\(\)/);
});

test('验收器只读：运行前后发布包逐字节一致', (t) => {
  const dir = withPackage(t);
  const before = treeHash(dir);
  const res = runChecker(dir, ['--json']);
  assert.equal(res.status, 0, JSON.stringify(reportOf(res).failures));
  assert.equal(treeHash(dir), before);
});

test('--browser 在缺浏览器时不得当作通过（记为失败，不是 skip）', (t) => {
  const dir = withPackage(t);
  const res = runChecker(dir, ['--json', '--browser'], {BETA_CHECK_FORCE_NO_BROWSER: '1'});
  const report = reportOf(res);
  assert.equal(res.status, 1);
  const hit = check(report, 'browser/available');
  assert.equal(hit.status, 'fail');
  assert.match(hit.detail, /不得当作通过/);
  assert.equal(report.checks.some((c) => c.id.startsWith('browser/') && c.status === 'pass'), false);
});

test('--browser 下缺 index.html 也直接失败（不静默跳过）', (t) => {
  const dir = withPackage(t, (d) => fs.rmSync(path.join(d, 'index.html')));
  const res = runChecker(dir, ['--json', '--browser'], {BETA_CHECK_FORCE_NO_BROWSER: '1'});
  const report = reportOf(res);
  assert.equal(res.status, 1);
  assert.equal(check(report, 'browser/available').status, 'fail');
});

test('参数式 hash（./models/x.html#view=book）不算缺锚点：真实首页的图纸直达链接应通过', (t) => {
  const dir = withPackage(t, (d) => pkgEdit(d, 'index.html', (h) => h.replace(
    '<li><a href="./models/cottage.html">',
    '<li><a href="./models/cottage.html#view=book">图纸直达</a></li><li><a href="./models/cottage.html">')));
  const report = reportOf(runChecker(dir, ['--json']));
  assert.equal(check(report, 'pages/links').status, 'pass', check(report, 'pages/links').detail);
});

test('精修示例的“示例”身份写在区块语境里也成立（真实首页：链接文字是“打开工作台”）', (t) => {
  const dir = withPackage(t, (d) => pkgEdit(d, 'index.html', (h) => h
    .replace('粉紫灯笼（整理示例 · 精修 88 件 16 步）', '打开工作台')));
  const report = reportOf(runChecker(dir, ['--json']));
  assert.equal(check(report, 'home/labels').status, 'pass', check(report, 'home/labels').detail);
});

test('浏览器解析：CHROMIUM_PATH 优先，且只认真实存在的可执行文件（不含个人目录硬编码）', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-beta-chromium-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const fakeExe = path.join(dir, 'chrome-test.exe');
  fs.writeFileSync(fakeExe, '');
  const fakeChromium = {executablePath: () => path.join(dir, 'playwright-missing', 'chrome.exe')};
  const prev = process.env.CHROMIUM_PATH;
  try {
    process.env.CHROMIUM_PATH = fakeExe;
    assert.equal(resolveChromium(fakeChromium), fakeExe);
    process.env.CHROMIUM_PATH = path.join(dir, 'gone.exe');
    const resolved = resolveChromium(fakeChromium);
    // 本机可能装有系统 Chrome/Edge：允许回退到系统浏览器，但绝不接受不存在或不可执行的路径。
    if (resolved !== undefined) assert.ok(fs.existsSync(resolved), `回退路径必须真实存在：${resolved}`);
    assert.notEqual(resolved, path.join(dir, 'gone.exe'), '不存在的 CHROMIUM_PATH 不得被采用');
    assert.notEqual(resolved, fakeChromium.executablePath(), '不存在的 playwright 自带浏览器不得被采用');
    const src = fs.readFileSync(CHECKER, 'utf8');
    assert.match(src, /resolveChromium/, '验收器应复用 render-session 的浏览器解析思路');
    assert.equal(/Users[\\/][A-Za-z]/.test(src), false, '不得硬编码个人目录');
    // 注释里可以说明“不带该特权”，但真实的 launch args 里绝不能出现它。
    const launchArgs = /args:\s*\[[^\]]*\]/.exec(src) || [''];
    assert.equal(/allow-file-access-from-files/.test(launchArgs[0]), false, '不得依赖 file 访问特权：普通浏览器双击 file:// 就要能跑');
  } finally {
    if (prev === undefined) delete process.env.CHROMIUM_PATH;
    else process.env.CHROMIUM_PATH = prev;
  }
});

test('单文件工作台里的 url(t) 与 11 位数字常量不算资源缺失/个人数据（真实 viewer 的误报回归）', (t) => {
  const dir = withPackage(t, (d) => pkgEdit(d, 'models/cottage.html', (h) => h.replace(
    'window.__bookReady = true;',
    'window.__bookReady = true; var u = "u" + "rl(" + "t)"; var n = 18712345674; var m = 14123456759;')));
  const report = reportOf(runChecker(dir, ['--json']));
  assert.equal(check(report, 'pages/links').status, 'pass', check(report, 'pages/links').detail);
  assert.equal(check(report, 'privacy/no-personal-data').status, 'pass', check(report, 'privacy/no-personal-data').detail);
  assert.ok(report.warnings.some((w) => /11 位数字串/.test(w)), '应保留“需人工确认”的提示');
});

test('模型页依赖外部脚本：模型页自包含检查失败（CLI 单文件工作台不得联网）', (t) => {
  const dir = withPackage(t, (d) => pkgEdit(d, 'models/mecha.html', (h) => h.replace('</body>',
    '<script src="https://cdn.example.net/viewer.js"></script></body>')));
  const report = reportOf(runChecker(dir, ['--json']));
  assert.match(failureText(report, 'models/html'), /外部资源/);
});

test('真实初稿形态（无 steps、无 BOM、declaredDims 10×10×36、status inferred）应通过', (t) => {
  const dir = withPackage(t, (d) => {
    const parts = [];
    for (let i = 0; i < 40; i++) {
      parts.push({id: `p${i + 1}`, part: String(3001 + (i % 20)), color: 1 + (i % 9), at: [i % 10, (i * 3) % 36, (i * 7) % 10], rot: 0, step: 1, status: 'inferred'});
    }
    const draft = {
      format: 'brickbuild',
      version: '0.2',
      meta: {
        name: '粉紫灯笼 · 照片自动初稿',
        front: '+z',
        description: '由 4 张实拍照片在明确 10×10×36 尺寸、无 BOM、无人工先验的条件下自动生成的原始基线初稿。',
        note: '未做人工整理：无分步、无 BOM 校验。',
        source: 'visual-hull-baseline',
        draft: true,
        declaredDims: {xStuds: 10, zStuds: 10, yPlates: 36},
      },
      parts,
    };
    pkgWrite(d, 'models/lantern-draft.brick.json', JSON.stringify(draft, null, 2));
  });
  const report = reportOf(runChecker(dir, ['--json']));
  assert.equal(check(report, 'models/draft').status, 'pass', check(report, 'models/draft').detail);
});

// ─────────────── PDF 语义隐私 + 压缩流伪字节 + 着色器 PI 常量 ───────────────

const EMAIL = 'real.person@mailbox.test';

test('PDF 正文含真实邮箱：按语义内容判失败（点名页与来源）', (t) => {
  const dir = withPackage(t, (d) => pkgWrite(d, 'manuals/lantern.pdf',
    pdfBytes({pages: 2, pageTexts: ['图纸 第 1 步', `如需图纸请联系 ${EMAIL}`]})));
  const report = reportOf(runChecker(dir, ['--json']));
  const detail = failureText(report, 'privacy/no-personal-data');
  assert.match(detail, /manuals\/lantern\.pdf（第 2 页正文）含邮箱/);
  assert.match(detail, /real\.person@mailbox\.test/);
});

test('PDF 注释/文档信息/XMP 里的邮箱与路径仍被检出（隐藏个人数据不放过）', (t) => {
  const ann = withPackage(t, (d) => pkgWrite(d, 'manuals/mecha.pdf',
    pdfBytes({annotations: [{contents: `mail me ${EMAIL}`}]})));
  assert.match(failureText(reportOf(runChecker(ann, ['--json'])), 'privacy/no-personal-data'), /第 1 页注释.*含邮箱/);

  const info = withPackage(t, (d) => pkgWrite(d, 'manuals/cottage.pdf',
    // Info 值只写单反斜杠的真实 Windows 路径：C:\Users\someone\Project\beta
    pdfBytes({info: {Author: 'C:\\Users\\someone\\Project\\beta'}})));
  assert.match(failureText(reportOf(runChecker(info, ['--json'])), 'privacy/no-local-paths'), /文档信息.*Windows 绝对路径/);

  const xmp = withPackage(t, (d) => pkgWrite(d, 'manuals/cottage.pdf', pdfBytes({
    xmp: '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
      + '<rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:creator>' + EMAIL + '</dc:creator>'
      + '</rdf:Description></rdf:RDF></x:xmpmeta>',
  })));
  assert.match(failureText(reportOf(runChecker(xmp, ['--json'])), 'privacy/no-personal-data'), /manuals\/cottage\.pdf（XMP 元数据）含邮箱/);
});

test('PDF 正文里的手机号仍被检出（PDF 不做 PI 豁免）', (t) => {
  const dir = withPackage(t, (d) => pkgWrite(d, 'manuals/mecha.pdf',
    pdfBytes({text: 'PI 后附注 13812345678'})));
  assert.match(failureText(reportOf(runChecker(dir, ['--json'])), 'privacy/no-personal-data'), /手机号 138\*\*\*\*78/);
});

test('压缩流伪字节 l@u.tt：只存在于无人引用的原始流里，不得判成邮箱（实测误报回归）', (t) => {
  const dir = withPackage(t, (d) => pkgWrite(d, 'manuals/mecha.pdf',
    pdfBytes({pages: 3, stray: [[900, ' 1 0 0 1 0 0 cm l@u.tt \u0004\u001b·ñwÆ Ð\u0002 ]']]})));
  const report = reportOf(runChecker(dir, ['--json']));
  assert.equal(check(report, 'privacy/no-personal-data').status, 'pass', check(report, 'privacy/no-personal-data').detail);
  assert.equal(check(report, 'privacy/no-local-paths').status, 'pass');
  // 原始字节里确实有 l@u.tt —— 证明确实是“不扫裸字节”才通过的
  assert.ok(fs.readFileSync(path.join(dir, 'manuals/mecha.pdf'), 'latin1').includes('l@u.tt'));
});

test('GLSL #define PI 3.14159265359 的 11 位小数被忽略，其他数字串照查', (t) => {
  assert.equal(stripShaderPiConstants('#define PI 3.14159265359').includes('14159265359'), false);
  assert.equal(stripShaderPiConstants('PI = 3.141592653589793').includes('14159265358'), false);
  assert.equal(stripShaderPiConstants('电话 13812345678').includes('13812345678'), true, '普通数字不能被误抹');
  assert.equal(stripShaderPiConstants('var PI_VALUE = 3.14159265359').includes('14159265359'), true, 'PI_VALUE 不在窄规则内，仍要检查');

  const piOnly = withPackage(t, (d) => pkgEdit(d, 'models/cottage.html', (h) => h.replace(
    'window.__bookReady = true;',
    'window.__bookReady = true; /* shader */ #define PI 3.14159265359\n#define PI32 3.14159265359')));
  const piReport = reportOf(runChecker(piOnly, ['--json']));
  assert.equal(check(piReport, 'privacy/no-personal-data').status, 'pass', check(piReport, 'privacy/no-personal-data').detail);
  assert.equal(piReport.warnings.some((w) => /11 位数字串/.test(w)), false, 'PI 常量不该再产生告警');

  const otherNumber = withPackage(t, (d) => pkgEdit(d, 'models/cottage.html', (h) => h.replace(
    'window.__bookReady = true;', 'window.__bookReady = true; var n = 18712345674;')));
  const otherReport = reportOf(runChecker(otherNumber, ['--json']));
  assert.ok(otherReport.warnings.some((w) => /11 位数字串（不是 PI 常量，需人工确认）/ && w.includes('cottage.html')),
    '非 PI 的 11 位数字串要保留人工确认提示');

  const visiblePhone = withPackage(t, (d) => pkgEdit(d, 'index.html', (h) => h.replace('</main>', '<p>联系电话 13812345678</p></main>')));
  assert.match(failureText(reportOf(runChecker(visiblePhone, ['--json'])), 'privacy/no-personal-data'), /138\*\*\*\*78/);
});
