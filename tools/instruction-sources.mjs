#!/usr/bin/env node
/**
 * tools/instruction-sources.mjs — Phase 57A：官方说明书来源清单的离线核验工具
 *
 * 本工具只做离线核对，不含任何网络下载，也不访问任意用户 URL：
 *   · 校验清单格式（format/字段/官方 HTTPS 域名/禁止内嵌字节）；
 *   · 查重复文号、错摘要格式、非法页数/字节、造型歧义标记；
 *   · 若给出 --cache 目录，则对每个来源在 <cache>/<docNumber>.pdf 上实测
 *     sha256 / 字节 / 页数 / 封面套装号 / 文号出现，并与清单声明交叉核对；
 *   · 缓存缺失明确报告为 cache-miss（不是致命错，离线测试可只查格式）。
 *
 * 官方 PDF 与渲染图只存于本地 .tmp/p57-official/（按文号命名），不入库、不分发。
 * 资料只做开发参考，不用于真实盲测或复拼。
 *
 * 用法：
 *   node tools/instruction-sources.mjs [--fixture <json>] [--cache <dir>] \
 *        [--out <report.json>] [--pretty] [--quiet]
 *
 * 退出码：0 = 清单合法且（给 --cache 时）所有已缓存 PDF 均匹配；
 *         1 = 清单非法或已缓存 PDF 摘要/页数/封面不符；
 *         2 = 用法错误。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const FORMAT = 'brickkit-instruction-sources/1';
const DEFAULT_FIXTURE = path.join(ROOT, 'bench', 'fixtures', 'instruction-sources.v1.json');
const DEFAULT_CACHE = path.join(ROOT, '.tmp', 'p57-official');
const DEFAULT_OUT = path.join(ROOT, 'out', 'phase57', 'sources', 'cache-verification.json');
const OFFICIAL_HOSTS = ['lego.com', 'assets.prod.dbix.i.lego.com', 'imageresizer.prod.dbix.i.lego.com'];

/* ------------------------------------------------------------ 基础工具 */
export function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

/** 只接受官方 HTTPS 域名，拒绝任意用户 URL / 非 HTTPS。 */
export function isOfficialHttpsUrl(url) {
  try {
    const u = new URL(String(url));
    if (u.protocol !== 'https:') return false;
    return OFFICIAL_HOSTS.some((h) => u.hostname === h || u.hostname.endsWith('.' + h));
  } catch {
    return false;
  }
}

/** 检查对象里是否混入了疑似 PDF/图片字节（base64 大串、%PDF 魔数），清单必须纯元数据。 */
function containsEmbeddedBytes(value, depth = 0) {
  if (depth > 12 || value === null || value === undefined) return false;
  if (typeof value === 'string') {
    if (value.startsWith('%PDF-')) return true;
    if (value.length > 512 && /^[A-Za-z0-9+/=\r\n]+$/.test(value)) return true;
    return false;
  }
  if (Array.isArray(value)) return value.some((x) => containsEmbeddedBytes(x, depth + 1));
  if (typeof value === 'object') return Object.values(value).some((x) => containsEmbeddedBytes(x, depth + 1));
  return false;
}

/* ---------------------------------------------------------- 清单校验 */
/**
 * 离线校验清单结构。返回 { ok, errors, warnings }。
 * 覆盖：format、来源字段、官方 HTTPS、重复文号、错摘要格式、页数/字节、
 *       单册约束、内嵌字节、set 不与既有样本重复。
 */
export function validateFixture(fixture, { excludedSets = [] } = {}) {
  const errors = [];
  const warnings = [];
  const add = (code, msg) => errors.push({ code, msg });
  const warn = (code, msg) => warnings.push({ code, msg });

  if (!fixture || typeof fixture !== 'object' || Array.isArray(fixture)) {
    add('fixture-invalid', 'fixture 不是对象');
    return { ok: false, errors, warnings };
  }
  if (fixture.format !== FORMAT) {
    add('format-mismatch', `format 应为 ${FORMAT}，实际 ${JSON.stringify(fixture.format)}`);
  }
  const sources = fixture.sources;
  if (!Array.isArray(sources) || sources.length === 0) {
    add('sources-missing', 'sources 必须是非空数组');
    return { ok: false, errors, warnings };
  }

  const seenDoc = new Map();
  const seenSet = new Map();
  const seenId = new Map();
  sources.forEach((s, i) => {
    const tag = `sources[${i}]`;
    if (!s || typeof s !== 'object' || Array.isArray(s)) { add('source-invalid', `${tag} 不是对象`); return; }

    if (typeof s.id !== 'string' || !s.id.trim()) add('id-missing', `${tag} 缺 id`);
    else if (seenId.has(s.id)) add('id-duplicate', `${tag} id 重复：${s.id}`);
    else seenId.set(s.id, i);

    const set = s.set || {};
    const setNo = String(set.number || '');
    if (!/^[0-9A-Za-z-]{3,10}$/.test(setNo)) add('set-number-invalid', `${tag} set.number 非法：${JSON.stringify(set.number)}`);
    if (seenSet.has(setNo)) add('set-duplicate', `${tag} 套装号重复：${setNo}`);
    else seenSet.set(setNo, i);
    if (excludedSets.map(String).includes(setNo)) add('set-excluded', `${tag} 使用了仓库已有样本 ${setNo}`);
    if (!set.variant || typeof set.variant !== 'string') warn('variant-missing', `${tag} set.variant 缺失（造型歧义防误用标识）`);

    if (!isOfficialHttpsUrl(s.officialPage)) add('official-page-invalid', `${tag} officialPage 非官方 HTTPS：${JSON.stringify(s.officialPage)}`);
    if (!isOfficialHttpsUrl(s.pdfUrl)) add('pdf-url-invalid', `${tag} pdfUrl 非官方 HTTPS：${JSON.stringify(s.pdfUrl)}`);
    // pdfUrl 必须指向实际 PDF 链接（.pdf），且文号应与 URL 中的最后一段一致
    const doc = String(s.docNumber || '');
    if (!/^\d{6,8}$/.test(doc)) add('doc-number-invalid', `${tag} docNumber 非法：${JSON.stringify(s.docNumber)}`);
    else {
      if (seenDoc.has(doc)) add('doc-number-duplicate', `${tag} 文号重复：${doc}（与 sources[${seenDoc.get(doc)}] 冲突）`);
      else seenDoc.set(doc, i);
      const m = String(s.pdfUrl || '').match(/\/pdf\/[^/]+\/([^/?]+)\.pdf$/);
      if (!m) add('pdf-url-not-doc', `${tag} pdfUrl 不是 /pdf/<set>/<doc>.pdf 形式的实际链接`);
      else if (m[1] !== doc) add('pdf-url-doc-mismatch', `${tag} pdfUrl 文号 ${m[1]} ≠ docNumber ${doc}`);
    }

    if (!/^[0-9a-f]{64}$/.test(String(s.sha256 || ''))) add('sha256-invalid', `${tag} sha256 必须是 64 位小写十六进制`);
    if (!Number.isInteger(s.bytes) || s.bytes <= 0) add('bytes-invalid', `${tag} bytes 必须是正整数`);
    if (!Number.isInteger(s.pageCount) || s.pageCount < 1) add('page-count-invalid', `${tag} pageCount 必须是正整数`);

    const bk = s.booklet || {};
    if (bk.total !== 1 || bk.sequence !== '1/1' || bk.additional !== false) {
      warn('booklet-not-single', `${tag} 非单册（sequence=${JSON.stringify(bk.sequence)}, total=${JSON.stringify(bk.total)}, additional=${JSON.stringify(bk.additional)}）：多造型套装必须逐册核实`);
    }
    const cons = s.constraints || {};
    if (cons.multiModel === true) warn('multi-model', `${tag} 标为多造型：需逐册核实，不可按单册处理`);

    const steps = s.independentSteps || {};
    const range = steps.pdfPageRange;
    if (!Array.isArray(range) || range.length !== 2 || !range.every((x) => Number.isInteger(x) && x >= 1)) {
      add('step-range-invalid', `${tag} independentSteps.pdfPageRange 必须是 [起, 止] 正整数`);
    } else if (Number.isInteger(s.pageCount) && (range[0] < 1 || range[1] > s.pageCount || range[0] > range[1])) {
      add('step-range-out-of-range', `${tag} 步骤页区间 ${JSON.stringify(range)} 超出 pageCount=${s.pageCount}`);
    }
    for (const key of ['coverReading', 'completionDisplay']) {
      const rd = s[key] || {};
      if (!Number.isInteger(rd.pdfPage) || rd.pdfPage < 1) add(`${key}-page-invalid`, `${tag} ${key}.pdfPage 非法`);
      else if (Number.isInteger(s.pageCount) && rd.pdfPage > s.pageCount) add(`${key}-page-out-of-range`, `${tag} ${key}.pdfPage=${rd.pdfPage} 超出 pageCount=${s.pageCount}`);
      if (typeof rd.visual !== 'string' || !rd.visual.trim()) warn(`${key}-visual-missing`, `${tag} ${key}.visual 缺失（封面/完成图内容判读）`);
      if (typeof rd.method !== 'string' || !rd.method.trim()) warn(`${key}-method-missing`, `${tag} ${key}.method 缺失`);
      // 完成图页不能带编号步骤号（页码不是步骤号）；若声明了 stepNumber 必须是 null
      if (key === 'completionDisplay' && rd.stepNumber !== undefined && rd.stepNumber !== null) {
        warn('completion-has-step-number', `${tag} completionDisplay.stepNumber 应为 null（完成展示页无编号步骤号）`);
      }
    }
    const ref = s.referencePage || {};
    if (!Number.isInteger(ref.pdfPage) || ref.pdfPage < 1 || (Number.isInteger(s.pageCount) && ref.pdfPage > s.pageCount)) {
      add('reference-page-invalid', `${tag} referencePage.pdfPage 非法或越界`);
    }

    if (containsEmbeddedBytes(s)) add('embedded-bytes', `${tag} 疑似内嵌 PDF/图片字节，清单必须纯元数据`);
  });

  const rec = fixture.recommended;
  if (rec && typeof rec === 'object') {
    const recId = rec.id;
    if (!sources.some((s) => s && s.id === recId)) add('recommended-unknown', `recommended.id=${JSON.stringify(recId)} 不在 sources 中`);
    if (!Array.isArray(rec.limitations) || !rec.limitations.length) warn('recommended-limitations-missing', 'recommended.limitations 缺失（首选样本的限制说明）');
  }

  return { ok: errors.length === 0, errors, warnings };
}

/* --------------------------------------------------------- PDF 实测 */
/**
 * 用 pdfjs-dist 读取本地缓存 PDF：sha256、字节、页数、封面文本、每页文本。
 * 仅读本地文件，不联网。失败抛错（调用方转 fatal/cache-miss）。
 */
export async function inspectCachedPdf(pdfFile) {
  const { pathToFileURL } = await import('node:url');
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  const pdfjs = await import(pathToFileURL(require.resolve('pdfjs-dist/legacy/build/pdf.mjs')).href);
  const buf = fs.readFileSync(pdfFile);
  const data = new Uint8Array(buf);
  const doc = await pdfjs.getDocument({ data, useSystemFonts: true, isEvalSupported: false }).promise;
  const pageTexts = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const tc = await page.getTextContent();
    pageTexts.push(tc.items.map((i) => i.str).join(' ').replace(/\s+/g, ' ').trim());
    page.cleanup();
  }
  await doc.cleanup();
  return {
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    bytes: buf.length,
    pageCount: doc.numPages,
    coverText: pageTexts[0] || '',
    pageTexts,
  };
}

/**
 * 对清单里每个来源核对缓存目录。返回逐来源 check 列表。
 * 缓存缺失 → { code:'cache-miss', severity:'info', ok:false }，明确报告，不静默跳过。
 */
export async function verifyCache(fixture, cacheDir) {
  const results = [];
  for (const s of fixture.sources || []) {
    const doc = String(s.docNumber || '');
    const pdfPath = path.join(cacheDir, `${doc}.pdf`);
    const entry = { id: s.id, set: s.set && s.set.number, docNumber: doc, cachePath: pdfPath, checks: [] };
    const push = (code, severity, ok, detail) => entry.checks.push({ code, severity, ok, detail });

    if (!doc || !fs.existsSync(pdfPath)) {
      push('cache-miss', 'info', false, `本地缓存缺失：${pdfPath}（需先由官方页面实际链接取得 PDF 到此目录；本工具不联网下载）`);
      results.push(entry);
      continue;
    }
    let info;
    // 先查文件头：非 PDF 文件直接判错，不交给 pdfjs（否则先抛异常，magic 检查被跳过）
    const magic = fs.readFileSync(pdfPath).subarray(0, 5).toString('latin1');
    push('pdf-magic', 'error', magic === '%PDF-', magic === '%PDF-' ? '文件头为 %PDF-' : `文件头不是 %PDF-（${JSON.stringify(magic)}）`);
    if (magic !== '%PDF-') {
      push('pdf-read-failed', 'error', false, '文件头非 %PDF-，跳过 pdfjs 读取；此缓存文件不是有效 PDF');
      results.push(entry);
      continue;
    }
    try {
      info = await inspectCachedPdf(pdfPath);
    } catch (e) {
      push('pdf-read-failed', 'error', false, `缓存 PDF 无法读取：${e && e.message ? e.message : String(e)}`);
      results.push(entry);
      continue;
    }

    const digestOk = info.sha256 === s.sha256;
    push('sha256', 'error', digestOk, digestOk ? '摘要与清单一致' : `实测 ${info.sha256} ≠ 清单 ${s.sha256}`);
    const bytesOk = info.bytes === s.bytes;
    push('bytes', 'error', bytesOk, bytesOk ? `字节数一致（${info.bytes}）` : `实测 ${info.bytes} ≠ 清单 ${s.bytes}`);
    const pagesOk = info.pageCount === s.pageCount;
    push('page-count', 'error', pagesOk, pagesOk ? `页数一致（${info.pageCount}）` : `实测 ${info.pageCount} ≠ 清单 ${s.pageCount}`);
    const setNo = String(s.set && s.set.number || '');
    const coverOk = setNo ? info.coverText.includes(setNo) : false;
    push('set-on-cover', 'warning', coverOk, coverOk ? `封面文本层含套装号 ${setNo}` : `封面文本层未检出套装号 ${setNo}`);
    const docOk = info.pageTexts.some((t) => t.includes(doc));
    push('doc-number-in-text', 'warning', docOk, docOk ? `文号 ${doc} 在页文本层出现` : `页文本层未检出文号 ${doc}（文本层缺失可容忍，以官方 pdfUrl 为准）`);

    entry.observed = { sha256: info.sha256, bytes: info.bytes, pageCount: info.pageCount, coverText: info.coverText.slice(0, 200) };
    results.push(entry);
  }
  return results;
}

/* ------------------------------------------------------------- CLI */
function parseArgs(argv) {
  const out = { fixture: DEFAULT_FIXTURE, cache: null, out: DEFAULT_OUT, pretty: false, quiet: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--fixture') out.fixture = argv[++i];
    else if (a === '--cache') out.cache = argv[++i];
    else if (a === '--out') out.out = argv[++i];
    else if (a === '--pretty') out.pretty = true;
    else if (a === '--quiet' || a === '-q') out.quiet = true;
    else if (a === '-h' || a === '--help') out.help = true;
    else throw new Error(`未知参数：${a}（本工具离线运行，不接受网络 URL）`);
  }
  return out;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log('用法：node tools/instruction-sources.mjs [--fixture <json>] [--cache <dir>] [--out <report.json>] [--pretty] [--quiet]');
    console.log('离线核验；--cache 缺省只做格式校验；缓存缺失明确报告为 cache-miss。不联网下载。');
    return;
  }
  const log = opts.quiet ? () => {} : (...a) => console.log(...a);
  const fixturePath = path.resolve(ROOT, opts.fixture);
  if (!fs.existsSync(fixturePath)) throw new Error(`fixture 不存在：${fixturePath}`);
  const fixture = readJson(fixturePath);
  const validation = validateFixture(fixture, {
    excludedSets: ['31099', '11001', '31100', '31062', '60239'],
  });
  log(`清单格式：${validation.ok ? 'OK' : 'FAIL'}  errors=${validation.errors.length}  warnings=${validation.warnings.length}`);
  for (const e of validation.errors) log(`  [error] ${e.code}: ${e.msg}`);
  for (const w of validation.warnings) log(`  [warn] ${w.code}: ${w.msg}`);

  let cacheResults = null;
  let fatal = false;
  if (opts.cache) {
    const cacheDir = path.resolve(ROOT, opts.cache);
    log(`缓存目录：${cacheDir}`);
    cacheResults = await verifyCache(fixture, cacheDir);
    for (const r of cacheResults) {
      log(`  ${r.set} / ${r.docNumber}:`);
      for (const c of r.checks) {
        log(`    ${c.ok ? 'ok' : c.severity === 'info' ? '--' : 'XX'} [${c.severity}] ${c.code}: ${c.detail}`);
        if (!c.ok && c.severity === 'error') fatal = true;
      }
    }
  } else {
    log('未给 --cache：仅离线格式校验（缓存缺失不报错）。');
  }

  const report = {
    tool: 'tools/instruction-sources.mjs',
    format: FORMAT,
    generatedAt: new Date().toISOString(),
    fixture: path.relative(ROOT, fixturePath).replace(/\\/g, '/'),
    cacheDir: opts.cache ? path.relative(ROOT, path.resolve(ROOT, opts.cache)).replace(/\\/g, '/') : null,
    validation,
    cacheResults,
    summary: {
      sources: (fixture.sources || []).length,
      errors: validation.errors.length,
      warnings: validation.warnings.length,
      cachedOk: cacheResults ? cacheResults.filter((r) => r.checks.every((c) => c.ok || c.severity === 'info')).length : null,
      cacheMiss: cacheResults ? cacheResults.filter((r) => r.checks.some((c) => c.code === 'cache-miss')).length : null,
    },
    distributionNote: '原始 PDF/渲染图只缓存到本地 .tmp/p57-official/，不入库不分发；本报告不含原图。',
  };
  const outPath = path.resolve(ROOT, opts.out);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(report, null, opts.pretty ? 2 : 0) + '\n');
  log(`报告：${path.relative(ROOT, outPath).replace(/\\/g, '/')}`);

  if (!validation.ok || fatal) process.exitCode = 1;
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) main().catch((e) => {
  console.error(`[instruction-sources] 失败：${e && e.stack ? e.stack : e}`);
  process.exit(2);
});
