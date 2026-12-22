#!/usr/bin/env node
/**
 * 独立验收 BrickKit Beta 离线发布包（out/beta）。
 *
 * ── 定位 ────────────────────────────────────────────────────────────────────
 * 本脚本只读发布包，**不生成、不修改**任何产物；它是 B（构建）与 A/C（页面）的
 * 外部黑盒验收，不 import 任何构建代码，也不读仓库历史 out/ 快照——除了被验收的
 * 目标目录本身。发布包契约见 out/phase25/specs/common.md。
 *
 *   node tools/check-beta.mjs                       # 默认 --dir out/beta
 *   node tools/check-beta.mjs --dir out/beta --json # 机器可读报告
 *   node tools/check-beta.mjs --dir out/beta --verify-sources --json
 *                                                   # 追加严格来源/完整性核验（自洽性）
 *   node tools/check-beta.mjs --browser             # 追加 playwright 无头实测
 *
 * ── 静态检查（默认）─────────────────────────────────────────────────────────
 *  - 必需静态文件齐全（首页/照片引导 6 文件、4 套模型页 + 可编辑数据、图片、PDF）
 *  - 可编辑模型零件数/步骤数（小屋 77/15、灯笼 88/16、机甲 87/12）
 *  - 灯笼原始初稿与精修示例不可相同，且初稿不带人工先验标记
 *  - HTML/JS/CSS 只引用包内本地资源：无 CDN/协议相对/根绝对/file:// 绝对路径，内部链接可解析
 *  - 根页面无 ES module、无 fetch/XHR 本地文件（file:// 下会失效）
 *  - 首页可见入口：三套模型、三份 PDF、照片引导、自动初稿，且初稿与示例标签明确区分
 *  - PNG 真实尺寸 1000×800 + 真实 alpha 通道（解码 IDAT 校验像素数据长度与透明像素）
 *  - JPEG 真实头结构 + 竖直方向（按 EXIF orientation 换算显示方向）
 *  - PDF 用 pdfjs 实际打开：页数 ≥1、每页有可绘制内容、A4 横版（595.28×841.89pt）
 *  - 不泄露本地绝对路径 / 邮箱 / 手机号；首页不预加载巨型 viewer
 *  - PDF 只按 pdfjs 的语义内容核对（正文/注释/文档信息/XMP/附件），不扫压缩流原始字节
 *  - 手机号扫描只忽略明确的着色器 PI 数值常量（#define PI 3.14159265359），其余照查
 *  - 已知局限：pdfjs 6 的 Node legacy 构建 getAttachments() 常为空 Map，PDF 附件只能尽力而为
 *
 * ── --browser（可选，需要已有 playwright）──────────────────────────────────
 *  - file:// 打开首页：无 pageerror、无网络请求、样式表生效
 *  - 首页各关键入口真实可见（bbox 非零 + 可见性）
 *  - 首页模型切换控件（若存在）点击后确有可见状态变化；不存在则记 skip，不算通过
 *  - 图片真实解码（naturalWidth/Height 与头信息一致）
 *  - 照片页：本地选 6 张合成图 → 无任何网络上传 → 清单含 6 条真实字段（或页面清单行）
 *  - models/*.html#view=book 直达图纸预览：出现 ≥1 页且图片解码完成
 *  浏览器缺失/启动失败 = 该模式失败（绝不当作通过）。
 *
 * 退出码：0 = 无失败；1 = 有失败或参数非法。
 * 测试专用开关：BETA_CHECK_FORCE_NO_BROWSER=1 让 --browser 走「无浏览器」分支，
 * 供单测在不启动 Chromium 的前提下钉死「缺浏览器不得算通过」。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {fileURLToPath, pathToFileURL} from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PDFJS_ENTRY = path.join(ROOT, 'node_modules/pdfjs-dist/legacy/build/pdf.mjs');

/**
 * P54-15C：报告里的目录只展示安全相对名 —— 仓库内路径转相对路径，外部绝对路径一律占位符。
 * 与 tools/formal-release-check.mjs / formal-evidence-snapshot.mjs 的 safeDisplay 同口径。
 */
const safeDisplayDir = (dir) => {
  if (!dir) return null;
  const rel = path.relative(ROOT, path.resolve(dir));
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : '<external-dir>';
};

/** A4 纵向尺寸（PDF 点，1pt=1/72in）。横版即宽高互换，允许 ±2.5pt 排版误差。 */
export const A4 = {width: 595.28, height: 841.89};
const A4_TOLERANCE = 2.5;

/** 精修示例模型：零件数与步骤数来自公开契约（examples/ 对应文件的实测值）。 */
export const MODELS = [
  {id: 'cottage', name: '林间小屋', parts: 77, steps: 15},
  {id: 'lantern', name: '粉紫灯笼', parts: 88, steps: 16},
  {id: 'mecha', name: '四翼机甲', parts: 87, steps: 12},
];
export const DRAFT = {id: 'lantern-draft', refined: 'lantern', declaredSize: [10, 10, 36]};
export const ROOT_PAGES = ['index.html', 'style.css', 'home.js', 'photos.html', 'photos.js', 'photos.css'];
export const IMAGE_PNGS = [
  {file: 'images/cottage.png', width: 1000, height: 800, requireTransparentPixels: true},
  {file: 'images/lantern.png', width: 1000, height: 800, requireTransparentPixels: true},
  {file: 'images/mecha.png', width: 1000, height: 800, requireTransparentPixels: true},
  {file: 'images/cottage-exploded.png', width: 1000, height: 800, requireTransparentPixels: true},
  {file: 'images/lantern-draft.png', width: 1000, height: 800, requireTransparentPixels: false},
];
export const PHOTO_JPG = 'images/lantern-photo.jpg';
const TEXT_EXT = new Set(['.html', '.htm', '.js', '.mjs', '.css', '.json', '.txt', '.svg', '.webmanifest']);

/** 严格模式（--verify-sources）的附加核验模块：动态 import，默认静态验收不加载。 */
const BETA_INTEGRITY_MODULE = './beta-integrity.mjs';

// ────────────────────────────── 小工具 ──────────────────────────────

class Report {
  constructor(dir) {
    this.dir = dir;
    this.checks = [];
    this.warnings = [];
  }
  record(id, status, detail, extra = {}) {
    this.checks.push({id, status, detail, ...extra});
    return this;
  }
  pass(id, detail) { return this.record(id, 'pass', detail); }
  skip(id, detail) { return this.record(id, 'skip', detail); }
  fail(id, detail) { return this.record(id, 'fail', detail); }
  warn(detail) { this.warnings.push(detail); }
  summary() {
    const counts = {pass: 0, fail: 0, skip: 0};
    for (const c of this.checks) counts[c.status] = (counts[c.status] || 0) + 1;
    return {
      dir: this.dir,
      ok: counts.fail === 0,
      counts,
      durationMs: this.durationMs ?? null,
      warnings: this.warnings,
      checks: this.checks,
      failures: this.checks.filter((c) => c.status === 'fail').map((c) => ({id: c.id, detail: c.detail})),
    };
  }
}

const rel = (dir, file) => path.relative(dir, file).split(path.sep).join('/');
const textCache = new Map();
/** 同一发布包内同一文件只读一次：模型页单文件可达 10MB，重复读取会明显拖慢验收。 */
const cachedText = (file) => {
  if (!textCache.has(file)) textCache.set(file, fs.readFileSync(file, 'utf8'));
  return textCache.get(file);
};
const exists = (file) => {
  try { return fs.statSync(file).isFile(); } catch { return false; }
};
const sizeOf = (file) => {
  try { return fs.statSync(file).size; } catch { return -1; }
};
const readText = (file) => cachedText(file);
const short = (s, n = 160) => {
  const t = String(s).replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

/** 把多个问题聚成一条检查：无问题即 pass，有问题即 fail（最多列 6 条）。 */
function verdict(report, id, problems, okDetail, extra = {}) {
  if (!problems.length) return report.pass(id, okDetail, extra);
  const head = problems.slice(0, 6).join('；');
  const tail = problems.length > 6 ? `；…另 ${problems.length - 6} 条` : '';
  return report.fail(id, `${head}${tail}`, {...extra, problemCount: problems.length});
}

// ────────────────────────────── HTML/CSS 解析 ──────────────────────────────

/** 去掉 <script>/<style> 的内容（保留标签），避免把内联数据当成引用。 */
function stripScriptStyleBodies(html) {
  return html
    .replace(/(<script\b[^>]*>)[\s\S]*?(<\/script\s*>)/gi, '$1$2')
    .replace(/(<style\b[^>]*>)[\s\S]*?(<\/style\s*>)/gi, '$1$2');
}

const REF_ATTR = /(href|src|poster|action|srcset|data)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;

/** 提取标签上的资源引用（含 <a href>，调用方按标签区分）。 */
const refsCache = new Map();
function htmlRefs(html) {
  const cached = refsCache.get(html);
  if (cached) return cached;
  const refs = [];
  const tagRe = /<([a-zA-Z][a-zA-Z0-9:-]*)\b([^>]*)>/g;
  const clean = stripScriptStyleBodies(html);
  let tag;
  while ((tag = tagRe.exec(clean))) {
    const name = tag[1].toLowerCase();
    const attrs = tag[2];
    let m;
    REF_ATTR.lastIndex = 0;
    while ((m = REF_ATTR.exec(attrs))) {
      let value = m[2] ?? m[3] ?? m[4] ?? '';
      if (m[1].toLowerCase() === 'srcset') value = value.split(',')[0].trim().split(/\s+/)[0];
      refs.push({tag: name, attr: m[1].toLowerCase(), value: value.trim(), rawTag: tag[0]});
    }
  }
  refsCache.set(html, refs);
  return refs;
}

/** 提取 id（含 <a name>），用于锚点校验。 */
function htmlIds(html) {
  const ids = new Set();
  const re = /\b(?:id|name)\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  let m;
  while ((m = re.exec(html))) ids.add((m[2] ?? m[3] ?? m[4] ?? '').trim());
  return ids;
}

/** 取 <a> 标签文本（去标签、解常见实体、折叠空白）。 */
function htmlToText(html) {
  const text = stripScriptStyleBodies(html)
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/\s+/g, ' ');
  return text.trim();
}

/** 解析 <a> 标签：目标 + 可见文本/aria/alt + 是否被内联隐藏。 */
function anchors(html) {
  const list = [];
  const re = /<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi;
  let m;
  while ((m = re.exec(html))) {
    const attrs = m[1];
    const hrefM = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
    if (!hrefM) continue;
    const href = (hrefM[1] ?? hrefM[2] ?? hrefM[3] ?? '').trim();
    const inner = m[2];
    const imgAlt = (/<img\b[^>]*\balt\s*=\s*"([^"]*)"/i.exec(inner) ?? [])[1] || '';
    const aria = (/\baria-label\s*=\s*"([^"]*)"/i.exec(attrs) ?? [])[1] || '';
    const dataLabel = (/\bdata-label\s*=\s*"([^"]*)"/i.exec(attrs) ?? [])[1] || '';
    const title = (/\btitle\s*=\s*"([^"]*)"/i.exec(attrs) ?? [])[1] || '';
    const hidden = /\bhidden\b|\baria-hidden\s*=\s*"?true"?/i.test(attrs)
      || /style\s*=\s*"[^"]*(?:display\s*:\s*none|visibility\s*:\s*hidden)/i.test(attrs);
    list.push({
      href,
      at: m.index,
      text: htmlToText(inner),
      label: [htmlToText(inner), aria, imgAlt, dataLabel, title].filter(Boolean).join(' '),
      hidden,
    });
  }
  return list;
}

/** HTML 里的 CSS 引用：只取 <style> 块与 style="" 内联属性（JS 里的 url(x) 调用不是资源）。 */
function htmlCssRefs(html) {
  const chunks = [];
  for (const m of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi)) chunks.push(m[1]);
  const stripped = stripScriptStyleBodies(html);
  for (const m of stripped.matchAll(/\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) chunks.push(m[1] ?? m[2] ?? '');
  return chunks.flatMap((css) => cssRefs(css));
}

/** CSS 里的 url(...) 与 @import 目标。 */
function cssRefs(css) {
  const refs = [];
  const urlRe = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"]+))\s*\)/gi;
  let m;
  while ((m = urlRe.exec(css))) refs.push((m[1] ?? m[2] ?? m[3] ?? '').trim());
  const importRe = /@import\s+(?:"([^"]*)"|'([^']*)'|url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"]+))\s*\))/gi;
  while ((m = importRe.exec(css))) refs.push((m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? '').trim());
  return refs;
}

const EXTERNAL_REF = /^(?:https?:)?\/\//i;
const NON_FETCHABLE = /^(?:#|javascript:|mailto:|tel:|data:|blob:|about:)/i;
const LOCAL_ABS = /^(?:[A-Za-z]:[\\/]|[\\/]{2})/;
const FILE_URL = /^file:/i;

// ────────────────────────────── PNG/JPEG ──────────────────────────────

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

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CHANNELS = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4};

/**
 * 解析 PNG：IHDR 真实尺寸、IDAT 解压后像素字节数、透明像素统计。
 * 不使用任何图像库——尺寸与像素数据都从文件本身算出来。
 */
function pngInfo(buf) {
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIG)) return {ok: false, reason: '不是 PNG（签名不符）'};
  let off = 8;
  const info = {ok: true, width: 0, height: 0, bitDepth: 0, colorType: 0, interlace: 0, hasTRNS: false, idatBytes: 0, inflatedBytes: -1, expectedBytes: -1, crcErrors: 0};
  const idat = [];
  let tRNS = null;
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.subarray(off + 4, off + 8).toString('latin1');
    const data = buf.subarray(off + 8, off + 8 + len);
    if (data.length !== len) { info.ok = false; info.reason = `chunk ${type} 被截断`; return info; }
    const crc = buf.readUInt32BE(off + 8 + len);
    if (crc32(Buffer.concat([Buffer.from(type, 'latin1'), data])) !== crc) info.crcErrors++;
    if (type === 'IHDR') {
      info.width = data.readUInt32BE(0);
      info.height = data.readUInt32BE(4);
      info.bitDepth = data[8];
      info.colorType = data[9];
      info.interlace = data[12];
    } else if (type === 'tRNS') {
      info.hasTRNS = true;
      tRNS = data;
    } else if (type === 'IDAT') {
      idat.push(data);
      info.idatBytes += data.length;
    } else if (type === 'IEND') {
      break;
    }
    off += 12 + len;
  }
  if (!info.width || !info.height) { info.ok = false; info.reason = '缺少 IHDR'; return info; }
  if (!idat.length) { info.ok = false; info.reason = '缺少 IDAT（无像素数据）'; return info; }
  const channels = CHANNELS[info.colorType];
  if (!channels) { info.ok = false; info.reason = `未知 colorType ${info.colorType}`; return info; }
  const bitsPerPixel = channels * info.bitDepth;
  const stride = Math.ceil(info.width * bitsPerPixel / 8);
  info.expectedBytes = info.interlace === 0 ? info.height * (stride + 1) : -1;
  let raw;
  try {
    raw = zlib.inflateSync(Buffer.concat(idat), {maxOutputLength: 256 * 1024 * 1024});
  } catch (e) {
    info.ok = false;
    info.reason = `IDAT 无法解压：${e.message}`;
    return info;
  }
  info.inflatedBytes = raw.length;
  if (info.interlace !== 0) {
    info.note = '隔行扫描 PNG，跳过逐像素校验';
    return info;
  }
  if (raw.length !== info.expectedBytes) {
    info.ok = false;
    info.reason = `像素数据长度 ${raw.length} ≠ 期望 ${info.expectedBytes}（尺寸/通道与数据不一致）`;
    return info;
  }
  if (info.bitDepth !== 8) {
    info.note = `bitDepth=${info.bitDepth}，跳过逐像素透明检查`;
    return info;
  }
  if (info.colorType === 6 || info.colorType === 4) {
    const bpp = channels;
    const alphaAt = info.colorType === 6 ? 3 : 1;
    const prev = Buffer.alloc(stride);
    let cur = Buffer.alloc(stride);
    let transparent = 0;
    let opaque = 0;
    for (let y = 0; y < info.height; y++) {
      const rowOff = y * (stride + 1);
      const filter = raw[rowOff];
      for (let i = 0; i < stride; i++) {
        const x = raw[rowOff + 1 + i];
        const a = i >= bpp ? cur[i - bpp] : 0;
        const b = prev[i];
        const c = i >= bpp ? prev[i - bpp] : 0;
        let v;
        switch (filter) {
          case 0: v = x; break;
          case 1: v = x + a; break;
          case 2: v = x + b; break;
          case 3: v = x + ((a + b) >> 1); break;
          case 4: {
            const p = a + b - c;
            const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
            v = x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
            break;
          }
          default: return {ok: false, reason: `未知行过滤器 ${filter}`, width: info.width, height: info.height};
        }
        cur[i] = v & 0xff;
      }
      for (let px = 0; px < info.width; px++) {
        const alpha = cur[px * bpp + alphaAt];
        if (alpha === 0) transparent++;
        else if (alpha === 255) opaque++;
      }
      prev.set(cur);
    }
    info.transparentPixels = transparent;
    info.opaquePixels = opaque;
  } else if (info.colorType === 3 && tRNS) {
    let translucent = 0;
    for (const a of tRNS) if (a < 255) translucent++;
    info.transparentPixels = translucent ? 1 : 0;
    info.opaquePixels = 1;
  }
  return info;
}

/**
 * 解析 JPEG 头：SOF 真实尺寸 + EXIF orientation（决定竖直显示方向）。
 * 不解码像素（仓库内无 JPEG 解码依赖），像素级验证在 --browser 模式下由 Chromium 完成。
 */
function jpegInfo(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return {ok: false, reason: '不是 JPEG（SOI 缺失）'};
  const info = {ok: true, width: 0, height: 0, orientation: 1, hasSOS: false, hasEOI: false, markers: 0};
  let off = 2;
  while (off + 4 <= buf.length) {
    if (buf[off] !== 0xff) { info.ok = false; info.reason = `偏移 ${off} 处缺少标记前缀`; return info; }
    let marker = buf[off + 1];
    while (marker === 0xff && off + 3 < buf.length) { off++; marker = buf[off + 1]; }
    info.markers++;
    if (marker === 0xd9) { info.hasEOI = true; break; }
    if (marker === 0xda) { info.hasSOS = true; break; } // SOS 之后是熵编码扫描数据，不再是标记段
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { off += 2; continue; }
    const len = buf.readUInt16BE(off + 2);
    if (len < 2) { info.ok = false; info.reason = `段 ${marker.toString(16)} 长度非法`; return info; }
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      info.height = buf.readUInt16BE(off + 5);
      info.width = buf.readUInt16BE(off + 7);
      info.sof = marker;
    }
    if (marker === 0xe1) {
      const app = buf.subarray(off + 4, off + 2 + len);
      if (app.subarray(0, 4).toString('latin1') === 'Exif') {
        const tiff = app.subarray(6);
        const le = tiff.subarray(0, 2).toString('latin1') === 'II';
        const u16 = (p) => (le ? tiff.readUInt16LE(p) : tiff.readUInt16BE(p));
        const u32 = (p) => (le ? tiff.readUInt32LE(p) : tiff.readUInt32BE(p));
        try {
          const ifd0 = u32(4);
          const n = u16(ifd0);
          for (let i = 0; i < n; i++) {
            const entry = ifd0 + 2 + i * 12;
            if (u16(entry) === 0x0112) info.orientation = u16(entry + 8);
          }
        } catch { /* EXIF 损坏则按默认方向 */ }
      }
    }
    off += 2 + len;
  }
  info.hasEOI = info.hasEOI || buf.subarray(-2).equals(Buffer.from([0xff, 0xd9]));
  if (!info.width || !info.height) { info.ok = false; info.reason = '缺少 SOF 尺寸（无法解码的伪图）'; }
  if (!info.hasSOS) { info.ok = false; info.reason = '缺少 SOS 段（无图像数据）'; }
  if (!info.hasEOI) { info.ok = false; info.reason = '缺少 EOI 结尾（文件被截断）'; }
  return info;
}

/** EXIF orientation → 显示尺寸（5-8 旋转 90°，需要宽高互换）。 */
function displayDims({width, height, orientation}) {
  return orientation >= 5 && orientation <= 8 ? {width: height, height: width} : {width, height};
}

// ────────────────────────────── 静态检查 ──────────────────────────────

function requiredFiles() {
  const files = [...ROOT_PAGES];
  for (const m of MODELS) files.push(`models/${m.id}.html`, `models/${m.id}.brick.json`);
  files.push(`models/${DRAFT.id}.html`, `models/${DRAFT.id}.brick.json`);
  for (const p of IMAGE_PNGS) files.push(p.file);
  files.push(PHOTO_JPG);
  for (const m of MODELS) files.push(`manuals/${m.id}.pdf`);
  return files;
}

function checkRequiredFiles(pkg, report) {
  const missing = [];
  for (const file of requiredFiles()) if (!exists(path.join(pkg, file))) missing.push(file);
  if (missing.length) {
    report.fail('files/required', `缺少 ${missing.length} 个必需文件：${missing.slice(0, 8).join('、')}${missing.length > 8 ? ' …' : ''}`, {missing});
  } else {
    report.pass('files/required', `必需静态文件齐全（${requiredFiles().length} 个）`);
  }
  const junk = ['node_modules', '.git', 'package.json'].filter((n) => fs.existsSync(path.join(pkg, n)));
  if (junk.length) report.fail('files/no-vendor', `发布包混入仓库产物：${junk.join('、')}`);
  else report.pass('files/no-vendor', '发布包内无 node_modules/.git/package.json');
}

/** 校验可编辑数据：零件/步骤数精确匹配契约，且零件条目真有可编辑字段。 */
function checkEditableModels(pkg, report) {
  const problems = [];
  for (const m of MODELS) {
    const file = path.join(pkg, 'models', `${m.id}.brick.json`);
    if (!exists(file)) { problems.push(`models/${m.id}.brick.json 不存在`); continue; }
    let data;
    try { data = JSON.parse(readText(file)); } catch (e) { problems.push(`models/${m.id}.brick.json 不是合法 JSON：${e.message}`); continue; }
    const parts = Array.isArray(data.parts) ? data.parts : [];
    const steps = Array.isArray(data.steps) ? data.steps : [];
    if (!parts.length || !steps.length) { problems.push(`models/${m.id}.brick.json 缺少 parts/steps（不可编辑）`); continue; }
    if (parts.length !== m.parts) problems.push(`models/${m.id}.brick.json 零件 ${parts.length} 件，契约 ${m.parts} 件`);
    if (steps.length !== m.steps) problems.push(`models/${m.id}.brick.json 步骤 ${steps.length} 步，契约 ${m.steps} 步`);
    if (typeof data.format !== 'string' || !data.format) problems.push(`models/${m.id}.brick.json 缺 format 字段`);
    const editable = parts.filter((p) => p && typeof p.part === 'string' && Array.isArray(p.at) && p.at.length === 3 && Number.isFinite(p.step)).length;
    if (editable < parts.length * 0.9) problems.push(`models/${m.id}.brick.json 仅 ${editable}/${parts.length} 件含 part/at/step 可编辑字段`);
    const maxStep = Math.max(...parts.map((p) => Number(p.step) || 0));
    if (maxStep > m.steps) problems.push(`models/${m.id}.brick.json 零件引用第 ${maxStep} 步，超出 ${m.steps} 步`);
  }
  verdict(report, 'models/editable', problems, `三套可编辑模型零件/步骤数与契约一致（77/15、88/16、87/12）`);
}

function partSignature(data) {
  return (data.parts || [])
    .map((p) => `${p.part}:${p.color}:${(p.at || []).join(',')}:${p.step}`)
    .sort()
    .join('|');
}

/** 灯笼自动初稿：存在、可用、且与精修示例不同（含无人工先验标记）。 */
function checkDraft(pkg, report) {
  const file = path.join(pkg, 'models', `${DRAFT.id}.brick.json`);
  const refinedFile = path.join(pkg, 'models', `${DRAFT.refined}.brick.json`);
  const problems = [];
  let draft = null;
  if (!exists(file)) problems.push(`models/${DRAFT.id}.brick.json 不存在`);
  else {
    try { draft = JSON.parse(readText(file)); } catch (e) { problems.push(`初稿 JSON 解析失败：${e.message}`); }
  }
  if (draft) {
    const parts = Array.isArray(draft.parts) ? draft.parts : [];
    if (!parts.length) problems.push('初稿没有 parts（不是可编辑模型）');
    // 初稿按契约是「无分步、无 BOM」的原始基线：steps 允许缺失；有就必须是数组。
    if (draft.steps !== undefined && !Array.isArray(draft.steps)) problems.push('初稿 steps 不是数组');
    if (exists(refinedFile)) {
      try {
        const refined = JSON.parse(readText(refinedFile));
        if (partSignature(refined) === partSignature({parts})) problems.push('初稿与精修示例的零件/坐标/步骤完全相同——初稿必须是原始照片基线，不能是精修结果');
      } catch { /* 精修 JSON 由 models/editable 单独报错 */ }
    }
    const withEvidence = parts.filter((p) => Array.isArray(p.evidence) && p.evidence.length).length;
    if (withEvidence) problems.push(`初稿有 ${withEvidence} 件带 evidence 人工照片证据（契约要求无人工先验）`);
    const confirmed = parts.filter((p) => p && p.status === 'confirmed').length;
    if (confirmed) problems.push(`初稿有 ${confirmed} 件状态为 confirmed（人工确认过的零件不该出现在原始基线）`);
    const metaText = JSON.stringify(draft.meta || {});
    const hasObservations = /"(?:observations|photoSet|approved|manualPriors)"/.test(metaText);
    if (hasObservations) problems.push('初稿 meta 引用了 observations/photoSet/approved 等人工先验来源');
    const [sx, sy, sz] = DRAFT.declaredSize;
    const sizeHit = [sx, sy, sz].every((n) => new RegExp(`(^|[^0-9])${n}([^0-9]|$)`).test(metaText));
    if (sizeHit) {
      const clamped = parts.some((p) => (p.at || []).some((v) => v < 0 || v > 40));
      if (clamped) problems.push('初稿体积声明 10×10×36，但存在坐标越界的零件');
    } else {
      report.warn(`初稿 meta 未声明 10×10×36 体积（缺少可核对的尺寸字段，已跳过体积断言）`);
    }
  }
  verdict(report, 'models/draft', problems, '自动初稿可编辑、与精修示例不同，且无人工先验标记');
}

const BOOK_MARKERS = [/bookReady/i, /book-bar/i, /\bview\b[^>\n]{0,60}\bbook\b/i, /#pages?\b/i, /data-view\s*=\s*"?book/i];

/** 模型页：单文件工作台（自包含）、不依赖网络、具备 #view=book 图纸预览路径。 */
function checkModelPages(pkg, report) {
  const problems = [];
  const warnings = [];
  for (const m of [...MODELS, {id: DRAFT.id, name: '自动初稿'}]) {
    const file = path.join(pkg, 'models', `${m.id}.html`);
    if (!exists(file)) { problems.push(`models/${m.id}.html 不存在`); continue; }
    const size = sizeOf(file);
    if (size < 200 * 1024) warnings.push(`models/${m.id}.html 仅 ${(size / 1024).toFixed(0)}KB，不像 CLI 单文件工作台`);
    let html;
    try { html = readText(file); } catch (e) { problems.push(`models/${m.id}.html 无法读取：${e.message}`); continue; }
    for (const ref of htmlRefs(html)) {
      if (EXTERNAL_REF.test(ref.value)) problems.push(`models/${m.id}.html 引用外部资源 ${short(ref.value, 80)}`);
      else if (FILE_URL.test(ref.value)) problems.push(`models/${m.id}.html 使用 file:// 绝对路径 ${short(ref.value, 80)}`);
      else if (ref.attr !== 'href' && ref.value.startsWith('/')) problems.push(`models/${m.id}.html 资源为根绝对路径 ${short(ref.value, 80)}`);
    }
    if (!BOOK_MARKERS.some((re) => re.test(html))) problems.push(`models/${m.id}.html 未发现图纸预览（#view=book）支持标记`);
    if (/<base\b[^>]*href\s*=\s*"(?:\/|https?:)/i.test(html)) problems.push(`models/${m.id}.html 的 <base> 指向绝对地址，子路径托管会失效`);
  }
  for (const w of warnings) report.warn(w);
  verdict(report, 'models/html', problems, '四套单文件工作台自包含、无外部依赖、含 #view=book 直达图纸路径');
}

function checkRootPages(pkg, report) {
  const problems = [];
  const indexFile = path.join(pkg, 'index.html');
  const photosFile = path.join(pkg, 'photos.html');
  for (const file of ['index.html', 'photos.html']) {
    const abs = path.join(pkg, file);
    if (!exists(abs)) { problems.push(`${file} 不存在`); continue; }
    const html = readText(abs);
    if (!/<body\b/i.test(html) || !/<\/html\s*>/i.test(html)) problems.push(`${file} 不是完整 HTML 文档`);
    if (!/lang\s*=\s*"?zh/i.test(html)) report.warn(`${file} 未声明 lang="zh"（非失败项）`);
  }
  if (exists(photosFile)) {
    const html = readText(photosFile);
    if (!/href\s*=\s*"(?:\.\/)?style\.css"/i.test(html)) problems.push('photos.html 未引用共享 style.css');
    if (!/<input\b[^>]*type\s*=\s*"file"/i.test(html)) problems.push('photos.html 没有本地选图 <input type="file">');
  }
  for (const js of ['home.js', 'photos.js']) {
    const abs = path.join(pkg, js);
    if (!exists(abs)) { problems.push(`${js} 不存在`); continue; }
    if (sizeOf(abs) < 64) problems.push(`${js} 内容为空（${sizeOf(abs)} 字节）`);
  }
  for (const css of ['style.css', 'photos.css']) {
    if (exists(path.join(pkg, css)) && sizeOf(path.join(pkg, css)) < 64) problems.push(`${css} 内容为空`);
  }
  verdict(report, 'pages/root', problems, '首页/照片引导为普通完整 HTML，照片页选图与本机检查结构在位');
}

/** 根页面不得用 ES module 或 fetch/XHR 读本地文件（file:// 双击打开会失效）。 */
function checkNoModuleFetch(pkg, report) {
  const problems = [];
  for (const file of ['index.html', 'photos.html']) {
    const abs = path.join(pkg, file);
    if (!exists(abs)) continue;
    const html = readText(abs);
    if (/<script\b[^>]*type\s*=\s*"module"/i.test(html)) problems.push(`${file} 使用 <script type="module">（file:// 下会被拦截）`);
    for (const ref of htmlRefs(html)) {
      if (ref.tag === 'script' && ref.attr === 'src' && ref.value && !exists(path.join(pkg, ref.value.replace(/^\.\//, '').split(/[?#]/)[0]))) {
        problems.push(`${file} 引用的脚本不存在：${ref.value}`);
      }
    }
  }
  for (const js of ['home.js', 'photos.js']) {
    const abs = path.join(pkg, js);
    if (!exists(abs)) continue;
    const code = readText(abs);
    if (/^\s*import\s+[^(]/m.test(code) || /^\s*import\s*\{/m.test(code)) problems.push(`${js} 含 ES module import 语句`);
    if (/\bimport\s*\(/.test(code)) problems.push(`${js} 含动态 import()`);
    if (/\bfetch\s*\(/.test(code)) problems.push(`${js} 使用 fetch()（file:// 下读取本地文件会失败）`);
    if (/XMLHttpRequest/.test(code)) problems.push(`${js} 使用 XMLHttpRequest`);
  }
  verdict(report, 'pages/no-module-fetch', problems, '根页面为普通脚本，无 module import / fetch / XHR');
}

/** 包内引用与内部链接：全部可解析到本包文件，锚点真实存在。 */
function checkLinks(pkg, report) {
  const problems = [];
  const externalLinks = [];
  const idCache = new Map();
  const idsOf = (abs) => {
    if (!idCache.has(abs)) {
      try { idCache.set(abs, htmlIds(readText(abs))); } catch { idCache.set(abs, new Set()); }
    }
    return idCache.get(abs);
  };
  for (const file of requiredFiles().filter((f) => f.endsWith('.html'))) {
    const abs = path.join(pkg, file);
    if (!exists(abs)) continue;
    const html = readText(abs);
    for (const ref of htmlRefs(html)) {
      const value = ref.value;
      if (!value || NON_FETCHABLE.test(value)) {
        if (value.startsWith('#') && value.length > 1 && !idsOf(abs).has(value.slice(1))) {
          problems.push(`${file} 锚点 ${value} 在页内不存在`);
        }
        continue;
      }
      if (EXTERNAL_REF.test(value)) {
        if (ref.tag === 'a') externalLinks.push(`${file} → ${short(value, 60)}`);
        else problems.push(`${file} 资源依赖外部网络 ${short(value, 60)}`);
        continue;
      }
      if (LOCAL_ABS.test(value) || FILE_URL.test(value)) continue; // 由 offline/no-absolute 报
      if (ref.attr === 'href' && ref.tag === 'a' && value === '') continue;
      const clean = decodeURI(value.split('#')[0].split('?')[0]);
      if (!clean) continue;
      const target = path.resolve(path.dirname(abs), clean);
      if (path.isAbsolute(clean) && !clean.startsWith('.')) continue;
      if (!fs.existsSync(target)) {
        problems.push(`${file} 引用的 ${ref.tag}[${ref.attr}]=${short(value, 60)} 在包内不存在`);
        continue;
      }
      const hash = value.includes('#') ? value.split('#')[1] : '';
      // '#view=book' 这类是页面自己的参数式 hash（目录/图纸直达），不是元素锚点，跳过 id 校验。
      const isParamHash = hash.includes('=') || hash.includes('&');
      if (hash && !isParamHash && exists(target) && target.endsWith('.html') && !idsOf(target).has(decodeURI(hash))) {
        problems.push(`${file} → ${short(value, 60)} 的目标页缺少锚点 #${hash}`);
      }
    }
    for (const ref of htmlCssRefs(html)) {
      if (!ref || NON_FETCHABLE.test(ref) || EXTERNAL_REF.test(ref) || LOCAL_ABS.test(ref) || FILE_URL.test(ref)) continue;
      const target = path.resolve(path.dirname(abs), decodeURI(ref.split('#')[0].split('?')[0]));
      if (!fs.existsSync(target)) problems.push(`${file} 的 CSS url(${short(ref, 50)}) 在包内不存在`);
    }
  }
  for (const css of ['style.css', 'photos.css']) {
    const abs = path.join(pkg, css);
    if (!exists(abs)) continue;
    for (const ref of cssRefs(readText(abs))) {
      if (!ref || NON_FETCHABLE.test(ref) || EXTERNAL_REF.test(ref) || LOCAL_ABS.test(ref) || FILE_URL.test(ref)) continue;
      const target = path.resolve(path.dirname(abs), decodeURI(ref.split('#')[0].split('?')[0]));
      if (!fs.existsSync(target)) problems.push(`${css} 的 url(${short(ref, 50)}) 在包内不存在`);
    }
  }
  for (const ext of externalLinks) report.warn(`外部超链接（非资源依赖）：${ext}`);
  verdict(report, 'pages/links', problems, 'HTML/CSS 本地资源与内部链接全部可解析，锚点存在');
}

function normalizeTarget(fromDir, pkgDir, href) {
  const clean = href.split('#')[0].split('?')[0];
  if (!clean) return null;
  const abs = path.resolve(fromDir, decodeURI(clean));
  return rel(pkgDir, abs);
}

const DRAFT_WORDS = /初稿|草稿|自动|基线|原始照片|draft|baseline|auto|raw/i;
const REFINED_DRAFT_WORDS = /初稿|草稿|draft|baseline/i;
const REFINED_WORDS = /示例|样例|精修|整理|人工|sample|refined|curated/i;

/** 首页所有关键入口：三套模型、三份 PDF、照片引导、自动初稿，且标签明确区分。 */
function checkHomeEntries(pkg, report) {
  const indexFile = path.join(pkg, 'index.html');
  if (!exists(indexFile)) { report.fail('home/entries', 'index.html 不存在'); report.fail('home/labels', 'index.html 不存在'); return; }
  const html = readText(indexFile);
  const fromDir = path.dirname(indexFile);
  const anchorsList = anchors(html);
  const byTarget = new Map();
  for (const a of anchorsList) {
    const target = normalizeTarget(fromDir, pkg, a.href);
    if (!target) continue;
    if (!byTarget.has(target)) byTarget.set(target, []);
    byTarget.get(target).push(a);
  }
  const required = [
    ...MODELS.map((m) => ({target: `models/${m.id}.html`, what: `${m.name}模型页`})),
    ...MODELS.map((m) => ({target: `manuals/${m.id}.pdf`, what: `${m.name} PDF`})),
    {target: 'photos.html', what: '照片引导页'},
    {target: `models/${DRAFT.id}.html`, what: '灯笼自动初稿页'},
  ];
  const problems = [];
  for (const item of required) {
    const list = byTarget.get(item.target) || [];
    const visible = list.filter((a) => !a.hidden && a.label.trim().length > 0);
    if (!visible.length) problems.push(`首页缺少可见入口：${item.what}（./${item.target}）`);
  }
  verdict(report, 'home/entries', problems, `首页可见链接覆盖 3 套模型、3 份 PDF、照片引导与自动初稿（共 ${required.length} 个入口）`);

  // 标签：初稿必须自证是初稿；精修示例不得被标成初稿，两者文案不同。
  const labelProblems = [];
  const draftAnchors = (byTarget.get(`models/${DRAFT.id}.html`) || []).filter((a) => !a.hidden);
  const refinedAnchors = (byTarget.get(`models/${DRAFT.refined}.html`) || []).filter((a) => !a.hidden);
  if (!draftAnchors.some((a) => DRAFT_WORDS.test(a.label))) labelProblems.push('初稿入口文案没有“初稿/自动/草稿”等明确标识');
  if (refinedAnchors.some((a) => REFINED_DRAFT_WORDS.test(a.label))) labelProblems.push('精修示例入口文案含“初稿/草稿”字样，混淆了示例与自动初稿');
  // 精修示例的“示例”身份可以写在链接文字里，也可以写在所在区块（如「示例」「对照」小节）的语境里。
  const contextOf = (pos) => htmlToText(html.slice(Math.max(0, pos - 4000), Math.min(html.length, pos + 1200)));
  if (!refinedAnchors.some((a) => REFINED_WORDS.test(a.label) || REFINED_WORDS.test(contextOf(a.at ?? 0)))) {
    labelProblems.push('精修示例入口既无“示例/精修/样例”文案，也不在示例语境区块内，无法区分示例与自动初稿');
  }
  const draftLabels = new Set(draftAnchors.map((a) => short(a.label, 40)));
  const refinedLabels = new Set(refinedAnchors.map((a) => short(a.label, 40)));
  if (draftLabels.size && refinedLabels.size && [...draftLabels].some((l) => refinedLabels.has(l))) labelProblems.push('初稿与精修示例的入口文案完全相同，页面上无法区分');
  // 模型页是 CLI 单文件工作台，初稿标识以首页文案为准；页内文案只做提示（不误伤模板页）。
  const draftPage = path.join(pkg, 'models', `${DRAFT.id}.html`);
  if (exists(draftPage) && !DRAFT_WORDS.test(htmlToText(readText(draftPage).slice(0, 400000)))) {
    report.warn(`models/${DRAFT.id}.html 页内未见“初稿/自动/草稿”标识，确认首页标签足以区分（契约要求区分在首页）`);
  }
  verdict(report, 'home/labels', labelProblems, '首页明确区分“示例（精修）”与“自动初稿”，文案不同');

  // 小屋门框精细碰撞未完全验证的提醒（文案脆性高，只做提示）
  const cottagePage = path.join(pkg, 'models', 'cottage.html');
  // 模型页是单文件工作台（可达 10MB），只取前 400KB 文案区域判断，避免整包文本化。
  const cottageWarnTargets = [html, exists(cottagePage) ? readText(cottagePage).slice(0, 400000) : ''];
  const hasDoorNote = cottageWarnTargets.some((text) => {
    const flat = htmlToText(text);
    const idx = flat.indexOf('门框');
    if (idx < 0) return false;
    const window = flat.slice(Math.max(0, idx - 80), idx + 120);
    return /未.*(?:验证|确认)|尚(?:未|待)|提醒|注意|需留意|待验证/.test(window);
  });
  if (!hasDoorNote) report.warn('未在首页/小屋模型页发现“门框精细碰撞未完全验证”提醒（契约要求真实告知）');
}

function checkImages(pkg, report) {
  const pngProblems = [];
  for (const spec of IMAGE_PNGS) {
    const abs = path.join(pkg, spec.file);
    if (!exists(abs)) { pngProblems.push(`${spec.file} 不存在`); continue; }
    let info;
    try { info = pngInfo(fs.readFileSync(abs)); } catch (e) { pngProblems.push(`${spec.file} 读取失败：${e.message}`); continue; }
    if (!info.ok) { pngProblems.push(`${spec.file}：${info.reason}`); continue; }
    if (info.width !== spec.width || info.height !== spec.height) {
      pngProblems.push(`${spec.file} 实际 ${info.width}×${info.height}，要求 ${spec.width}×${spec.height}`);
    }
    if (info.crcErrors) pngProblems.push(`${spec.file} 有 ${info.crcErrors} 个 chunk CRC 校验失败（文件已损坏）`);
    const hasAlpha = info.colorType === 6 || info.colorType === 4 || (info.colorType === 3 && info.hasTRNS);
    if (!hasAlpha) pngProblems.push(`${spec.file} 无 alpha 通道（colorType=${info.colorType}），不是透明底`);
    if (spec.requireTransparentPixels && hasAlpha) {
      if (typeof info.transparentPixels === 'number' && info.transparentPixels === 0) {
        pngProblems.push(`${spec.file} 有 alpha 通道但没有任何透明像素（底色不是透明）`);
      } else if (typeof info.transparentPixels !== 'number') {
        pngProblems.push(`${spec.file} 像素层无法校验透明底（${info.note || '未知格式'}）`);
      }
    }
  }
  verdict(report, 'images/png', pngProblems, `PNG 均为真实 ${IMAGE_PNGS[0].width}×${IMAGE_PNGS[0].height} 透明底（IDAT 解压 + 逐像素透明校验通过）`);

  const jpgProblems = [];
  const jpg = path.join(pkg, PHOTO_JPG);
  if (!exists(jpg)) jpgProblems.push(`${PHOTO_JPG} 不存在`);
  else {
    const info = jpegInfo(fs.readFileSync(jpg));
    if (!info.ok) jpgProblems.push(`${PHOTO_JPG}：${info.reason}`);
    else {
      const disp = displayDims(info);
      if (disp.height <= disp.width) {
        jpgProblems.push(`${PHOTO_JPG} 显示方向 ${disp.width}×${disp.height} 不是竖直（EXIF orientation=${info.orientation}）`);
      }
      if (Math.min(info.width, info.height) < 300) jpgProblems.push(`${PHOTO_JPG} 尺寸 ${info.width}×${info.height} 太小，不像真实照片`);
      if (sizeOf(jpg) < 10 * 1024) jpgProblems.push(`${PHOTO_JPG} 仅 ${sizeOf(jpg)} 字节，不像真实照片`);
    }
  }
  verdict(report, 'images/jpg', jpgProblems, '灯笼照片为真实 JPEG 且按竖直方向显示');
}

async function loadPdfjs() {
  if (!fs.existsSync(PDFJS_ENTRY)) return {error: `缺少 ${rel(ROOT, PDFJS_ENTRY)}，无法验证 PDF 是否真可读取`};
  try {
    const pdfjs = await import(pathToFileURL(PDFJS_ENTRY).href);
    return {pdfjs};
  } catch (e) {
    return {error: `pdfjs-dist 加载失败：${e.message}`};
  }
}

/** PDF 必须真的能打开（pdfjs 解析 + 每页有绘制内容），且为 A4 横版。 */
/**
 * PDF 体检：pdfjs 真解析 → 可读性、A4 横版，并把**语义内容**（正文、注释、文档信息、
 * XMP 元数据、附件）交给隐私检查。原始字节一律不扫：PDF 主体是压缩流，裸跑正则会
 * 把压缩数据里偶然出现的 ASCII 片段（实测 l@u.tt）当成邮箱。
 *
 * @returns {Promise<{semantic: Array<{file: string, parts: Array<{where: string, text: string}>}>}>}
 */
async function checkPdfs(pkg, report) {
  const semantic = [];
  const {pdfjs, error} = await loadPdfjs();
  if (error) {
    report.fail('pdf/readable', error);
    report.fail('pdf/a4-landscape', 'PDF 无法解析，横版尺寸一并无法验证');
    report.warn('缺少 pdfjs，PDF 的语义隐私检查未执行（发布包 PDF 未被核对）');
    return {semantic};
  }
  const unreadable = [];
  const notLandscape = [];
  for (const m of MODELS) {
    const file = `manuals/${m.id}.pdf`;
    const abs = path.join(pkg, file);
    if (!exists(abs)) { unreadable.push(`${file} 不存在`); notLandscape.push(`${file} 不存在`); continue; }
    let doc = null;
    const parts = [];
    try {
      doc = await pdfjs.getDocument({data: new Uint8Array(fs.readFileSync(abs)), disableFontFace: true, verbosity: 0}).promise;
      if (!(doc.numPages >= 1)) {
        unreadable.push(`${file} 页数 ${doc.numPages}`);
        notLandscape.push(`${file} 没有页面，尺寸无法验证`);
        continue;
      }
      let drawn = 0;
      for (let i = 1; i <= doc.numPages; i++) {
        const page = await doc.getPage(i);
        const ops = await page.getOperatorList();
        if (ops.fnArray.length > 0) drawn++;
        const viewport = page.getViewport({scale: 1});
        const box = page.view || [];
        const boxLandscape = Array.isArray(box) && box.length === 4
          ? Math.abs(box[2] - box[0]) > Math.abs(box[3] - box[1])
          : viewport.width > viewport.height;
        const rotated = page.rotate === 90 || page.rotate === 270;
        const landscape = boxLandscape || rotated;
        const w = Math.max(viewport.width, viewport.height);
        const h = Math.min(viewport.width, viewport.height);
        const a4 = Math.abs(w - A4.height) <= A4_TOLERANCE && Math.abs(h - A4.width) <= A4_TOLERANCE;
        if (!landscape || !a4) {
          notLandscape.push(`${file} 第 ${i} 页 ${viewport.width.toFixed(1)}×${viewport.height.toFixed(1)}pt${landscape ? '' : '（纵向）'}${a4 ? '' : '（非 A4）'}`);
        }

        // 正文：包含不可见渲染（Tr 3）、白色字、被遮住的字——只要真被画出来就算正文。
        const text = await page.getTextContent().catch(() => ({items: []}));
        const pageText = text.items.map((it) => it.str || '').join(' ').trim();
        if (pageText) parts.push({where: `第 ${i} 页正文`, text: pageText});
        // 注释/链接/表单域：不在正文里，但同样是真实可读的个人数据载体。
        const anns = await page.getAnnotations().catch(() => []);
        const annText = anns.map((a) => [a.contents, a.contentsObj?.str, a.url, a.unsafeUrl, a.alt, a.title, a.subject, a.fieldName, a.fieldValue]
          .filter((v) => typeof v === 'string' && v.trim()).join(' ')).filter(Boolean).join(' ');
        if (annText) parts.push({where: `第 ${i} 页注释/链接/表单`, text: annText});
      }
      if (drawn === 0) unreadable.push(`${file} 所有页面都没有可绘制内容（空 PDF）`);

      // 文档信息（Title/Author/Creator/Producer…）与 XMP：隐藏个人数据的高频藏身处。
      const meta = await doc.getMetadata().catch(() => null);
      const infoText = meta && meta.info
        ? Object.entries(meta.info).filter(([, v]) => typeof v === 'string' && v.trim()).map(([k, v]) => `${k}=${v}`).join(' ')
        : '';
      if (infoText) parts.push({where: '文档信息', text: infoText});
      const xmpParts = [];
      if (meta && meta.metadata) {
        try {
          for (const [k, v] of meta.metadata) if (typeof v === 'string' && v.trim()) xmpParts.push(`${k}=${v}`);
        } catch { /* 迭代失败则退回原始 XMP */ }
        try {
          const raw = meta.metadata.getRaw ? meta.metadata.getRaw() : null;
          if (raw && raw.length) xmpParts.push(Buffer.from(raw).toString('utf8'));
        } catch { /* ignore */ }
      }
      const xmpText = xmpParts.join(' ').trim();
      if (xmpText) parts.push({where: 'XMP 元数据', text: xmpText});

      // 附件：真实数据载体之一。注意 pdfjs 6 的 Node legacy 构建里 getAttachments() 常返回空 Map，
      // 所以这里尽力而为（有就扫，名字与内容都取）；正文/注释/文档信息/XMP 才是常规覆盖路径。
      const attach = await doc.getAttachments().catch(() => null);
      for (const name of Object.keys(attach || {})) {
        let body = '';
        try {
          const content = await doc.getAttachmentContent(name);
          if (content) body = Buffer.from(content).toString('utf8');
        } catch { /* 取不到内容就只扫文件名 */ }
        parts.push({where: `附件 ${name}`, text: `${name} ${body}`});
      }
    } catch (e) {
      unreadable.push(`${file} 无法由 pdfjs 打开：${short(e.message, 100)}`);
      notLandscape.push(`${file} 无法解析，尺寸无法验证`);
    } finally {
      if (doc && typeof doc.destroy === 'function') { try { await doc.destroy(); } catch { /* ignore */ } }
    }
    semantic.push({file, parts});
  }
  verdict(report, 'pdf/readable', unreadable, '三份 PDF 均可由 pdfjs 真实解析，页数≥1 且每页有内容');
  verdict(report, 'pdf/a4-landscape', notLandscape, '三份 PDF 每页均为 A4 横版（841.89×595.28pt）');
  return {semantic};
}

/** 离线：无网络依赖、无根绝对路径、无 file:// 绝对路径、无巨型首屏脚本。 */
function checkOffline(pkg, report) {
  const network = [];
  const absolute = [];
  const heavy = [];
  for (const file of requiredFiles().filter((f) => f.endsWith('.html') || f.endsWith('.css'))) {
    const abs = path.join(pkg, file);
    if (!exists(abs)) continue;
    const text = readText(abs);
    const isCss = file.endsWith('.css');
    const refs = [...htmlRefs(text), ...(isCss ? cssRefs(text) : htmlCssRefs(text)).map((value) => ({tag: 'css', attr: 'url', value}))];
    for (const ref of refs) {
      const value = ref.value;
      if (!value || NON_FETCHABLE.test(value)) continue;
      if (EXTERNAL_REF.test(value)) {
        // 资源依赖（script/link/img/font…）= 失败；纯 <a href> 外链只作提示（页面仍可离线打开）。
        if (!(ref.tag === 'a' && ref.attr === 'href')) network.push(`${file} 依赖外部资源 ${short(value, 70)}`);
        continue;
      }
      if (FILE_URL.test(value)) absolute.push(`${file} 使用 file:// 绝对路径 ${short(value, 70)}`);
      else if (LOCAL_ABS.test(value)) absolute.push(`${file} 使用绝对路径 ${short(value, 70)}`);
      else if (value.startsWith('/')) absolute.push(`${file} 使用根绝对路径 ${short(value, 70)}（子路径托管/双击打开会失效）`);
    }
    if (/<base\b[^>]*href\s*=\s*"(?:\/|https?:|file:)/i.test(text)) absolute.push(`${file} 的 <base> 指向绝对地址`);
    if (file.includes('/') && /(?:src|href)\s*=\s*"\/(?!\/)/i.test(text)) absolute.push(`${file} 含根绝对链接 "/…"`);
  }
  for (const file of ['index.html', 'photos.html']) {
    const abs = path.join(pkg, file);
    if (!exists(abs)) continue;
    const size = sizeOf(abs);
    if (size > 512 * 1024) heavy.push(`${file} 本体 ${(size / 1024 / 1024).toFixed(2)}MB，首屏过重（viewer 应留到点击后）`);
    const html = readText(abs);
    for (const ref of htmlRefs(html)) {
      if (ref.tag !== 'script' || !ref.value || EXTERNAL_REF.test(ref.value)) continue;
      const target = path.resolve(path.dirname(abs), decodeURI(ref.value.split(/[?#]/)[0]));
      const s = sizeOf(target);
      if (s > 1024 * 1024) heavy.push(`${file} 首屏脚本 ${ref.value} 达 ${(s / 1024 / 1024).toFixed(2)}MB`);
      else if (s > 256 * 1024) report.warn(`${file} 首屏脚本 ${ref.value} 为 ${(s / 1024).toFixed(0)}KB，偏大`);
    }
    if (/\bthree(?:\.module)?(?:\.min)?\.js\b/i.test(html) && !/<script\b[^>]*type\s*=\s*"module"/i.test(html)) {
      report.warn(`${file} 文本提到 three 脚本，确认没有在首屏加载巨型 viewer`);
    }
  }
  verdict(report, 'offline/no-network', network, '无 CDN/外部字体/网络依赖');
  verdict(report, 'offline/no-absolute', absolute, '无根绝对路径或 file:// 绝对路径（子路径托管与双击打开均可）');
  verdict(report, 'offline/no-heavy-initial', heavy, '首页/照片页首屏不加载巨型 viewer');
}

const LOCAL_PATH_PATTERNS = [
  {re: /[A-Za-z]:[\\/](?:Users|Documents|Project|Program|Windows|dev|src)[\\/]/gi, what: 'Windows 绝对路径'},
  {re: /\/Users\/[A-Za-z0-9._-]+/g, what: 'macOS 用户目录'},
  {re: /\/home\/[A-Za-z0-9._-]+/g, what: 'Linux 用户目录'},
  {re: /file:\/\/\//gi, what: 'file:// 绝对地址'},
  {re: /\/workspace\//g, what: '容器内绝对路径'},
  {re: /Administrator[\\/]/g, what: '本机账户路径'},
];
const EMAIL_SAFE = /@(?:example\.(?:com|org|net)|brickkit\.(?:dev|example))\b/i;

/**
 * 有界、线性地找邮箱：先定位 '@'，再在两侧固定窗口内校验字符集。
 * 直接对整段文本跑 `[A-Za-z0-9._%+-]+@…` 会在 minified 10MB 单文件上回溯到秒级。
 */
function findEmails(text) {
  const local = /[A-Za-z0-9._%+-]/;
  const alphaNum = /[A-Za-z0-9]/;
  const found = [];
  let at = text.indexOf('@');
  while (at >= 0) {
    let start = at - 1;
    while (start >= 0 && at - start <= 64 && local.test(text[start])) start--;
    start++;
    let end = at + 1;
    while (end < text.length && end - at <= 255 && /[A-Za-z0-9.-]/.test(text[end])) end++;
    const localPart = text.slice(start, at);
    const domain = text.slice(at + 1, end).replace(/\.+$/, '');
    const labels = domain.split('.');
    if (localPart && labels.length >= 2 && labels.every((l) => l && !l.startsWith('-') && !l.endsWith('-'))
      && alphaNum.test(labels[labels.length - 1]) && /^[A-Za-z]{2,}$/.test(labels[labels.length - 1])) {
      found.push(`${localPart}@${domain}`);
    }
    at = text.indexOf('@', at + 1);
  }
  return found;
}

const PHONE_RX = /(?<![0-9A-Za-z_])1[3-9]\d{9}(?![0-9A-Za-z_])/g;

/**
 * 只抹掉「明确的着色器 PI 常量」这一种自证无害的数字串：
 *   #define PI 3.14159265359 / PI = 3.141592653589793 / const PI32 3.14159…
 * 抹掉的是该字面量里的数字，其他 11 位数字串照常检查；规则刻意写窄（必须 PI 名称紧邻小数）。
 */
const PI_LITERAL = /(?:#\s*define\s+PI(?:32)?|\bPI(?:32)?\b|\bM_PI\b)\s*(?:[=:]|\s)\s*([0-9]?\.\d{5,})/g;

export function stripShaderPiConstants(text) {
  return text.replace(PI_LITERAL, (match, literal) => match.replace(literal, ' '.repeat(literal.length)));
}

/** 一段语义文本里的本地路径 / 邮箱 / 手机号。 */
function inspectText(rawLabel, text, {shaderConstants = true} = {}) {
  const label = rawLabel;
  const leaks = [];
  const personal = [];
  const join = (verb) => (label.endsWith('）') ? `${label}${verb}` : `${label} ${verb}`);
  for (const {re, what} of LOCAL_PATH_PATTERNS) {
    re.lastIndex = 0;
    const m = re.exec(text);
    if (m) leaks.push(`${join('含')}${what} ${short(m[0], 60)}`);
  }
  for (const mail of findEmails(text)) {
    if (EMAIL_SAFE.test(mail)) continue;
    personal.push(`${join('含')}邮箱 ${short(mail, 50)}`);
  }
  const phoneText = shaderConstants ? stripShaderPiConstants(text) : text;
  const phoneHits = phoneText.match(PHONE_RX) || [];
  for (const phone of phoneHits) {
    personal.push(`${join('含')}疑似手机号 ${phone.slice(0, 3)}****${phone.slice(-2)}`);
  }
  const ignoredPi = shaderConstants ? (text.match(PHONE_RX) || []).length - phoneHits.length : 0;
  return {leaks, personal, ignoredPi, phoneHits};
}

/**
 * 隐私检查：文本/图片按内容扫；PDF 只扫 pdfjs 的**语义内容**（正文、注释、文档信息、
 * XMP、附件），绝不扫压缩流原始字节。
 */
function checkPrivacy(pkg, report, pdfSemantic = []) {
  const leakProblems = [];
  const personalProblems = [];
  const warnings = [];
  const collect = (label, text, opts) => {
    const {leaks, personal} = inspectText(label, text, opts);
    leakProblems.push(...leaks);
    personalProblems.push(...personal);
  };
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(abs); continue; }
      if (!entry.isFile()) continue;
      const file = rel(pkg, abs);
      const ext = path.extname(entry.name).toLowerCase();
      if (ext === '.pdf') continue; // 交给下面的 PDF 语义扫描
      const buf = fs.readFileSync(abs);
      const isText = TEXT_EXT.has(ext);
      const text = isText ? buf.toString('utf8') : buf.toString('latin1');
      // HTML 只在可见文本里判手机号失败；脚本/数据区命中的告警。
      const isHtml = isText && (ext === '.html' || ext === '.htm');
      const visible = isHtml ? stripScriptStyleBodies(text) : text;
      collect(file, visible);
      if (isHtml) {
        // 脚本/数据区的 11 位数字串：PI 常量自证无害（静默忽略），其余保留为人工确认提示。
        const raw = inspectText(file, text);
        const unexplained = raw.phoneHits.length - inspectText(file, visible).phoneHits.length;
        if (unexplained > 0) {
          warnings.push(`${file} 的脚本/数据区另有 ${unexplained} 处 11 位数字串（不是 PI 常量，需人工确认）`);
        }
      }
    }
  };
  walk(pkg);
  for (const {file, parts} of pdfSemantic) {
    for (const part of parts) collect(`${file}（${part.where}）`, part.text, {shaderConstants: false});
  }
  for (const w of warnings) report.warn(w);
  verdict(report, 'privacy/no-local-paths', leakProblems, '未泄露本地绝对路径（PDF 按语义内容核对）');
  verdict(report, 'privacy/no-personal-data', personalProblems, '未含邮箱/手机号等个人数据（PDF 按语义内容核对）');
}

/**
 * 严格模式附加检查：来源/完整性核验（\`tools/beta-integrity.mjs\`）。
 * 只读、不改包；结果并入同一份 Report，并打上 verify 标记便于区分来源。
 */
async function verifySourcesFor(pkg, report, {root = ROOT} = {}) {
  let mod;
  try {
    mod = await import(BETA_INTEGRITY_MODULE);
  } catch (e) {
    report.fail('verify/available', `无法加载严格核验模块 ${BETA_INTEGRITY_MODULE}：${short(e.message, 160)}`);
    return;
  }
  let summary;
  try {
    summary = await mod.verifyBetaSources({dir: pkg, root});
  } catch (e) {
    report.fail('verify/available', `严格核验异常：${short(e.stack || e.message, 240)}`);
    return;
  }
  for (const c of summary.checks) report.record(c.id, c.status, c.detail, {verify: true});
}

/** 静态全套检查（不启动浏览器）。 */
export async function checkBeta(dir, {browser = false, verifySources = false, log = () => {}, root = ROOT} = {}) {
  const pkg = path.resolve(root, dir);
  const displayDir = safeDisplayDir(pkg);
  const report = new Report(displayDir);
  if (!fs.existsSync(pkg) || !fs.statSync(pkg).isDirectory()) {
    report.fail('files/required', `发布包目录不存在：${displayDir}（先运行 node tools/build-beta.mjs）`);
    return report.summary();
  }
  const started = Date.now();
  checkRequiredFiles(pkg, report);
  checkEditableModels(pkg, report);
  checkDraft(pkg, report);
  checkModelPages(pkg, report);
  checkRootPages(pkg, report);
  checkNoModuleFetch(pkg, report);
  checkLinks(pkg, report);
  checkHomeEntries(pkg, report);
  checkImages(pkg, report);
  log('静态检查完成，开始解析 PDF…');
  const pdf = await checkPdfs(pkg, report);
  checkOffline(pkg, report);
  checkPrivacy(pkg, report, pdf.semantic);
  if (verifySources) {
    log('严格模式：按当前源码重算来源指纹与交付文件 sha256（自洽性校验，不改包）…');
    await verifySourcesFor(pkg, report, {root});
  }
  if (browser) {
    log('开始 --browser 实测…');
    await runBrowserChecks(pkg, report);
  }
  report.durationMs = Date.now() - started;
  return report.summary();
}

// ────────────────────────────── --browser ──────────────────────────────

const SIX_PHOTO_FILES = ['front', 'back', 'left', 'right', 'top', 'bottom'];

function makePhotoSet(dir) {
  // 纯 Node 合成 6 张真实可解码 PNG（不依赖任何图像库），供照片页本地选图。
  const make = (w, h, tint) => {
    const channels = 4;
    const raw = Buffer.alloc(h * (1 + w * channels));
    for (let y = 0; y < h; y++) {
      const off = y * (1 + w * channels);
      raw[off] = 0;
      for (let x = 0; x < w; x++) {
        const p = off + 1 + x * channels;
        raw[p] = tint; raw[p + 1] = (x * 3) & 0xff; raw[p + 2] = (y * 5) & 0xff; raw[p + 3] = 255;
      }
    }
    const chunk = (type, data) => {
      const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
      const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
      const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
      return Buffer.concat([len, body, crc]);
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
    return Buffer.concat([
      PNG_SIG, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
    ]);
  };
  fs.mkdirSync(dir, {recursive: true});
  return SIX_PHOTO_FILES.map((name, i) => {
    const file = path.join(dir, `${name}.png`);
    fs.writeFileSync(file, make(600 + i * 20, 480 + i * 10, 40 + i * 30));
    return file;
  });
}

/**
 * 解析可用 Chromium：CHROMIUM_PATH → 系统 Chrome/Edge（多平台常见安装位）→ playwright 自带。
 * 只写系统级安装路径，不含任何用户名/个人目录；找不到返回 undefined 交给 playwright 自己报错。
 */
const CHROMIUM_CANDIDATES = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
];

export function resolveChromium(chromium) {
  const fromEnv = process.env.CHROMIUM_PATH;
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  const found = CHROMIUM_CANDIDATES.find((p) => fs.existsSync(p));
  if (found) return found;
  try { // playwright 自带 chromium：仅当可执行文件真实存在才用
    const p = chromium.executablePath();
    if (p && fs.existsSync(p)) return p;
  } catch { /* playwright 未安装浏览器 */ }
  return undefined;
}

/**
 * 浏览器实测。浏览器缺失/启动失败一律记为 fail（不得当作通过）。
 * 每个子检查独立记录：pass/fail/skip（skip 只用于契约未强制的可选 UI，如首页切换控件）。
 */
export async function runBrowserChecks(pkg, report, {timeout = 120000} = {}) {
  const index = path.join(pkg, 'index.html');
  const photos = path.join(pkg, 'photos.html');
  if (!exists(index)) {
    report.fail('browser/available', 'index.html 不存在，--browser 无法实测');
    return report.summary();
  }
  if (process.env.BETA_CHECK_FORCE_NO_BROWSER === '1') {
    report.fail('browser/available', '无可用浏览器（BETA_CHECK_FORCE_NO_BROWSER=1）：--browser 模式不得当作通过');
    return report.summary();
  }
  let chromium;
  try {
    ({chromium} = await import('playwright'));
  } catch (e) {
    report.fail('browser/available', `无法加载 playwright：${short(e.message, 120)}（缺浏览器不得当作通过）`);
    return report.summary();
  }
  let browser;
  try {
    // 与 src/core/diff/render-session.js 同一套解析：CHROMIUM_PATH → 本机 Chrome/Edge → playwright 自带。
    // 不写死用户目录；不带 --allow-file-access-from-files，普通浏览器双击 file:// 就能跑。
    browser = await chromium.launch({
      headless: true,
      executablePath: resolveChromium(chromium),
      args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
    });
  } catch (e) {
    report.fail('browser/available', `Chromium 启动失败：${short(e.message, 160)}（可用 CHROMIUM_PATH 指定本机浏览器；缺浏览器不得当作通过）`);
    return report.summary();
  }
  const tempDirs = [];
  try {
    report.pass('browser/available', 'Chromium 无头模式可用');
    const context = await browser.newContext({acceptDownloads: true, viewport: {width: 1280, height: 900}});
    const page = await context.newPage();
    page.setDefaultTimeout(timeout);
    const errors = [];
    const net = [];
    page.on('pageerror', (e) => errors.push(`pageerror: ${short(e.message, 120)}`));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${short(m.text(), 120)}`); });
    page.on('request', (req) => {
      const url = req.url();
      if (!/^(?:file|data|blob|about):/i.test(url)) net.push(url);
    });
    const failedLoads = [];
    page.on('requestfailed', (req) => {
      const url = req.url();
      if (!/^file:/i.test(url)) return;
      // 常见噪声：页面主动探测的可选资源缺失不算失败，只记真实资源（脚本/样式/图片）。
      failedLoads.push(`${url.split('/').pop()}（${req.failure()?.errorText || '加载失败'}）`);
    });
    const indexUrl = pathToFileURL(index).href;

    // 1) 首页加载：无脚本错误、无网络、样式生效、关键入口真实可见
    await page.goto(indexUrl, {waitUntil: 'load'});
    await page.waitForTimeout(200);
    const styleSheets = await page.evaluate(() => document.styleSheets.length);
    const loadProblems = [];
    if (net.length) loadProblems.push(`首页发起网络请求：${net.slice(0, 3).join('、')}`);
    if (errors.length) loadProblems.push(`首页报错：${errors.slice(0, 3).join(' | ')}`);
    if (!styleSheets) loadProblems.push('首页没有生效的样式表');
    if (failedLoads.length) loadProblems.push(`首页本地资源加载失败：${failedLoads.slice(0, 4).join('、')}`);
    verdict(report, 'browser/index-load', loadProblems, 'file:// 首页无网络请求、无脚本错误，样式表生效');

    const entries = await page.evaluate(() => [...document.querySelectorAll('a[href]')].map((a) => {
      const rect = a.getBoundingClientRect();
      const cs = getComputedStyle(a);
      const img = a.querySelector('img[alt]');
      return {
        href: a.getAttribute('href'),
        text: (a.textContent || '').trim(),
        label: [(a.textContent || '').trim(), a.getAttribute('aria-label') || '', img ? img.alt : ''].filter(Boolean).join(' '),
        visible: rect.width > 0 && rect.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none',
      };
    }));
    const abs = (href) => {
      try { return rel(pkg, path.resolve(path.dirname(index), decodeURI(href.split('#')[0].split('?')[0]))); } catch { return null; }
    };
    const need = ['models/cottage.html', 'models/lantern.html', 'models/mecha.html', `models/${DRAFT.id}.html`,
      'manuals/cottage.pdf', 'manuals/lantern.pdf', 'manuals/mecha.pdf', 'photos.html'];
    const problems = [];
    for (const target of need) {
      const hit = entries.filter((e) => e.visible && e.label.trim() && abs(e.href || '') === target);
      if (!hit.length) problems.push(`首页没有真实可见的入口 ${target}`);
    }
    const galleryAnchor = entries.find((e) => (e.href || '').includes('#gallery'));
    const compareAnchor = entries.find((e) => (e.href || '').includes('#compare'));
    for (const [name, anchor] of [['#gallery', galleryAnchor], ['#compare', compareAnchor]]) {
      if (!anchor) { problems.push(`首页缺少指向 ${name} 的导航入口`); continue; }
      await page.evaluate((href) => { location.hash = href.split('#')[1]; }, anchor.href);
      const hash = await page.evaluate(() => location.hash);
      if (!hash.includes(name.slice(1))) problems.push(`点击 ${name} 后地址未跳到 ${name}`);
      const target = await page.evaluate((id) => !!document.getElementById(id), name.slice(1));
      if (!target) problems.push(`页面缺少 ${name} 对应的元素`);
    }
    verdict(report, 'browser/index-entries', problems, '首页关键入口（模型/PDF/照片/初稿）真实可见，锚点可跳转');

    // 2) 首页视图切换：真实页面用单选组（首屏 整模/爆炸图、对照 初稿/精修/双图）。
    //    契约只强制可见链接，故“页面没有任何单选组”记 skip；只要存在就要求切换确实改变可见状态。
    const radioGroups = await page.evaluate(() => {
      const byName = new Map();
      for (const radio of document.querySelectorAll('input[type="radio"][name]')) {
        if (!byName.has(radio.name)) byName.set(radio.name, []);
        if (radio.id) byName.get(radio.name).push(radio.id);
      }
      return [...byName].filter(([, ids]) => ids.length >= 2).map(([name, ids]) => ({name, ids}));
    });
    if (!radioGroups.length) {
      report.skip('browser/index-switch', '首页没有模型/视图切换控件（契约只强制可见链接），切换行为未验证');
    } else {
      const switchProblems = [];
      let switchedGroups = 0;
      for (const group of radioGroups) {
        const fingerprints = new Set();
        for (const id of group.ids) {
          await page.evaluate((radioId) => {
            const el = document.getElementById(radioId);
            if (!el) return;
            el.checked = true;
            el.dispatchEvent(new Event('change', {bubbles: true}));
            el.dispatchEvent(new Event('input', {bubbles: true}));
          }, id);
          await page.waitForTimeout(80);
          const fp = await page.evaluate(() => {
            const root = document.querySelector('main') || document.body;
            const parts = [];
            for (const el of root.querySelectorAll('*')) {
              const cs = getComputedStyle(el);
              parts.push(cs.display === 'none' ? 'n' : cs.visibility === 'hidden' || Number(cs.opacity) === 0 ? 'h' : 'v');
            }
            return parts.join('') + '#' + (document.querySelector('main') || document.body).innerText.length;
          });
          fingerprints.add(fp);
        }
        if (fingerprints.size < 2) switchProblems.push(`单选组 ${group.name} 切换后页面可见状态没有变化`);
        else switchedGroups++;
      }
      verdict(report, 'browser/index-switch', switchProblems,
        `首页 ${radioGroups.length} 个单选组可切换且有可见状态变化（${switchedGroups} 组生效：${radioGroups.map((g) => g.name).join('、')}）`);
    }

    // 3) 图片真实解码：以文件头算出的尺寸为准，让 Chromium 真解码一遍（PNG 像素 / JPEG 数据）
    const decodeTargets = [];
    for (const spec of IMAGE_PNGS) {
      const abs = path.join(pkg, spec.file);
      if (!exists(abs)) continue;
      decodeTargets.push([pathToFileURL(abs).href, spec.width, spec.height]);
    }
    if (exists(path.join(pkg, PHOTO_JPG))) {
      const info = jpegInfo(fs.readFileSync(path.join(pkg, PHOTO_JPG)));
      if (info.ok) {
        const disp = displayDims(info);
        decodeTargets.push([pathToFileURL(path.join(pkg, PHOTO_JPG)).href, disp.width, disp.height]);
      }
    }
    const decodeProblems = await page.evaluate(async (targets) => {
      const problems = [];
      for (const [url, wantW, wantH] of targets) {
        const dims = await new Promise((resolve) => {
          const img = new Image();
          img.onload = () => resolve([img.naturalWidth, img.naturalHeight]);
          img.onerror = () => resolve([-1, -1]);
          img.src = url;
        });
        if (dims[0] < 0) problems.push(`${url.split('/').pop()} 浏览器无法解码（文件不是真实图像）`);
        else if (dims[0] !== wantW || dims[1] !== wantH) {
          problems.push(`${url.split('/').pop()} 解码尺寸 ${dims[0]}×${dims[1]} ≠ 头信息 ${wantW}×${wantH}`);
        }
      }
      return problems;
    }, decodeTargets);
    verdict(report, 'browser/images-decode', decodeProblems, `图片在 Chromium 中真实解码，尺寸与头信息一致（${decodeTargets.length} 张）`);

    // 4) 照片页：本机选 6 张 → 无网络 → 生成清单（真实字段）
    if (!exists(photos)) {
      report.fail('browser/photos-select', 'photos.html 不存在，照片引导无法实测');
      report.fail('browser/photos-no-network', 'photos.html 不存在，无法确认照片不出本机');
      report.fail('browser/photos-checklist', 'photos.html 不存在，清单无法实测');
    } else {
      const photoTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-beta-photos-'));
      tempDirs.push(photoTemp);
      const files = makePhotoSet(photoTemp);
      const names = files.map((f) => path.basename(f));
      const netBefore = net.length;
      await page.goto(pathToFileURL(photos).href, {waitUntil: 'load'});
      const inputs = page.locator('input[type="file"]');
      const inputCount = await inputs.count();
      if (!inputCount) {
        report.fail('browser/photos-select', 'photos.html 没有 <input type="file">，无法在本机选图');
        report.fail('browser/photos-no-network', '未选图，无法确认本地读取');
        report.fail('browser/photos-checklist', '未选图，无法生成清单');
      } else {
        // 六面各自一个输入框，或一个 multiple 输入框，两种实现都支持。
        if (inputCount >= 6) {
          for (let i = 0; i < 6; i++) await inputs.nth(i).setInputFiles(files[i]);
        } else {
          await inputs.first().setInputFiles(files);
        }

        const downloadSelector = 'a[download],button,[role="button"]';
        const downloadControl = async () => page.evaluate((sel) => {
          const el = [...document.querySelectorAll(sel)].find((e) => /清单|下载|导出|checklist|download/i.test(e.textContent || ''));
          if (!el) return null;
          return {id: el.id || null, disabled: !!el.disabled, text: (el.textContent || '').trim().slice(0, 40)};
        }, downloadSelector);

        let control = null;
        for (let waited = 0; waited < 30000; waited += 250) {
          control = await downloadControl();
          if (control && !control.disabled) break;
          await page.waitForTimeout(250);
        }

        const after = await page.evaluate(() => {
          const imgs = [...document.querySelectorAll('img')];
          const localPreviews = imgs.filter((i) => {
            const src = i.currentSrc || i.src || '';
            return (src.startsWith('blob:') || src.startsWith('data:')) && i.naturalWidth > 0;
          }).length;
          const text = document.body.innerText || '';
          const blocked = [...document.querySelectorAll('[role="status"],[aria-live],[class*="status"],[class*="note"]')]
            .map((e) => (e.textContent || '').trim())
            .filter((t) => t && t.length <= 180)
            .slice(-2).join(' | ');
          return {localPreviews, text, blocked};
        });
        const namedInText = names.filter((n) => after.text.includes(n)).length;
        const selectProblems = [];
        if (after.localPreviews < 6 && namedInText < 4) {
          selectProblems.push(`选 6 张后没有 6 个本地预览（解码成功的本地图片 ${after.localPreviews} 个、文件名出现 ${namedInText}/6）`);
        }
        const netProblems = net.length > netBefore
          ? [`选图期间发生网络请求：${net.slice(netBefore, netBefore + 3).join('、')}（照片不得上传）`]
          : [];
        verdict(report, 'browser/photos-select', selectProblems, '照片页在本机选 6 张合成图后出现 6 个本地预览');
        verdict(report, 'browser/photos-no-network', netProblems, '选图与检查全程没有任何网络请求（照片不出本机）');

        const downloadProblems = [];
        if (!control) {
          const rendered = await page.evaluate((list) => {
            const text = document.body.innerText || '';
            return list.filter((n) => text.includes(n)).length;
          }, names);
          if (rendered >= 6) report.skip('browser/photos-checklist', '页面只渲染清单、没有下载控件；已见 6 个文件名但未核对字段');
          else downloadProblems.push('照片页既没有“生成清单/下载”控件，也没有渲染 6 条清单');
        } else if (control.disabled) {
          downloadProblems.push(`6 张合法照片已就位，但“${control.text}”仍禁用${after.blocked ? `（页面提示：${short(after.blocked, 120)}）` : ''}`);
        } else {
          const [download] = await Promise.all([
            page.waitForEvent('download', {timeout: 15000}).catch(() => null),
            page.evaluate((sel) => {
              const el = [...document.querySelectorAll(sel)].find((e) => /清单|下载|导出|checklist|download/i.test(e.textContent || ''));
              if (el) el.click();
            }, downloadSelector),
          ]);
          if (!download) {
            downloadProblems.push('点击“生成并下载清单”后没有产生任何下载');
          } else {
            const saved = path.join(photoTemp, 'checklist.download');
            await download.saveAs(saved);
            const text = fs.readFileSync(saved, 'utf8');
            let parsed = null;
            try { parsed = JSON.parse(text); } catch { /* 非 JSON 清单 */ }
            if (parsed && typeof parsed === 'object') {
              const entries = Array.isArray(parsed) ? parsed : (parsed.photos || parsed.items || parsed.checklist || parsed.files || parsed.entries);
              if (!Array.isArray(entries)) {
                downloadProblems.push('清单里没有照片条目数组（photos/items）');
              } else {
                if (entries.length !== 6) downloadProblems.push(`清单 ${entries.length} 条，应为 6 条`);
                const realFields = (e) => Object.entries(e || {}).filter(([, v]) => (typeof v === 'string' ? v.trim() : v !== null && v !== undefined)).length;
                const real = entries.filter((e) => e && typeof e === 'object' && realFields(e) >= 2);
                if (real.length < 6) downloadProblems.push(`清单仅 ${real.length}/${entries.length} 条含 ≥2 个真实字段`);
                const listed = entries.map((e) => e && (e.file || e.name || '')).filter(Boolean);
                const missing = names.filter((n) => !listed.some((f) => String(f).endsWith(n)));
                if (missing.length) downloadProblems.push(`清单缺少所选照片：${missing.join('、')}`);
                const keys = new Set(entries.flatMap((e) => Object.keys(e || {})));
                if (![...keys].some((k) => /^(?:file|name)$/i.test(k))) downloadProblems.push('清单条目没有文件名/来源字段');
              }
              if (parsed.capture && typeof parsed.capture === 'object') {
                const filled = Object.values(parsed.capture).filter((v) => (typeof v === 'string' ? v.trim() : v !== null && v !== undefined && v !== '')).length;
                if (!filled) downloadProblems.push('清单 capture 字段全为空');
              }
            } else {
              const named = names.filter((n) => text.includes(n)).length;
              if (named < 6) downloadProblems.push(`清单内只出现 ${named}/6 个所选文件名（字段疑似不真实）`);
            }
          }
        }
        verdict(report, 'browser/photos-checklist', downloadProblems, '清单真实可下载，6 条记录带文件名/尺寸等真实字段');
      }
    }

    // 5) models/*.html#view=book 直达图纸预览
    const bookProblems = [];
    for (const id of ['lantern', 'cottage']) {
      const file = path.join(pkg, 'models', `${id}.html`);
      if (!exists(file)) { bookProblems.push(`models/${id}.html 不存在`); continue; }
      const bookPage = await context.newPage();
      bookPage.setDefaultTimeout(timeout);
      const pageErrors = [];
      bookPage.on('pageerror', (e) => pageErrors.push(short(e.message, 100)));
      try {
        await bookPage.goto(`${pathToFileURL(file).href}#view=book`, {waitUntil: 'load'});
        await bookPage.waitForFunction(() => {
          const imgs = [...document.querySelectorAll('#pages img, #book img, .book-page img')];
          return imgs.length > 0 && imgs.every((img) => img.complete && img.naturalWidth > 0);
        }, null, {timeout});
        const pages = await bookPage.evaluate(() => document.querySelectorAll('#pages img, #book img, .book-page img').length);
        if (!pages) bookProblems.push(`models/${id}.html#view=book 没有渲染任何图纸页`);
        if (pageErrors.length) bookProblems.push(`models/${id}.html 报错：${pageErrors.slice(0, 2).join(' | ')}`);
      } catch (e) {
        bookProblems.push(`models/${id}.html#view=book 未能直达图纸预览：${short(e.message, 120)}${pageErrors.length ? `；报错 ${pageErrors[0]}` : ''}`);
      } finally {
        await bookPage.close().catch(() => {});
      }
    }
    verdict(report, 'browser/model-book', bookProblems, '#view=book 可直达图纸预览且图纸真实渲染');
  } finally {
    await browser.close().catch(() => {});
    for (const dir of tempDirs) fs.rmSync(dir, {recursive: true, force: true});
  }
  return report.summary();
}

// ────────────────────────────── CLI ──────────────────────────────

export function parseArgs(argv) {
  const opts = {
    dir: path.join(ROOT, 'out/beta'), browser: false, json: false, quiet: false, timeout: 120000, help: false,
    verifySources: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dir') opts.dir = argv[++i];
    else if (arg.startsWith('--dir=')) opts.dir = arg.slice(6);
    else if (arg === '--browser') opts.browser = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--quiet') opts.quiet = true;
    else if (arg === '--verify-sources') opts.verifySources = true;
    else if (arg === '--timeout') opts.timeout = Number(argv[++i]);
    else if (arg.startsWith('--timeout=')) opts.timeout = Number(arg.slice(10));
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error(`未知参数：${arg}`);
  }
  if (!opts.dir) throw new Error('--dir 需要一个目录');
  if (!Number.isFinite(opts.timeout) || opts.timeout <= 0) throw new Error('--timeout 需要正数毫秒');
  return opts;
}

function printHuman(summary, {quiet, verifySources}) {
  const out = [];
  out.push(`Beta 离线包验收：${summary.dir}${verifySources ? '（含严格来源核验：自洽性校验，不证明真实性）' : ''}`);
  for (const c of summary.checks) {
    if (quiet && c.status === 'pass') continue;
    const tag = c.status === 'pass' ? 'PASS' : c.status === 'fail' ? 'FAIL' : 'SKIP';
    out.push(`[${tag}] ${c.id.padEnd(24)} ${c.detail}`);
  }
  for (const w of summary.warnings) out.push(`[WARN] ${w}`);
  const secs = summary.durationMs === null ? '' : `，耗时 ${(summary.durationMs / 1000).toFixed(1)}s`;
  out.push(`结果：${summary.ok ? 'PASS' : 'FAIL'}（通过 ${summary.counts.pass}、失败 ${summary.counts.fail}、跳过 ${summary.counts.skip}${secs}）`);
  console.log(out.join('\n'));
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`参数错误：${e.message}`);
    console.error('用法：node tools/check-beta.mjs [--dir out/beta] [--verify-sources] [--browser] [--json] [--quiet] [--timeout ms]');
    process.exit(2);
  }
  if (opts.help) {
    console.log(`用法：node tools/check-beta.mjs [--dir <发布包目录>] [--verify-sources] [--browser] [--json] [--quiet]

  默认验收 out/beta；只读，不修改发布包。
  --verify-sources  严格模式：按当前源码重算清单记录的来源指纹与交付文件 sha256，核对固定清单
                    完整性、候选版本（package.json）与页面源码一致性；这是自洽性校验，不证明真实
                    性；不重建、不改包，缺字段/错版/缺文件/篡改/源变更一律失败并给出相对路径诊断。
  --browser         追加 playwright 无头实测（file:// 首页/照片页/#view=book）；浏览器缺失即失败。`);
    return;
  }
  const log = opts.json || opts.quiet ? () => {} : (msg) => console.error(msg);
  const summary = await checkBeta(opts.dir, {browser: opts.browser, verifySources: opts.verifySources, log});
  if (opts.json) console.log(JSON.stringify(summary, null, 2));
  else printHuman(summary, opts);
  process.exit(summary.ok ? 0 : 1);
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().catch((e) => {
    console.error(`验收脚本异常：${e.stack || e.message}`);
    process.exit(1);
  });
}
