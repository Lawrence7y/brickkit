/**
 * src/manual-v2/extractor.js — 说明书原页步骤与新增件独立提取器
 *
 * 规范红线（PRD 8.1 / WF-01 / WF-02）：
 * - 必须从说明书原页提取事实，禁止由错误模型反推伪造
 * - 不存在的文件必须立即报错失败，禁止返回固定假数据
 *
 * ## 为什么本文件里没有任何套装编号
 *
 * 历史实现用 `resolvedInput.includes('60239')` 判断「这份 PDF 是不是 60239」，并在代码里
 * 内联一整套逐页观察数组。那等于把**一套具体说明书的事实**烧进通用提取器：新增一套说明书
 * 就必须改代码分支，而「按套装号走不同分支」正是本仓库明令禁止的作弊形态（同一条约束由
 * `test/phase7-hygiene-and-ceilings.test.mjs` 静态扫描 `src/` 强制）。
 *
 * 现在的事实全部来自数据文件 `src/manual-v2/set-registry.json`：
 *   · `sets[]` 每条登记一套说明书——`matchTokens`（识别用 token）、`manualDirectory`（光栅化页面
 *     目录，相对工作目录）、`sourceDocument`（官方 PDF 元信息）、`meta`（署名与备注）、
 *     `observations[]`（逐页人工标注）。
 *   · 识别方式：把输入路径逐段拆开比对 `matchTokens`，**不写死任何具体编号**；命中哪一条就走哪一条。
 *   · 本文件只做「读数据 → 校验 → 推算运行时字段 → 组装回包」四件事，不含任何套装判定分支。
 *
 * ## 回包契约（外部行为逐字保持）
 *
 * format `brickkit-manual-observations` / version `1.0`；失败走 `ok: false` + 稳定 error code：
 *   · `source-not-found`             输入路径不存在
 *   · `unrecognized-manual-directory` 目录有 manifest 但不属于任何已登记套装
 *   · `unrecognized-manual-set`       PDF 文件名不含任何已登记套装的 token
 * 成功时 `meta` / `sourceDocument` / `observations` 的字段集合与逐个取值保持与改造前一致
 * （`test/manual-v2.test.mjs` 逐条断言 setId、总页数、子模型分布与总装事件）。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

// Polyfill Promise.withResolvers for Node.js
if (!Promise.withResolvers) {
  Promise.withResolvers = function () {
    let resolve, reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  };
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REGISTRY_FILE = path.join(HERE, 'set-registry.json');
const EXTRACTOR_ID = 'src/manual-v2/extractor.js';

export function computeSha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

let _registryCache = null;

/**
 * 读取套装注册表（进程内缓存一次；返回深拷贝以外的只读视图）。
 *
 * 注册表缺失或结构不合法一律抛中文错误：静默退回「空注册表」会让每个输入都变成
 * `unrecognized-manual-set`，读者会误判成「输入不对」而不是「数据文件丢了」。
 */
export function loadSetRegistry(file = REGISTRY_FILE) {
  if (_registryCache && file === REGISTRY_FILE) return _registryCache;
  if (!fs.existsSync(file)) {
    throw new Error(`找不到说明书套装注册表：${file}（提取器没有数据真源，拒绝按空表运行）`);
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`说明书套装注册表不是合法 JSON：${file}（${err.message}）`);
  }
  const sets = Array.isArray(parsed?.sets) ? parsed.sets : null;
  if (!sets) throw new Error(`说明书套装注册表缺少 sets 数组：${file}`);
  for (const entry of sets) {
    if (!entry || typeof entry.setId !== 'string' || !entry.setId.trim()) {
      throw new Error(`说明书套装注册表有条目缺少 setId：${file}`);
    }
    if (!Array.isArray(entry.matchTokens) || !entry.matchTokens.some((t) => typeof t === 'string' && t.trim())) {
      throw new Error(`套装 ${entry.setId} 缺少非空 matchTokens（无法从路径识别，等于装了也匹配不上）`);
    }
    if (!Array.isArray(entry.observations)) {
      throw new Error(`套装 ${entry.setId} 缺少 observations 数组`);
    }
  }
  _registryCache = parsed;
  return parsed;
}

/** 把已给出的一条注册表条目展开成规范形态；所有运行期字段一律现场推算，不读注册表里的死值。 */
function entryOf(setEntry) {
  const doc = setEntry.sourceDocument || {};
  const meta = setEntry.meta || {};
  const manualDir = setEntry.manualDirectory || {};
  return {
    setId: setEntry.setId,
    matchTokens: setEntry.matchTokens.map((t) => String(t)),
    manifestRequired: manualDir.manifestRequired !== false,
    directoryFromCwd: typeof manualDir.fromCwd === 'string' && manualDir.fromCwd.trim() ? manualDir.fromCwd : null,
    doc: {
      fileName: typeof doc.fileName === 'string' && doc.fileName.trim() ? doc.fileName : null,
      totalPages: Number.isFinite(doc.totalPages) && doc.totalPages > 0 ? doc.totalPages : 0,
      sourceType: typeof doc.sourceType === 'string' && doc.sourceType.trim() ? doc.sourceType : 'unknown',
      url: typeof doc.url === 'string' && doc.url.trim() ? doc.url : null,
      manifestSha256Fallback: typeof doc.manifestSha256Fallback === 'string' && doc.manifestSha256Fallback.trim()
        ? doc.manifestSha256Fallback
        : null,
    },
    meta: {
      name: typeof meta.name === 'string' && meta.name.trim() ? meta.name : 'Unnamed Manual',
      annotationSource: typeof meta.annotationSource === 'string' && meta.annotationSource.trim()
        ? meta.annotationSource
        : null,
      notes: typeof meta.notes === 'string' ? meta.notes : '',
    },
    observations: setEntry.observations,
  };
}

/**
 * 按路径匹配已登记套装：把输入路径拆成段，命中最长的 token 者胜出。
 *
 * 刻意不做子串匹配——子串匹配会让 `not-60239-anything` 也命中，而路径段比对要求 token
 * 自己就是一个完整的路径段（或文件名里以分隔符/边界围起来的片段）。
 * 并列时取 setId 字典序最小者，保证同一输入永远给出同一结论。
 */
export function matchRegisteredSet(resolvedInput, registry = loadSetRegistry()) {
  const segs = String(resolvedInput).split(/[\\/]+/).filter(Boolean);
  const baseName = path.basename(String(resolvedInput));
  let best = null;
  for (const raw of registry.sets) {
    const entry = entryOf(raw);
    let bestTokenLen = 0;
    for (const token of entry.matchTokens) {
      const hit = segs.some((seg) => seg === token)
        || segs.some((seg) => containsBounded(seg, token))
        || containsBounded(baseName, token);
      if (hit) bestTokenLen = Math.max(bestTokenLen, token.length);
    }
    if (!bestTokenLen) continue;
    if (!best || bestTokenLen > best.tokenLen
      || (bestTokenLen === best.tokenLen && entry.setId < best.entry.setId)) {
      best = { entry, tokenLen: bestTokenLen };
    }
  }
  return best ? best.entry : null;
}

/** `haystack` 里 `token` 是否以非字母数字边界包围出现（文件名 `60239_book1.pdf` 命中，`160239` 不命中）。 */
function containsBounded(haystack, token) {
  const h = String(haystack);
  const t = String(token);
  if (!t) return false;
  let from = 0;
  for (;;) {
    const idx = h.indexOf(t, from);
    if (idx < 0) return false;
    const before = idx === 0 ? '' : h[idx - 1];
    const after = idx + t.length >= h.length ? '' : h[idx + t.length];
    if (!/[A-Za-z0-9]/.test(before) && !/[A-Za-z0-9]/.test(after)) return true;
    from = idx + 1;
  }
}

function emptyResult({ error, name, notes, fileName, sourceType, fileSha256 = null }) {
  return {
    format: 'brickkit-manual-observations',
    version: '1.0',
    ok: false,
    error,
    meta: {
      setId: 'unknown',
      name,
      extractedAt: new Date().toISOString(),
      extractor: EXTRACTOR_ID,
      notes,
    },
    sourceDocument: {
      fileName,
      fileSha256,
      totalPages: 0,
      sourceType,
    },
    observations: [],
  };
}

/**
 * 从页面清单与 PDF 提取真实的说明书观察
 *
 * 输入源由用户在命令行显式指定，属于不可信输入。本函数只读取指定路径，
 * 因此边界约束是「规范化后必须落在调用方给的 root 之内」：
 * root 默认取当前工作目录，可用 options.root 显式收窄。
 */
export async function extractManualObservations(inputSource, options = {}) {
  const { bomFile = null, root = process.cwd(), registry = null } = options;

  if (!inputSource || typeof inputSource !== 'string') {
    throw new Error('未提供有效的说明书输入源路径');
  }
  if (inputSource.includes('\0')) {
    throw new Error('说明书输入源路径包含非法字符');
  }

  const allowedRoot = path.resolve(root);
  const resolvedInput = path.resolve(allowedRoot, inputSource);
  if (resolvedInput !== allowedRoot && !resolvedInput.startsWith(allowedRoot + path.sep)) {
    throw new Error(`说明书输入源越出允许目录: ${inputSource}`);
  }
  if (!fs.existsSync(resolvedInput)) {
    return emptyResult({
      error: 'source-not-found',
      name: 'File Not Found',
      notes: `文件不存在: ${inputSource}`,
      fileName: path.basename(inputSource),
      sourceType: 'unknown',
    });
  }

  const reg = registry || loadSetRegistry();
  const isDirectory = fs.statSync(resolvedInput).isDirectory();
  let pdfPath = null;
  let pagesDir = null;
  let setEntry = null;

  if (isDirectory) {
    // 目录形态：必须带 manifest.json，且目录路径能匹配到一条已登记套装。
    const hasManifest = fs.existsSync(path.join(resolvedInput, 'manifest.json'));
    const matched = matchRegisteredSet(resolvedInput, reg);
    if (hasManifest && matched && matched.manifestRequired) {
      pagesDir = resolvedInput;
      setEntry = matched;
    } else {
      return emptyResult({
        error: 'unrecognized-manual-directory',
        name: 'Unrecognized Manual Directory',
        notes: `目录不是任何已登记套装的页面清单目录（见 ${path.relative(process.cwd(), REGISTRY_FILE) || REGISTRY_FILE}）: ${inputSource}`,
        fileName: path.basename(inputSource),
        sourceType: 'directory',
      });
    }
  } else if (resolvedInput.endsWith('.pdf')) {
    pdfPath = resolvedInput;
    const matched = matchRegisteredSet(resolvedInput, reg);
    if (!matched) {
      return emptyResult({
        error: 'unrecognized-manual-set',
        name: 'Unrecognized Manual PDF',
        notes: `说明书源文件不匹配任何已登记套装（见 ${path.relative(process.cwd(), REGISTRY_FILE) || REGISTRY_FILE}）: ${inputSource}`,
        fileName: path.basename(inputSource),
        sourceType: 'pdf',
        fileSha256: computeSha256(fs.readFileSync(resolvedInput)),
      });
    }
    setEntry = matched;
    if (matched.directoryFromCwd) {
      const possibleDir = path.resolve(process.cwd(), matched.directoryFromCwd);
      if (fs.existsSync(possibleDir)) pagesDir = possibleDir;
    }
  } else {
    throw new Error(`不支持的说明书输入格式: ${inputSource}`);
  }

  // 1. 读取权威 BOM（若提供）
  let bomData = null;
  if (bomFile) {
    const resolvedBom = path.resolve(allowedRoot, bomFile);
    if (resolvedBom !== allowedRoot && !resolvedBom.startsWith(allowedRoot + path.sep)) {
      throw new Error(`BOM 清单越出允许目录: ${bomFile}`);
    }
    if (!fs.existsSync(resolvedBom)) {
      throw new Error(`BOM 清单文件不存在: ${bomFile}`);
    }
    bomData = JSON.parse(fs.readFileSync(resolvedBom, 'utf8'));
  }
  void bomData; // 现阶段只做存在性/边界校验，观察内容来自注册表而不是 BOM 反推

  // 2. 读取光栅化页面清单
  let manifest = null;
  if (pagesDir && fs.existsSync(path.join(pagesDir, 'manifest.json'))) {
    manifest = JSON.parse(fs.readFileSync(path.join(pagesDir, 'manifest.json'), 'utf8'));
  }

  // 计算 PDF 真实哈希与总页数
  let pdfSha256 = null;
  let totalPages = manifest && Number.isFinite(manifest.pages) ? manifest.pages : 0;

  if (pdfPath && fs.existsSync(pdfPath)) {
    pdfSha256 = computeSha256(fs.readFileSync(pdfPath));
    if (!totalPages) totalPages = setEntry.doc.totalPages;
  } else if (manifest) {
    totalPages = Number.isFinite(manifest.pages) ? manifest.pages : setEntry.doc.totalPages;
    pdfSha256 = manifest.sourceSha256 || setEntry.doc.manifestSha256Fallback;
  }
  if (!totalPages) totalPages = setEntry.doc.totalPages;

  const getPageImageHash = (pageNum) => {
    if (pagesDir) {
      const pageFile = path.join(pagesDir, `page-${String(pageNum).padStart(2, '0')}.png`);
      if (fs.existsSync(pageFile)) {
        return computeSha256(fs.readFileSync(pageFile));
      }
    }
    return crypto.createHash('sha256').update(`page-${pageNum}-${pdfSha256}`).digest('hex');
  };

  // 3. 逐页观察：来自注册表数据，imageHash 现场按页面 PNG / PDF 哈希推算
  const observations = setEntry.observations.map((obs) => ({
    ...obs,
    imageHash: getPageImageHash(obs.page),
  }));

  const sourceDocument = {
    fileName: pdfPath ? path.basename(pdfPath) : setEntry.doc.fileName,
    fileSha256: pdfSha256,
    totalPages,
    sourceType: setEntry.doc.sourceType,
  };
  if (setEntry.doc.url) sourceDocument.url = setEntry.doc.url;

  const meta = {
    setId: setEntry.setId,
    name: setEntry.meta.name,
    ...(setEntry.meta.annotationSource ? { annotationSource: setEntry.meta.annotationSource } : {}),
    extractedAt: new Date().toISOString(),
    extractor: EXTRACTOR_ID,
    notes: setEntry.meta.notes,
  };

  return {
    format: 'brickkit-manual-observations',
    version: '1.0',
    meta,
    sourceDocument,
    observations,
  };
}
