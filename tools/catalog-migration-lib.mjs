// 正式迁移 S3/S4 机械库（tools/catalog-migration-shadow.mjs --apply 的实现本体）。
//
// 为什么单独成模块：备份/恢复、源变动检测、仅哈希重冻结（diff 红线 + EOF 保持 + 仅内容变化写盘）、
// revision 重分类许可清单必须能被独立临时目录故障注入测试直接驱动
// （test/catalog-migration-apply.test.mjs），不能只在整脚本 e2e 里验证。
// 本库只被 shadow 工具的 --apply 分支与测试引用；dry-run 路径不经过这里。
//
// 红线（docs/catalog-semantics-migration-plan.md §8 + 独立审查 B1–B5 处置决议）：
//   - S4-1 取证门禁：hash-mismatch / index-stale 之外的失配码必须停；
//     asset-lock-revision-mismatch 仅当逐件命中 REVISION_RECLASS_ALLOWED 显式许可清单（精确 from→to）才放行；
//   - 重冻结 diff 红线：逐文件结构化 diff 只允许 assetLock.parts[].contentHash / .revision 两个路径变化；
//   - 仅内容变化才写盘，并保持原文件 EOF 换行状态（60239.build.plan.json 无 EOF 换行，重序列化不得补）；
//   - 任何失败从备份恢复；恢复后必须 verifyStore + 锁核验自检，恢复自身失败也要接住并上报。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { checkAssetLock } from '../src/core/assets-v1/lock.js';
import { writeAssetStore, verifyStore, readIndex } from '../src/core/assets-v1/store.js';

// 与 lock.js INDEX_SOURCE_FILES 同源的构建输入源文件（仓库相对路径）
export const MIGRATION_SOURCE_FILES = [
  'catalog/parts.json', 'catalog/parts-ldraw.json', 'catalog/colors.json', 'catalog/ldraw/manifest.json',
];

// CRLF 归一哈希（与 lock.js contentSha256 / index.js readRawCatalog 同口径：比内容不比行尾风格）
export function contentSha256Norm(file) {
  const text = fs.readFileSync(file, 'utf8').split('\r\n').join('\n');
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * 迁移窗口的源文件快照：4 个索引登记源 + 构建实际读取的 overrides/fixtures 目录。
 * S1 影子构建与 S3 正式重编译之间任何一处变动都必须显式中止（审查 B2：
 * 否则改动会被静默编入正式库，绕过 S1 的逐件差异分类门禁）。
 */
export function indexSourceHashes(root) {
  const out = {};
  for (const rel of MIGRATION_SOURCE_FILES) {
    const f = path.join(root, rel);
    out[rel] = fs.existsSync(f) ? contentSha256Norm(f) : null;
  }
  for (const dir of ['catalog/assets-v1/overrides', 'catalog/assets-v1/fixtures', 'catalog/assets-v1/fixtures-collision']) {
    const d = path.join(root, dir);
    if (!fs.existsSync(d)) continue;
    for (const name of fs.readdirSync(d).filter((n) => n.endsWith('.json')).sort()) {
      out[`${dir}/${name}`] = contentSha256Norm(path.join(d, name));
    }
  }
  return out;
}

/** 两次快照必须完全一致，否则抛错（列出变动文件）；null↔缺文件视为一致（不存在即 null）。 */
export function assertSourcesUnchanged(a, b, label) {
  const keys = [...new Set([...Object.keys(a || {}), ...Object.keys(b || {})])].sort();
  const changed = keys.filter((k) => (a?.[k] ?? null) !== (b?.[k] ?? null));
  if (changed.length) {
    throw new Error(`源文件在${label}期间发生变动（会被静默编入正式库，按红线中止）：`
      + changed.map((k) => `${k}（${a?.[k] ?? '无'} → ${b?.[k] ?? '无'}）`).join('、'));
  }
}

// ---------------------------------------------------------------- B1：revision 重分类显式许可清单
//
// 决议记录（2026-11-08，独立审查 B1 处置）：60239.build.plan.json taskPackages[0]/[3]/[4] 共 20 件的锁
// 冻结于 r1-extracted（LDraw .dat 自动提取口径），此后这批件在 b6059858/1fa64d60 目录收口工作中被
// 重分类为 r1-curated（精选目录条目：provenance inferred→measured、来源 ldraw-dat→catalog-entry、
// 碰撞单盒→多盒分解）。这是既有的、合法的重分类（git diff HEAD 可复核），不是本迁移引入的内容变化；
// 锁只捕获了旧 revision。处置：revision+contentHash 成对回填 + 专用 diff 红线（仅这两字段可变）+ 取证存档，
// 不放宽 lock.js、不放宽 S4-1 门禁。清单外的任何 revision 变化仍然一律停。
export const REVISION_RECLASS_ALLOWED = Object.fromEntries([
  '11303', '3626b', '73200', '76382', '11208', '11209', '15207', '18892', '22889', '2432',
  '28324', '29119', '29120', '43722a', '43723a', '47456', '52107', '73081', '87609', '93606',
].map((partId) => [partId, { from: 'r1-extracted', to: 'r1-curated' }]));

export function isRevisionReclassAllowed(partId, from, to) {
  const e = REVISION_RECLASS_ALLOWED[String(partId)];
  return Boolean(e && e.from === from && e.to === to);
}

// ---------------------------------------------------------------- 通用：结构化 diff / 仅内容变化写盘

/** 深度差异路径（与 shadow 工具 classifyDiffs 同口径）：'(root)' / 'a.b[i]' / 'k (新增)' / 'k (消失)' */
export function deepDiffPaths(a, b, prefix = '') {
  const out = [];
  if (a === b) return out;
  const aObj = a && typeof a === 'object', bObj = b && typeof b === 'object';
  if (aObj !== bObj || (aObj && (Array.isArray(a) !== Array.isArray(b)))) { out.push(prefix || '(root)'); return out; }
  if (aObj) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const k of [...keys].sort()) {
      const p = prefix ? `${prefix}.${k}` : k;
      if (!(k in a)) out.push(`${p} (新增)`);
      else if (!(k in b)) out.push(`${p} (消失)`);
      else out.push(...deepDiffPaths(a[k], b[k], p));
    }
  } else if (a !== b) out.push(prefix || '(root)');
  return out;
}

/**
 * 仅内容变化才写盘，并保持原文件 EOF 换行状态（审查 B5）。
 * 行尾差异（CRLF↔LF）不算内容变化（不写，避免整文件行尾churn）；真实变化以 LF 落盘。
 * 返回 { changed: boolean, changedPaths: string[] }（changedPaths 为调用方传入的前后对象结构化 diff）。
 */
export function writeIfContentChanged(file, beforeRaw, nextText) {
  const norm = (s) => s.split('\r\n').join('\n');
  if (norm(beforeRaw) === norm(nextText)) return { changed: false, changedPaths: [] };
  fs.writeFileSync(file, nextText, 'utf8');
  return { changed: true };
}

/** 由原文件内容推导重序列化文本应带的 EOF：原文（归一化后）以 \n 结尾才补 \n。 */
export function serializeWithEol(obj, beforeRaw) {
  return JSON.stringify(obj, null, 2) + (beforeRaw.replace(/\r\n/g, '\n').endsWith('\n') ? '\n' : '');
}

// ---------------------------------------------------------------- 锁取证与重冻结（S4）

export function contractFixtureFiles(contractFixturesDir) {
  return fs.readdirSync(contractFixturesDir).filter((n) => n.endsWith('.assembly.brick.json')).sort();
}

function iterLocks({ contractFixturesDir, planFile }) {
  const locks = [];
  for (const name of contractFixtureFiles(contractFixturesDir)) {
    const file = path.join(contractFixturesDir, name);
    const src = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!src.assetLock) continue;
    locks.push({ file, kind: 'contract-fixture', label: name, doc: src, lock: src.assetLock, writeBack: (doc) => { doc.assetLock = src.assetLock; } });
  }
  const plan = JSON.parse(fs.readFileSync(planFile, 'utf8'));
  (plan.taskPackages || []).forEach((tp, i) => {
    if (!tp.assetLock) return;
    locks.push({ file: planFile, kind: 'plan-task-package', label: `60239.taskPackages[${i}]`, doc: plan, lock: tp.assetLock, planObj: plan });
  });
  return locks;
}

/**
 * 对全部冻结锁做取证（S4-1 输入）。每个 finding 含 checkAssetLock 的结论与逐件失配明细
 * （mismatchParts 带锁侧/索引侧 revision 与 contentHash，供重分类许可判定）。
 */
export function lockForensics({ index, repoRoot, contractFixturesDir, planFile }) {
  const findings = [];
  for (const l of iterLocks({ contractFixturesDir, planFile })) {
    const r = checkAssetLock({ assetLock: l.lock }, { index, repoRoot: repoRoot || undefined });
    const byCode = {};
    for (const e of r.errors) byCode[e.code] = (byCode[e.code] || 0) + 1;
    const indexByPart = new Map((index.parts || []).map((e) => [String(e.partId), e]));
    const mismatchParts = [];
    for (const p of l.lock.parts || []) {
      const e = indexByPart.get(String(p.partId));
      if (!e) continue;
      const codes = [];
      if (p.revision !== e.revision) codes.push('asset-lock-revision-mismatch');
      if (p.contentHash !== e.contentHash) codes.push('asset-lock-hash-mismatch');
      if (codes.length) mismatchParts.push({ partId: String(p.partId), codes, lockRevision: p.revision, indexRevision: e.revision });
    }
    findings.push({
      file: l.file, label: l.label, kind: l.kind, ok: r.ok, errorCodes: byCode, mismatchParts,
      parts: (l.lock.parts || []).map((p) => p.partId),
    });
  }
  return findings;
}

/** 汇总当前全部 revision 失配候选（供 S4-1 门禁对许可清单校验）。 */
export function revisionReclassCandidates({ index, contractFixturesDir, planFile }) {
  const out = [];
  for (const f of lockForensics({ index, repoRoot: null, contractFixturesDir, planFile })) {
    for (const m of f.mismatchParts || []) {
      if (m.codes.includes('asset-lock-revision-mismatch')) {
        out.push({ label: f.label, kind: f.kind, partId: m.partId, from: m.lockRevision, to: m.indexRevision });
      }
    }
  }
  return out;
}

/** 门禁校验：所有 revision 失配必须逐件命中显式许可清单（精确 from→to），否则抛错。 */
export function validateRevisionReclass(candidates) {
  const unallowed = candidates.filter((c) => !isRevisionReclassAllowed(c.partId, c.from, c.to));
  if (unallowed.length) {
    throw new Error(`S4 取证异常：存在许可清单外的 revision 变化（${JSON.stringify(unallowed.slice(0, 5))}）。`
      + '重分类必须先核实合法性并显式登记 tools/catalog-migration-lib.mjs 的 REVISION_RECLASS_ALLOWED，禁止在门禁处放宽。');
  }
}

/**
 * S4-2 仅哈希（+显式许可的 revision 成对）重冻结。
 * 红线：逐文件结构化 diff 只允许 assetLock.parts[].contentHash / .revision；仅内容变化才写盘并保持 EOF；
 * 全部完成后逐件断言锁与索引一致（成对回填完整性）。返回 { refrozen, reclassifications, evidenceFile }。
 */
export function refreezeLocks({ index, contractFixturesDir, planFile, evidenceDir, tag }) {
  const refrozen = [];
  const reclassifications = [];
  const indexByPart = new Map((index.parts || []).map((e) => [String(e.partId), e]));
  const RECLASS_PATH_RE = /^(taskPackages\.\d+\.)?assetLock\.parts\.\d+\.(contentHash|revision)$/;
  const locks = iterLocks({ contractFixturesDir, planFile });

  // plan 文件可能承载多个 taskPackage：按文件聚合，一次读、一次 diff、一次写
  const byFile = new Map();
  for (const l of locks) {
    if (!byFile.has(l.file)) byFile.set(l.file, { beforeRaw: fs.readFileSync(l.file, 'utf8'), beforeObj: JSON.parse(fs.readFileSync(l.file, 'utf8')), entries: [] });
    byFile.get(l.file).entries.push(l);
  }

  for (const [file, agg] of byFile) {
    const beforeObj = agg.beforeObj;          // 盘上原样的独立解析（iterLocks 的 doc 是将被就地修改的引用）
    const entryReclass = [];
    for (const l of agg.entries) {
      const beforeLockText = JSON.stringify(l.lock);
      for (const p of l.lock.parts || []) {
        const e = indexByPart.get(String(p.partId));
        if (!e) throw new Error(`重冻结失败：索引缺件 ${p.partId}（${l.label}）`);
        if (e.revision !== p.revision) {
          if (!isRevisionReclassAllowed(p.partId, p.revision, e.revision)) {
            throw new Error(`重冻结红线：${l.label} 的 ${p.partId} revision 变化（${p.revision} → ${e.revision}）`
              + '不在显式许可清单内，禁止仅哈希更新；请先核实重分类合法性并登记 REVISION_RECLASS_ALLOWED');
          }
          entryReclass.push({
            label: l.label, kind: l.kind, partId: String(p.partId),
            lockRevisionBefore: p.revision, indexRevision: e.revision,
            lockHashBefore: p.contentHash, indexContentHash: e.contentHash,
          });
          p.revision = e.revision;   // 成对回填：revision 与 contentHash 必须同时回填，不允许只改其一
        }
        p.contentHash = e.contentHash;
      }
      if (JSON.stringify(l.lock) !== beforeLockText) refrozen.push({ label: l.label, kind: l.kind, file: path.basename(file) });
    }
    // 专用 diff 红线：整文件结构化 diff 只允许 assetLock.parts[].contentHash / .revision 两个路径
    // （deepDiffPaths 数组下标以点号连接，如 assetLock.parts.0.contentHash）
    const mutated = agg.entries[0].doc;
    const paths = deepDiffPaths(beforeObj, mutated);
    const illegal = paths.filter((p) => !RECLASS_PATH_RE.test(p));
    if (illegal.length) {
      throw new Error(`重冻结 diff 红线：${path.basename(file)} 出现 contentHash/revision 之外的结构变化（${illegal.slice(0, 5).join('、')}），停并恢复`);
    }
    const nextText = serializeWithEol(mutated, agg.beforeRaw);
    const w = writeIfContentChanged(file, agg.beforeRaw, nextText);
    if (w.changed) refrozen.push({ file: path.basename(file), kind: 'file', bytesBefore: agg.beforeRaw.length, bytesAfter: nextText.length });
    reclassifications.push(...entryReclass);
  }

  // 成对回填完整性复核：每一锁件必须与索引一致（0 失配）
  for (const l of locks) {
    const r = checkAssetLock({ assetLock: l.lock }, { index, repoRoot: undefined });
    const revisionLeft = r.errors.filter((e) => e.code === 'asset-lock-revision-mismatch').length;
    const hashLeft = r.errors.filter((e) => e.code === 'asset-lock-hash-mismatch').length;
    if (revisionLeft || hashLeft) {
      throw new Error(`重冻结完整性复核失败：${l.label} 仍有 ${revisionLeft} 处 revision、${hashLeft} 处 contentHash 失配`);
    }
  }

  // 取证存档：revision 重分类逐件留痕（审查 B1 处置要求），独立于 shadow-diff.json 保存
  let evidenceFile = null;
  if (reclassifications.length && evidenceDir) {
    fs.mkdirSync(evidenceDir, { recursive: true });
    evidenceFile = path.join(evidenceDir, `revision-reclass-evidence${tag ? `-${tag}` : ''}.json`);
    fs.writeFileSync(evidenceFile, JSON.stringify({
      generatedAt: new Date().toISOString(),
      decision: 'r1-extracted→r1-curated 重分类为目录收口的既有过期态（定义 provenance/来源升级），'
        + '按 B1 处置决议做 revision+contentHash 成对回填；许可清单 REVISION_RECLASS_ALLOWED 精确到件与 from→to',
      entries: reclassifications,
    }, null, 2) + '\n', 'utf8');
  }
  return { refrozen, reclassifications, evidenceFile };
}

// ---------------------------------------------------------------- 备份 / 恢复

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const name of fs.readdirSync(src)) {
    const s = path.join(src, name), d = path.join(dest, name);
    if (fs.statSync(s).isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

/** 完整备份：正式资产目录全部内容 + 两处冻结锁。备份不含工具不触碰的 fixtures-report.json。 */
export function fullBackup({ assetsDir, contractFixturesDir, planFile, backupDir }) {
  fs.mkdirSync(backupDir, { recursive: true });
  for (const rel of ['index.json', 'definitions', 'profiles', 'overrides', 'fixtures', 'fixtures-collision']) {
    const src = path.join(assetsDir, rel);
    if (!fs.existsSync(src)) continue;
    const dest = path.join(backupDir, rel);
    if (fs.statSync(src).isDirectory()) copyDir(src, dest);
    else fs.copyFileSync(src, dest);
  }
  for (const [label, src] of [['contract-fixtures', contractFixturesDir], ['60239-plan', path.dirname(planFile)]]) {
    const dest = path.join(backupDir, '_locks', label);
    fs.mkdirSync(dest, { recursive: true });
    if (label === 'contract-fixtures') {
      for (const n of contractFixtureFiles(contractFixturesDir)) fs.copyFileSync(path.join(contractFixturesDir, n), path.join(dest, n));
    } else {
      fs.copyFileSync(planFile, path.join(dest, path.basename(planFile)));
    }
  }
  return backupDir;
}

/**
 * 从备份恢复。S3 只写 definitions/index/profiles，但 overrides/fixtures/fixtures-collision 也一并还原
 * （对称保险，审查 B3）。锁文件同样还原。
 */
export function restoreFromBackup({ backupDir, assetsDir, contractFixturesDir, planFile }) {
  for (const rel of ['index.json', 'definitions', 'profiles', 'overrides', 'fixtures', 'fixtures-collision']) {
    const src = path.join(backupDir, rel);
    const dest = path.join(assetsDir, rel);
    if (!fs.existsSync(src)) continue;
    fs.rmSync(dest, { recursive: true, force: true });
    if (fs.statSync(src).isDirectory()) copyDir(src, dest);
    else fs.copyFileSync(src, dest);
  }
  const lockBackup = path.join(backupDir, '_locks');
  if (fs.existsSync(lockBackup)) {
    for (const n of fs.readdirSync(path.join(lockBackup, 'contract-fixtures'))) {
      fs.copyFileSync(path.join(lockBackup, 'contract-fixtures', n), path.join(contractFixturesDir, n));
    }
    fs.copyFileSync(path.join(lockBackup, '60239-plan', path.basename(planFile)), planFile);
  }
}

// ---------------------------------------------------------------- 编排：backup → S3 → S4-1 → S4-2（失败即恢复）

/**
 * 正式迁移执行体（--apply 的 S3/S4 全程）。返回 { ok, applyReport }；失败时 applyReport.failure /
 * restored / postRestore / restoreError 全量带回（调用方据此落报告并退出非零）。
 *
 * @param {object} opts {
 *   root,                 // 仓库根（或故障注入沙箱根）
 *   outDir,               // 备份与取证存档目录（正式运行 = out/catalog-migration-shadow）
 *   recordedAt,           // S3 buildIndex recordedAt（与 S1 同值，保证产物可对照）
 *   fixturesDir,          // buildIndex fixturesDir（正式 = catalog/assets-v1/fixtures；沙箱可 null）
 *   sourceHashesAtS1,     // S1 影子构建时的源快照（B2：与 apply 开始时逐文件比对）
 * }
 */
export async function runFormalMigration(opts) {
  const { root, outDir, recordedAt, fixturesDir, sourceHashesAtS1 = null } = opts;
  const assetsDir = path.join(root, 'catalog/assets-v1');
  const contractFixturesDir = path.join(root, 'docs/prd-v2/implementation-A/contracts/fixtures');
  const planFile = path.join(root, 'examples/60239/60239.build.plan.json');
  const applyReport = { backupDir: null, restored: false };
  const tag = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = path.join(outDir, `backup-${tag}`);
  let backupCreated = false;
  try {
    // B2：S1→S3 源哈希三点比对（S1 快照 vs 备份前 vs 备份后）
    const hashesBeforeBackup = indexSourceHashes(root);
    if (sourceHashesAtS1) assertSourcesUnchanged(sourceHashesAtS1, hashesBeforeBackup, 'S1 影子构建 → --apply 开始');
    applyReport.sourceHashes = { s1Compared: Boolean(sourceHashesAtS1), beforeBackupFileCount: Object.keys(hashesBeforeBackup).length };

    fullBackup({ assetsDir, contractFixturesDir, planFile, backupDir });
    backupCreated = true;
    applyReport.backupDir = backupDir;
    const hashesAfterBackup = indexSourceHashes(root);
    assertSourcesUnchanged(hashesBeforeBackup, hashesAfterBackup, '备份过程');
    applyReport.sourceHashes.afterBackupVerified = true;

    // S3：正式重编译（不改 overrides/ —— store.js 既有边界）
    const store = writeAssetStore(root, assetsDir, { force: true, buildOpts: { recordedAt, fixturesDir: fixturesDir ?? 'catalog/assets-v1/fixtures' } });
    const verify2 = verifyStore(assetsDir);
    applyReport.rebuild = { parts: store.partCount, verifyOk: verify2.ok, problemCount: verify2.problemCount, stats: store.stats, buildWarnings: store.buildWarnings };
    if (!verify2.ok || verify2.problemCount !== 0) throw new Error('正式重编译后哈希自检失败');

    // S4-1 取证：新索引下冻结锁必须逐件报失配（锁确实冻结过 + 哈希确实翻转的实证）
    const newIndex = readIndex(assetsDir);
    const forensics = lockForensics({ index: newIndex, repoRoot: root, contractFixturesDir, planFile });
    applyReport.forensics = forensics;
    const mismatched = forensics.filter((f) => f.ok === false);
    if (!mismatched.length) throw new Error('S4 取证异常：新索引下没有任何锁报失配（索引哈希未翻转？），拒绝重冻结');
    const badCodes = mismatched.filter((f) => Object.keys(f.errorCodes || {})
      .some((c) => c !== 'asset-lock-hash-mismatch' && c !== 'asset-lock-index-stale' && c !== 'asset-lock-revision-mismatch'));
    if (badCodes.length) {
      throw new Error(`S4 取证异常：出现许可范围之外的失配码（${JSON.stringify(badCodes.slice(0, 3))}），拒绝重冻结`);
    }
    const candidates = revisionReclassCandidates({ index: newIndex, contractFixturesDir, planFile });
    validateRevisionReclass(candidates);
    applyReport.reclassificationCandidates = candidates;

    // S4-2 仅哈希（+许可重分类成对回填）重冻结 + 专用 diff 红线 + 取证存档 + 0-error 复核
    const refreeze = refreezeLocks({ index: newIndex, contractFixturesDir, planFile, evidenceDir: outDir, tag });
    applyReport.refrozen = refreeze.refrozen;
    applyReport.revisionReclassifications = refreeze.reclassifications;
    applyReport.reclassEvidenceFile = refreeze.evidenceFile ? path.relative(root, refreeze.evidenceFile) : null;
    // 重冻结后复核：必须 0 error
    const after = lockForensics({ index: newIndex, repoRoot: root, contractFixturesDir, planFile });
    applyReport.postRefreeze = after;
    const bad = after.filter((f) => f.ok === false);
    if (bad.length) throw new Error(`重冻结后仍有 ${bad.length} 处锁核验失败：${JSON.stringify(bad.slice(0, 3))}`);
    return { ok: true, applyReport };
  } catch (e) {
    applyReport.failure = String(e.message || e);
    // 备份尚未建立（如源变动检测在写盘前中止）：现场未被动过，直接带回失败
    if (!backupCreated) {
      applyReport.restored = false;
      return { ok: false, error: applyReport.failure, applyReport };
    }
    // B3：恢复后必须验证；恢复自身抛错也要接住并上报（备份目录保留供人工恢复）
    try {
      restoreFromBackup({ backupDir, assetsDir, contractFixturesDir, planFile });
      applyReport.restored = true;
      const v = verifyStore(assetsDir);
      const restoredIndex = readIndex(assetsDir);
      // 恢复后的锁核验不带 repoRoot：源新鲜度（K2 既有过期态）与「恢复是否正确」正交，不得误判
      const locks = lockForensics({ index: restoredIndex, repoRoot: null, contractFixturesDir, planFile });
      applyReport.postRestore = {
        verifyOk: v.ok, problemCount: v.problemCount,
        locksClean: locks.every((x) => x.ok !== false),
        lockFindings: locks.map((x) => ({ label: x.label, ok: x.ok, errorCodes: x.errorCodes })),
      };
      if (!v.ok) applyReport.postRestore.note = `恢复后 verifyStore 未全绿（problemCount=${v.problemCount}），备份保留于 ${backupDir}`;
    } catch (re) {
      applyReport.restored = false;
      applyReport.restoreError = String(re.message || re);
      return {
        ok: false,
        error: `--apply 失败且备份恢复也失败（原始错误：${e.message}；恢复错误：${re.message}）；备份保留于 ${backupDir}`,
        applyReport,
      };
    }
    return { ok: false, error: `--apply 失败，已从备份恢复（${e.message}）`, applyReport };
  }
}
