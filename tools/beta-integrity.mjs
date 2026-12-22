#!/usr/bin/env node
/**
 * Phase 48D：离线 Beta 包的**来源与完整性**核验（供 `tools/check-beta.mjs --verify-sources` 调用）。
 *
 *   node tools/check-beta.mjs --dir out/beta --verify-sources [--browser] [--json]
 *
 * 这是**自洽性**校验，不是真实性证明：
 *   · 它只回答「这份包里的每个文件，是否就是清单记录的那个字节；清单记录的输入，
 *     是否就是仓库当前的源码；清单记录的候选版本是否与 package.json 一致」。
 *   · 它不证明包由可信的人/机器产出，不证明输入本身正确，也不证明没有第三方同时改写
 *     「包 + 清单 + 源码」三者。
 *   · 不重建、不渲染、不改包：只读发布包与仓库源码；校验前后目标目录逐字节不变。
 *   · 不执行包内任何代码；**不信任清单提供的路径**：清单的 `rel`/`sources`/`params` 只用于
 *     字符串比对与「与打包器同一套纯算法重算指纹」；一切实际读写路径都来自 `ASSET_SPECS`
 *     固定白名单 + 包内固定相对路径 + `safePath` 越界复查。
 *
 * 复用的既有逻辑（不复制算法）：
 *   · `build-beta.mjs` 的 `sourcesForAsset` / `paramsForAsset` / `computeFingerprint` /
 *     `dirSignature` / `sha256File` / `readPackageVersion` / `versionMatches` /
 *     `assessAssetReuse` / `ASSET_SPECS` / `SITE_FILES` / `SCHEMA`。
 *   · 「旧包能否被 `--reuse-assets` 直接复用」用的就是 `assessAssetReuse` 本身。
 *
 * 检查项（顺序固定）：
 *   manifest/format      清单存在、可解析、format/tool 与 SCHEMA 一致
 *   manifest/complete    固定条目集合完整（17 条资产 + 6 个页面；assetsOnly 时 site 必须为 null）
 *   manifest/unique      清单原文没有重复 key（JSON.parse 会静默保留最后一个）
 *   manifest/version     清单记录的候选版本与当前 package.json 一致（顶层 + 每条资产）
 *   manifest/fields      kind/fingerprint/version/sources/params/sha256/bytes/validation 齐全且类型正确
 *   manifest/rel         清单里出现的一切路径都在固定白名单内（绝对路径/越界/未知条目直接失败）
 *   sources/known        当前源码按打包器同一规则可重算出全部来源且均在源码白名单内
 *   sources/fingerprint  逐条按当前源码重算指纹，与清单记录一致（变化则点名来源相对路径）
 *   sources/params       逐条参数与打包器当前规则一致
 *   sources/site         6 个页面文件与当前 beta/ 源码的 sha256/字节数一致
 *   artifacts/exist      固定清单的资产（完整构建时含页面）全部存在且为普通文件
 *   artifacts/sha256     每个交付文件实际 sha256/字节数与清单逐条一致
 *   artifacts/unlisted   包内没有固定清单之外的文件（符号链接也算）
 *   reuse/verdict        用 build-beta 的 assessAssetReuse 规则核对：是不是一个「能通过
 *                        --reuse-assets 直接沿用旧字节」的同版本自洽包；不是则逐条给出原因
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import * as build from './build-beta.mjs';

// ── 源码白名单（与打包器 sourcesForAsset 的规则一一对应；不接受清单新增的来源）──────────

/** 固定文件来源：CLI、viewer、初稿工具/机位清单/照片目录、目录索引。 */
export const SOURCE_FILES = Object.freeze([
  'cli/brickkit.mjs',
  'dist/viewer.html',
  'tools/eval-candidate-reachability.mjs',
  build.DRAFT_PHOTOS,
  build.PHOTO_SOURCE,
  'catalog/parts.json',
  'catalog/parts-ldraw.json',
  'catalog/colors.json',
  ...Object.values(build.MODEL_SPECS).map((m) => m.source),
]);
/** 初稿上游的四张公开实拍照片（build-beta 的 addDraftUpstreamSources 同一名单）。 */
export const SOURCE_DRAFT_PHOTOS = Object.freeze([
  `${build.DRAFT_PHOTO_DIR}/lantern_gt_side_flat_1.jpg`,
  `${build.DRAFT_PHOTO_DIR}/lantern_gt_side_flat_2.jpg`,
  `${build.DRAFT_PHOTO_DIR}/lantern_gt_base_ortho.jpg`,
  `${build.DRAFT_PHOTO_DIR}/lantern_gt_top_ortho.jpg`,
]);
/** 目录签名来源：只允许这两个固定目录（`catalog/ldraw[-full]/`）。 */
export const SOURCE_DIRS = Object.freeze(['catalog/ldraw', 'catalog/ldraw-full']);

/** 仓库相对路径白名单校验：相对、无越界段、无反斜杠/空字节/盘符/UNC。 */
export function isSafeRel(rel) {
  if (typeof rel !== 'string' || !rel) return false;
  if (rel.includes('\\') || rel.includes('\u0000')) return false;
  if (path.isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) return false;
  const parts = rel.split('/');
  return parts.every((p) => p && p !== '.' && p !== '..');
}

/** 把 `rel` 解析到 `parent` 下并确认没有越界；越界/不安全返回 null。 */
export function safePath(parent, rel) {
  if (!isSafeRel(rel)) return null;
  const abs = path.join(parent, ...rel.split('/'));
  const back = path.relative(parent, abs);
  if (!back || back.startsWith('..') || path.isAbsolute(back)) return null;
  return abs;
}

function fileInfo(abs) {
  try {
    const st = fs.statSync(abs);
    if (!st.isFile()) return null;
    const buf = fs.readFileSync(abs);
    return { sha256: crypto.createHash('sha256').update(buf).digest('hex'), bytes: st.size };
  } catch {
    return null;
  }
}

function isHex64(v) {
  return typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
}

function shortHash(v) {
  return typeof v === 'string' ? `${v.slice(0, 12)}…` : String(v);
}

// ── 按当前源码重算（与打包器同一套实现）────────────────────────────────────────────

/** 从 ENOENT 的绝对路径错误里恢复一个相对路径，用于诊断（不泄露本机目录）。 */
function missingRelFromError(e, root) {
  const m = /ENOENT: no such file or directory, open '([^']+)'/.exec(String(e && e.message));
  if (!m) return null;
  const rel = path.relative(root, m[1]).split(path.sep).join('/');
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return `源码缺失 ${rel}`;
}

/**
 * 用打包器当前的 `sourcesForAsset`/`paramsForAsset`/`computeFingerprint` 重算一条资产。
 * 完全不使用清单里的 sources/params；缺失的源码会给出相对路径诊断。
 * @returns {{ok:true, sources:object, params:any, fingerprint:string} | {ok:false, errors:string[]}}
 */
export function recomputeAssetInputs(spec, { root = build.ROOT, hashCache = new Map(), dirCache = new Map() } = {}) {
  const errors = [];
  const sources = (() => {
    try {
      return build.sourcesForAsset(spec, { root, hashCache, dirCache });
    } catch (e) {
      errors.push(`按当前源码重算 ${spec.rel} 的来源失败（${missingRelFromError(e, root) ?? '源码文件缺失或不可读'}）`);
      return null;
    }
  })();
  if (!sources) return { ok: false, errors };
  const keys = Object.keys(sources);
  if (!keys.length) errors.push(`${spec.rel}：重算得到空来源集合`);
  // 来源 key 必须全在白名单内（打包器自己的规则不应产出白名单外 key；产出即失败）。
  for (const k of keys) {
    if (k.endsWith('/')) {
      if (!SOURCE_DIRS.includes(k.slice(0, -1))) errors.push(`${k}：目录来源不在白名单`);
      else if (!isHex64(sources[k])) errors.push(`${k}：目录签名不合法`);
      continue;
    }
    if (!SOURCE_FILES.includes(k) && !SOURCE_DRAFT_PHOTOS.includes(k)) { errors.push(`${k}：来源文件不在白名单`); continue; }
    if (!isHex64(sources[k])) errors.push(`${k}：来源哈希不合法`);
  }
  if (errors.length) return { ok: false, errors };
  const params = build.paramsForAsset(spec);
  const fingerprint = build.computeFingerprint({ spec, sources, params });
  return { ok: true, sources, params, fingerprint };
}

// ── 报告小工具（与 check-beta 的 Report.record 形状一致）────────────────────────────

function record(checks, id, problems, okDetail) {
  if (!problems.length) {
    checks.push({ id, status: 'pass', detail: okDetail });
    return;
  }
  const head = problems.slice(0, 8).join('；');
  const tail = problems.length > 8 ? `；…另 ${problems.length - 8} 条` : '';
  checks.push({ id, status: 'fail', detail: `${head}${tail}` });
}

/**
 * 在原文层面扫描一份 JSON 文本的重复 key：\`JSON.parse\` 会静默只保留最后一个，
 * 因此重 key 是「清单被改过/被拼过」的硬信号，必须按原文看。
 * 只处理对象层（忽略字符串内容），返回 [{path, key}]。纯函数、不抛错。
 */
export function duplicateJsonKeys(raw) {
  const out = [];
  let i = 0;
  const n = raw.length;
  const err = (m) => { throw new Error(m); };
  const ws = () => { while (i < n && (raw[i] === ' ' || raw[i] === '\t' || raw[i] === '\r' || raw[i] === '\n')) i++; };
  const parseString = () => {
    if (raw[i] !== '"') err('expect string');
    let outS = '';
    i++;
    while (i < n) {
      const c = raw[i++];
      if (c === '"') return outS;
      if (c === '\\') {
        const e = raw[i++];
        if (e === 'u') { outS += String.fromCharCode(parseInt(raw.slice(i, i + 4), 16)); i += 4; }
        else outS += ({ '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' }[e] ?? e);
      } else outS += c;
    }
    err('unterminated string');
  };
  const parseValue = (at) => {
    ws();
    if (i >= n) err('eof');
    const c = raw[i];
    if (c === '{') { i++; ws(); const seen = new Set(); if (raw[i] === '}') { i++; return; } while (true) {
      ws(); const key = parseString(); ws();
      if (seen.has(key)) out.push({ path: at, key });
      seen.add(key);
      if (raw[i] !== ':') err('expect colon'); i++;
      parseValue(at ? `${at}.${key}` : key); ws();
      if (raw[i] === ',') { i++; continue; }
      if (raw[i] === '}') { i++; return; }
      err('expect comma or }');
    } }
    if (c === '[') { i++; ws(); if (raw[i] === ']') { i++; return; } while (true) {
      parseValue(`${at}[]`); ws();
      if (raw[i] === ',') { i++; continue; }
      if (raw[i] === ']') { i++; return; }
      err('expect comma or ]');
    } }
    if (c === '"') { parseString(); return; }
    // number / true / false / null：吃到分隔符为止
    const start = i;
    while (i < n && !/[\s,}\]:]/.test(raw[i])) i++;
    if (i === start) err('bad value');
  };
  try { parseValue(''); } catch { return null; }
  ws();
  if (i !== n) return null;
  return out;
}

export const VERIFY_CHECK_IDS = Object.freeze([
  'manifest/format', 'manifest/complete', 'manifest/unique', 'manifest/version', 'manifest/fields', 'manifest/rel',
  'sources/known', 'sources/fingerprint', 'sources/params', 'sources/site',
  'artifacts/exist', 'artifacts/sha256', 'artifacts/unlisted', 'reuse/verdict',
]);

/** 固定清单的期望条目（与 build-beta 的 ASSET_SPECS/SITE_FILES 同源）。 */
export function expectedEntries() {
  return {
    assets: build.ASSET_SPECS.map((s) => s.rel).slice().sort(),
    site: build.SITE_FILES.slice().sort(),
  };
}

function failAll(checks, reason, ids = VERIFY_CHECK_IDS) {
  for (const id of ids) checks.push({ id, status: 'fail', detail: reason });
}

function summarize(checks) {
  const order = VERIFY_CHECK_IDS;
  const sorted = checks.slice().sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  const counts = { pass: 0, fail: 0, skip: 0 };
  for (const c of sorted) counts[c.status] = (counts[c.status] || 0) + 1;
  return {
    checks: sorted,
    counts,
    failures: sorted.filter((c) => c.status === 'fail').map((c) => ({ id: c.id, detail: c.detail })),
  };
}

// ── 清单形状 ─────────────────────────────────────────────────────────────────

function assetFieldProblems(rel, spec, rec) {
  const p = [];
  const at = `${rel}：`;
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return [`${at}清单条目不是对象`];
  if (rec.kind !== spec.kind) p.push(`${at}kind=${JSON.stringify(rec.kind)}，应为 ${spec.kind}`);
  if (!isHex64(rec.fingerprint)) p.push(`${at}fingerprint 缺失或不是 64 位小写 sha256`);
  if (!rec.version || typeof rec.version !== 'object' || typeof rec.version.name !== 'string' || typeof rec.version.version !== 'string') {
    p.push(`${at}version 缺失或不是 {name,version}`);
  }
  if (!rec.sources || typeof rec.sources !== 'object' || Array.isArray(rec.sources) || !Object.keys(rec.sources).length) {
    p.push(`${at}sources 缺失或为空`);
  } else {
    for (const [s, h] of Object.entries(rec.sources)) {
      if (!isHex64(h)) p.push(`${at}sources[${s}] 不是 64 位小写 sha256`);
    }
  }
  if (!rec.params || typeof rec.params !== 'object' || Array.isArray(rec.params)) p.push(`${at}params 缺失或不是对象`);
  if (!isHex64(rec.sha256)) p.push(`${at}sha256 缺失或不是 64 位小写 sha256`);
  if (!Number.isInteger(rec.bytes) || rec.bytes < 0) p.push(`${at}bytes 缺失或不是非负整数`);
  if (!rec.validation || typeof rec.validation !== 'object' || rec.validation.ok !== true) p.push(`${at}validation.ok 不是 true`);
  return p;
}

/** 检查清单对象本身的形状（不读包内文件字节）。 */
export function inspectManifest(manifest, { manifestRaw = null, root = build.ROOT } = {}) {
  const checks = [];
  const { assets: expectedAssets, site: expectedSite } = expectedEntries();
  const specByRel = new Map(build.ASSET_SPECS.map((s) => [s.rel, s]));

  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    failAll(checks, `清单不可用（缺失/坏 JSON/被改成 ${Array.isArray(manifest) ? '数组' : typeof manifest}）；先运行 node tools/build-beta.mjs 重新构建`, [
      'manifest/format', 'manifest/complete', 'manifest/unique', 'manifest/version', 'manifest/fields', 'manifest/rel',
    ]);
    return checks;
  }

  // manifest/format
  {
    const p = [];
    if (manifest.format !== build.SCHEMA) p.push(`format=${JSON.stringify(manifest.format)}，应为 ${build.SCHEMA}`);
    if (manifest.tool !== 'tools/build-beta.mjs') p.push(`tool=${JSON.stringify(manifest.tool)}，应为 tools/build-beta.mjs`);
    record(checks, 'manifest/format', p, `清单格式 ${build.SCHEMA}（存在、可解析、format/tool 一致）`);
  }

  // manifest/unique：JSON.parse 会静默去重，按原文对象层逐 key 扫描
  {
    const p = [];
    if (typeof manifestRaw === 'string') {
      const dups = duplicateJsonKeys(manifestRaw);
      if (dups === null) p.push('清单原文无法做重复 key 扫描（JSON 结构不完整）');
      else for (const d of dups) p.push(`重复 key ${d.key}（位于 ${d.path || '(顶层)'}；JSON.parse 只保留最后一个）`);
    }
    record(checks, 'manifest/unique', p, '清单原文没有重复 key（逐对象层扫描）');
  }

  // manifest/rel：清单出现的所有路径都必须在固定白名单内
  {
    const p = [];
    const assets = manifest.assets && typeof manifest.assets === 'object' && !Array.isArray(manifest.assets) ? manifest.assets : {};
    for (const rel of Object.keys(assets)) {
      if (!isSafeRel(rel)) p.push(`资产条目路径越界或非相对：${JSON.stringify(rel)}`);
      else if (!specByRel.has(rel)) p.push(`未知资产条目 ${rel}`);
    }
    if (Array.isArray(manifest.site)) {
      for (const s of manifest.site) {
        if (!s || typeof s !== 'object') { p.push(`site 条目不是对象：${JSON.stringify(s)}`); continue; }
        if (!isSafeRel(s.rel)) p.push(`site 条目路径越界或非相对：${JSON.stringify(s.rel)}`);
        else if (!expectedSite.includes(s.rel)) p.push(`site 出现未知条目 ${s.rel}`);
      }
    } else if (manifest.site !== null) {
      p.push(`site 不是数组也不是 null：${JSON.stringify(manifest.site)?.slice(0, 40)}`);
    }
    record(checks, 'manifest/rel', p, '清单条目全部落在固定白名单内（无绝对路径/越界/未知条目）');
  }

  // manifest/complete
  {
    const p = [];
    const assets = manifest.assets && typeof manifest.assets === 'object' && !Array.isArray(manifest.assets) ? manifest.assets : {};
    for (const rel of expectedAssets) if (!(rel in assets)) p.push(`缺少资产条目 ${rel}`);
    for (const rel of Object.keys(assets)) if (!specByRel.has(rel)) p.push(`出现未知资产条目 ${rel}`);
    if (manifest.assetsOnly === true) {
      if (manifest.site !== null) p.push('assetsOnly=true 时 site 应为 null');
    } else if (manifest.assetsOnly === false) {
      if (!Array.isArray(manifest.site)) p.push('site 缺失或不是数组（完整构建必须记录六个页面文件）');
      else {
        const got = manifest.site.map((s) => (s && typeof s.rel === 'string' ? s.rel : null)).slice().sort();
        for (const rel of expectedSite) if (!got.includes(rel)) p.push(`site 缺少页面 ${rel}`);
        for (const rel of got) if (rel !== null && !expectedSite.includes(rel)) p.push(`site 出现未知条目 ${rel}`);
        if (new Set(got).size !== got.length) p.push('site 有重复页面条目');
      }
    } else {
      p.push(`assetsOnly 字段缺失或不是布尔（${JSON.stringify(manifest.assetsOnly)}）`);
    }
    const ok = manifest.assetsOnly === true
      ? `固定清单完整（${expectedAssets.length} 条资产，assetsOnly: site=null，不含页面）`
      : `固定清单完整（${expectedAssets.length} 条资产 + ${expectedSite.length} 个页面）`;
    record(checks, 'manifest/complete', p, ok);
  }

  // manifest/fields
  {
    const p = [];
    if (!manifest.version || typeof manifest.version !== 'object') p.push('顶层 version 缺失或不是对象');
    else {
      if (typeof manifest.version.name !== 'string' || !manifest.version.name) p.push('顶层 version.name 缺失');
      if (typeof manifest.version.version !== 'string' || !manifest.version.version) p.push('顶层 version.version 缺失');
    }
    if (manifest.package !== undefined) {
      if (!manifest.package || typeof manifest.package !== 'object') p.push('package 不是对象');
      else if (manifest.version && (manifest.package.name !== manifest.version.name || manifest.package.version !== manifest.version.version)) {
        p.push('package 与 version 记录不一致');
      }
    }
    if (manifest.buildStartedAt !== undefined && !Number.isFinite(Date.parse(manifest.buildStartedAt))) {
      p.push(`buildStartedAt 不是合法时间：${JSON.stringify(manifest.buildStartedAt)}`);
    }
    const assets = manifest.assets && typeof manifest.assets === 'object' ? manifest.assets : {};
    for (const rel of expectedAssets) {
      if (!(rel in assets)) continue;
      p.push(...assetFieldProblems(rel, specByRel.get(rel), assets[rel]));
    }
    record(checks, 'manifest/fields', p, '每条资产 kind/fingerprint/version/sources/params/sha256/bytes/validation 齐全且类型正确');
  }

  // manifest/version
  {
    const p = [];
    let current = null;
    try { current = build.readPackageVersion(root); } catch (e) { p.push(`读不到当前 package.json：${e.message}`); }
    if (current) {
      if (!build.versionMatches(manifest.version, current)) {
        p.push(`清单版本 ${JSON.stringify(manifest.version?.name ?? null)}@${JSON.stringify(manifest.version?.version ?? null)} 与当前 package.json ${current.name}@${current.version} 不一致`);
      }
      const assets = manifest.assets && typeof manifest.assets === 'object' ? manifest.assets : {};
      for (const rel of expectedAssets) {
        const rec = assets[rel];
        if (!rec) continue;
        if (!build.versionMatches(rec.version, current)) {
          p.push(`${rel}：记录版本 ${JSON.stringify(rec.version?.version ?? null)} 与当前 package.json ${current.version} 不一致`);
        }
      }
    }
    record(checks, 'manifest/version', p, current ? `清单记录的候选版本 ${current.name}@${current.version} 与 package.json 一致` : '');
  }
  return checks;
}

// ── 交付文件与来源重算 ──────────────────────────────────────────────────────────

/**
 * 核验包内交付文件：存在性、字节/sha256、来源重算、复用判定。只读固定白名单路径。
 */
export function inspectArtifacts({ dir, manifest, root = build.ROOT, currentVersion = null }) {
  const checks = [];
  const pkg = path.resolve(dir);
  const { assets: expectedAssets, site: expectedSite } = expectedEntries();
  const specByRel = new Map(build.ASSET_SPECS.map((s) => [s.rel, s]));
  const assets = manifest.assets && typeof manifest.assets === 'object' && !Array.isArray(manifest.assets) ? manifest.assets : {};

  // 读实际字节（固定白名单路径 + safePath）
  const present = new Map();
  for (const rel of [...expectedAssets, ...expectedSite]) {
    const abs = safePath(pkg, rel);
    const info = abs ? fileInfo(abs) : null;
    if (info) present.set(rel, info);
  }

  // artifacts/exist
  {
    const p = [];
    for (const rel of expectedAssets) if (!present.has(rel)) p.push(`${rel}：包内缺失或不是普通文件`);
    if (manifest.assetsOnly !== true) {
      for (const rel of expectedSite) if (!present.has(rel)) p.push(`${rel}：页面文件缺失或不是普通文件`);
    }
    record(checks, 'artifacts/exist', p, `包内 ${expectedAssets.length + (manifest.assetsOnly === true ? 0 : expectedSite.length)} 个交付文件全部存在且为普通文件`);
  }

  // artifacts/sha256
  {
    const p = [];
    for (const rel of expectedAssets) {
      const got = present.get(rel);
      if (!got) continue;
      const rec = assets[rel];
      if (!rec) { p.push(`${rel}：清单没有该条目，无法核对 sha256`); continue; }
      if (got.sha256 !== rec.sha256) p.push(`${rel}：实际 sha256 ${shortHash(got.sha256)} ≠ 清单记录 ${shortHash(rec.sha256)}`);
      else if (got.bytes !== rec.bytes) p.push(`${rel}：实际 ${got.bytes} 字节 ≠ 清单记录 ${rec.bytes} 字节`);
    }
    if (manifest.assetsOnly !== true) {
      for (const rel of expectedSite) {
        const got = present.get(rel);
        const s = Array.isArray(manifest.site) ? manifest.site.find((x) => x && x.rel === rel) : null;
        if (!got) continue;
        if (!s) { p.push(`${rel}：清单 site 没有该页面条目`); continue; }
        if (got.sha256 !== s.sha256) p.push(`${rel}：页面实际 sha256 ${shortHash(got.sha256)} ≠ 清单记录 ${shortHash(s.sha256)}`);
        else if (got.bytes !== s.bytes) p.push(`${rel}：页面实际 ${got.bytes} 字节 ≠ 清单记录 ${s.bytes} 字节`);
      }
    }
    record(checks, 'artifacts/sha256', p, '交付文件实际 sha256/字节数与清单逐条一致');
  }

  // artifacts/unlisted
  {
    const p = [];
    const allowed = new Set([...expectedAssets, ...expectedSite, build.MANIFEST_NAME]);
    const walk = (d, prefix) => {
      let entries = [];
      try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isSymbolicLink()) { p.push(`符号链接 ${rel}（不接受）`); continue; }
        if (entry.isDirectory()) { walk(path.join(d, entry.name), rel); continue; }
        if (!allowed.has(rel)) p.push(`清单外文件 ${rel}`);
      }
    };
    walk(pkg, '');
    record(checks, 'artifacts/unlisted', p, '包内没有固定清单之外的文件');
  }

  // currentVersion / 复用判定所需
  if (!currentVersion) {
    try { currentVersion = build.readPackageVersion(root); } catch { currentVersion = null; }
  }

  // sources/* + reuse/verdict
  const fpProblems = [];
  const paramProblems = [];
  const siteProblems = [];
  const reuseProblems = [];
  const reuseOk = [];

  // sources/site：页面在当前 beta/ 源码下的字节（完整构建才要求）
  if (manifest.assetsOnly !== true) {
    for (const rel of expectedSite) {
      const srcAbs = safePath(root, `${build.SITE_SOURCE_DIR}/${rel}`);
      const src = srcAbs ? fileInfo(srcAbs) : null;
      if (!src) { siteProblems.push(`beta/${rel}：源码缺失或越界，无法核对页面来源`); continue; }
      const s = Array.isArray(manifest.site) ? manifest.site.find((x) => x && x.rel === rel) : null;
      const landed = present.get(rel);
      if (!s) { siteProblems.push(`${rel}：清单 site 缺少该页面条目`); continue; }
      if (src.sha256 !== s.sha256) {
        siteProblems.push(`beta/${rel}：当前源码 sha256 ${shortHash(src.sha256)} ≠ 清单记录 ${shortHash(s.sha256)}（页面源已变更或清单被改）`);
      } else if (src.bytes !== s.bytes) {
        siteProblems.push(`beta/${rel}：当前源码 ${src.bytes} 字节 ≠ 清单记录 ${s.bytes} 字节`);
      } else if (landed && landed.sha256 !== src.sha256) {
        // 落地文件本身与清单不符会由 artifacts/sha256 报；这里不再重复。
      }
    }
  }

  for (const rel of expectedAssets) {
    const spec = specByRel.get(rel);
    const rec = assets[rel];
    const re = recomputeAssetInputs(spec, { root });
    if (!re.ok) {
      for (const e of re.errors) fpProblems.push(`${rel}：无法按当前源码重算（${e}）`);
      if (currentVersion) reuseProblems.push(`${rel}：--reuse-assets 不能复用（当前源码无法重算：${re.errors[0]}）`);
      continue;
    }
    if (rec) {
      if (JSON.stringify(rec.params) !== JSON.stringify(re.params)) {
        paramProblems.push(`${rel}：清单 params ${JSON.stringify(rec.params)} ≠ 当前规则 ${JSON.stringify(re.params)}`);
      }
      // 指纹两向核对：
      //   (a) 「当前源码按打包器规则重算」vs 清单记录（来源变了吗？）
      //   (b) 「用清单自己记录的 sources/params 按同一算法重算」vs 清单 fingerprint
      //       （清单记录本身被改过/伪造了吗？）——即使在源码未变的机器上做假清单也过不了。
      const recorded = recordSourcesProblems(rec, spec);
      if (rec.fingerprint !== re.fingerprint) {
        const diffs = sourceDiffs(rec, re);
        fpProblems.push(`${rel}：来源指纹与当前源码不一致（${diffs.slice(0, 4).join('；')}）`);
      }
      if (recorded.length) fpProblems.push(`${rel}：${recorded.join('；')}`);
    } else {
      fpProblems.push(`${rel}：清单缺少该条目，无法对比来源指纹`);
    }

    // reuse/verdict：直接用 build-beta 的 assessAssetReuse（--reuse-assets 的门控）问一句：
    // 对「当前源码重算出的指纹 + 包内实际字节 + 当前 package.json 版本」，这份旧清单会不会被盖章复用。
    // 任一条不过 → 标出原因（这样旧包即使静态检查过了，也不能假装 --reuse-assets 还有效）。
    if (currentVersion) {
      const got = present.get(rel);
      const verdict = build.assessAssetReuse({
        manifest,
        spec,
        fingerprint: re.fingerprint,
        currentHash: got ? got.sha256 : null,
        version: currentVersion,
      });
      if (verdict.reusable) reuseOk.push(rel);
      else reuseProblems.push(`${rel}：${reuseReasonText(verdict.reason, rec, got, currentVersion)}`);
    }
  }

  record(checks, 'sources/fingerprint', fpProblems, '17 条资产按当前源码重算的来源指纹与清单一致');
  record(checks, 'sources/params', paramProblems, '17 条资产参数与打包器当前规则一致');
  record(checks, 'sources/site', siteProblems, '6 个页面文件与当前 beta/ 源码 sha256 一致');
  record(checks, 'reuse/verdict', reuseProblems,
    `同版本且自洽：${reuseOk.length}/${expectedAssets.length} 条资产按 assessAssetReuse 规则可被 --reuse-assets 直接复用`);
  return checks;
}

/** 清单记录里的 sources 是否全部在白名单内、哈希合法；返回问题描述（空 = 干净）。 */
function recordSourcesProblems(rec, spec) {
  const p = [];
  if (!rec || !rec.sources || typeof rec.sources !== 'object' || Array.isArray(rec.sources)) return ['清单 sources 缺失或不是对象'];
  for (const [k, h] of Object.entries(rec.sources)) {
    if (k.endsWith('/')) {
      if (!SOURCE_DIRS.includes(k.slice(0, -1))) p.push(`清单来源目录不在白名单：${k}`);
      else if (!isHex64(h)) p.push(`清单来源 ${k} 的哈希不合法`);
      continue;
    }
    if (!isSafeRel(k)) { p.push(`清单来源路径越界或非相对：${JSON.stringify(k)}`); continue; }
    if (!SOURCE_FILES.includes(k) && !SOURCE_DRAFT_PHOTOS.includes(k)) p.push(`清单来源不在白名单：${k}`);
    else if (!isHex64(h)) p.push(`清单来源 ${k} 的哈希不合法`);
  }
  const rf = recordFingerprint(rec, spec);
  if (!rf.ok) p.push(...rf.errors);
  return p;
}

/** 用「清单自己记录的 sources/params」按打包器同一算法重算指纹；用于核对清单自洽。 */
function recordFingerprint(rec, spec) {
  if (!rec || !rec.sources || typeof rec.sources !== 'object' || Array.isArray(rec.sources)) return { ok: false, errors: ['sources 缺失或不是对象'] };
  if (!rec.params || typeof rec.params !== 'object' || Array.isArray(rec.params)) return { ok: false, errors: ['params 缺失或不是对象'] };
  try {
    const fingerprint = build.computeFingerprint({ spec, sources: rec.sources, params: rec.params });
    if (rec.fingerprint !== fingerprint) {
      return { ok: false, errors: [`清单记录的 fingerprint 与「用其自身 sources/params 重算」不一致（记录被改/伪造）`] };
    }
    return { ok: true, fingerprint };
  } catch (e) {
    return { ok: false, errors: [`重算清单记录指纹失败：${e.message}`] };
  }
}

/** 清单 sources 与当前规则重算 sources 的差异描述（相对路径级别）。 */
function sourceDiffs(rec, re) {
  const diffs = [];
  const oldSources = (rec && rec.sources && typeof rec.sources === 'object') ? rec.sources : {};
  for (const k of Object.keys(re.sources)) {
    if (!(k in oldSources)) diffs.push(`当前规则新增来源 ${k}`);
    else if (oldSources[k] !== re.sources[k]) diffs.push(`来源变化 ${k}（清单 ${shortHash(oldSources[k])} → 现在 ${shortHash(re.sources[k])}）`);
  }
  for (const k of Object.keys(oldSources)) if (!(k in re.sources)) diffs.push(`清单来源 ${k} 不在当前规则里`);
  if (!diffs.length) diffs.push('来源集合一致');
  return diffs;
}

function reuseReasonText(reason, rec, got, currentVersion) {
  switch (reason) {
    case 'manifest-missing': return '--reuse-assets 不能复用（清单不可用）';
    case 'version-mismatch': return `--reuse-assets 不能复用（版本不符：清单 ${JSON.stringify(rec?.version?.version ?? rec?.version ?? null)} / package.json ${currentVersion?.version ?? '?'}）`;
    case 'asset-absent': return '--reuse-assets 不能复用（清单缺少该资产条目）';
    case 'sources-changed': return '--reuse-assets 不能复用（当前源码来源指纹与清单不一致）';
    case 'artifact-changed': return `--reuse-assets 不能复用（产物 sha256 不一致：实际 ${got ? shortHash(got.sha256) : '缺失'} / 清单 ${shortHash(rec?.sha256)}）`;
    case 'not-validated': return '--reuse-assets 不能复用（清单 validation.ok 不是 true）';
    default: return `--reuse-assets 不能复用（${reason}）`;
  }
}

// ── 严格核验入口 ────────────────────────────────────────────────────────────────

/**
 * `--verify-sources` 的核验入口。只读、不改包、不执行包内代码。
 * @returns {Promise<{checks:Array, counts:object, failures:Array}>}
 */
export async function verifyBetaSources({ dir, root = build.ROOT } = {}) {
  const checks = [];
  const pkg = path.resolve(dir ?? path.join(root, 'out', 'beta'));
  if (!fs.existsSync(pkg) || !fs.statSync(pkg).isDirectory()) {
    failAll(checks, `发布包目录不存在：${pkg}（先运行 node tools/build-beta.mjs）`);
    // manifest 与 artifacts 属于同一根因，保留全部失败项让报告可读
    return summarize(checks);
  }

  // 1) 读清单（固定包内相对路径）
  const manifestAbs = safePath(pkg, build.MANIFEST_NAME);
  let raw = null;
  let manifest = null;
  let parseError = null;
  try {
    if (!manifestAbs) throw new Error('清单路径越界');
    raw = fs.readFileSync(manifestAbs, 'utf8');
  } catch (e) {
    parseError = `读不到清单 ${build.MANIFEST_NAME}：${e.code || e.message}`;
  }
  if (raw !== null) {
    try { manifest = JSON.parse(raw); } catch (e) { parseError = `清单 ${build.MANIFEST_NAME} 不是合法 JSON：${e.message}`; }
  }

  // 2) 清单形状
  checks.push(...inspectManifest(manifest, { manifestRaw: raw, root }));
  if (parseError) {
    const i = checks.findIndex((c) => c.id === 'manifest/format');
    if (i >= 0) checks[i] = { id: 'manifest/format', status: 'fail', detail: parseError };
  }

  // 3) sources/known：独立于清单，当前源码必须能按打包器规则重算出全部资产来源
  {
    const known = [];
    for (const rel of expectedEntries().assets) {
      const spec = build.ASSET_SPECS.find((s) => s.rel === rel);
      const re = recomputeAssetInputs(spec, { root });
      if (!re.ok) for (const e of re.errors) known.push(`${rel}：${e}`);
    }
    record(checks, 'sources/known', known, '当前源码按打包器同一规则可重算出全部来源，且全部在源码白名单内');
  }

  // 4) 交付文件与来源重算（仅在清单是对象时做逐条对比）
  if (manifest && typeof manifest === 'object' && !Array.isArray(manifest)) {
    let currentVersion = null;
    try { currentVersion = build.readPackageVersion(root); } catch { currentVersion = null; }
    checks.push(...inspectArtifacts({ dir: pkg, manifest, root, currentVersion }));
  } else {
    for (const id of ['sources/fingerprint', 'sources/params', 'sources/site',
      'artifacts/exist', 'artifacts/sha256', 'artifacts/unlisted', 'reuse/verdict']) {
      checks.push({ id, status: 'fail', detail: '清单不可用，无法重算来源与核对字节' });
    }
  }
  return summarize(checks);
}
