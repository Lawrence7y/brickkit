#!/usr/bin/env node
// 目录语义迁移：影子重建（S1）+ 覆盖盒真引擎桥接验证（S5b）+ 正式迁移工具链（S3/S4，--apply 门控）。
//
// 方案：docs/catalog-semantics-migration-plan.md §4/§7；S3/S4 实现本体在 tools/catalog-migration-lib.mjs
// （可被 test/catalog-migration-apply.test.mjs 的独立临时目录故障注入测试直接驱动）。
//
// 用法：
//   node tools/catalog-migration-shadow.mjs               # 默认 dry-run：S1 影子重建与逐件差异分类 +
//                                                         # S5b 桥接验证 + S3/S4 全程预演（不写正式目录）
//   node tools/catalog-migration-shadow.mjs --apply       # 执行正式迁移：源哈希三点比对（B2）→ 完整备份 →
//                                                         # 正式重编译（S3）→ 锁失配取证（S4-1）→ 仅哈希/许可重
//                                                         # 分类成对回填重冻结（S4-2）→ 验证；任何一步失败立即
//                                                         # 从备份恢复并做恢复后自检（B3）
//   环境变量 BRICKKIT_MIGRATION_ROOT=<目录> 可把全部读写重定向到沙箱根（仅供故障注入测试使用；
//   正式迁移必须在仓库根运行且不带该变量）。
//
// 红线（方案 §8 + 独立审查 B1–B5 处置决议）：
//   - S1/S2 不改 catalog/assets-v1 原件与任何锁；影子产物全部落 out/catalog-migration-shadow/；
//   - S5b 只在影子目录条目上注入帧换算后的覆盖盒跑 core.validate，不改 core.js、不改 parts.json、
//     不出常驻行为（C2 完整版另行立项）；
//   - 锁失配必须先取证（逐件 asset-lock-hash-mismatch 实证）再重冻结，禁止跳过取证改锁；
//   - 重冻结 diff 红线：逐文件仅 contentHash/revision 两字段变化（revision 仅限 lib 内显式许可清单）；
//   - S1 差异报告 unexpected 非空 → 停（退出码非零），不得带未解释差异进入正式迁移；
//   - 已完成态幂等（B4）：S1 分类零翻转/零意外且全部冻结锁对新索引核验干净 → --apply 显式 no-op 成功。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(process.env.BRICKKIT_MIGRATION_ROOT
  || path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
const APPLY = process.argv.includes('--apply');
const OUT = path.join(ROOT, 'out/catalog-migration-shadow');
const ASSETS_DIR = path.join(ROOT, 'catalog/assets-v1');
const FIXTURES_DIR = 'catalog/assets-v1/fixtures';
const CONTRACT_FIXTURES_DIR = path.join(ROOT, 'docs/prd-v2/implementation-A/contracts/fixtures');
const PLAN_FILE = path.join(ROOT, 'examples/60239/60239.build.plan.json');

const imp = (p) => import(pathToFileURL(path.join(ROOT, p)).href);
const { buildIndex } = await imp('src/core/assets-v1/index.js');
const { writeAssetStore, verifyStore, readIndex } = await imp('src/core/assets-v1/store.js');
const { loadDefinition } = await imp('src/core/assets-v1/index.js');
const { mergeCatalogParts, partBoxes, validate, recompute } = await imp('src/core/core.js');
const { lduBoxesToCoreGridBoxes } = await imp('src/core/assets-v1/units.js');
const { runCollisionFixtures } = await imp('src/core/assets-v1/collision-fixtures.js');
const {
  indexSourceHashes, lockForensics, runFormalMigration,
} = await imp('tools/catalog-migration-lib.mjs');

const readJSON = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const readRootJSON = (rel) => readJSON(path.join(ROOT, rel));

// ---------------------------------------------------------------- S1：影子重建 + 逐件差异分类

// 定义级差异白名单（路径前缀）：一期语义收口 + 预期易变字段；白名单外任何路径差异 → unexpected
const DIFF_WHITELIST = [
  'schemaVersion',                    // 1.0.0 → 1.1.0（一期新增字段所致）
  'contentHash',                      // 全库翻转（source.sha256 纳入哈希的保守取舍）
  'capabilities',                     // A1/A2/B1/B2 语义收口（assumed 19 件、verified 收紧、placeable 新字段）
  'fixtureEvidence',                  // B1 新字段（真实执行的夹具证据）
  'collision.state',                  // 19 件 occupies:false：verified → assumed（A1 预期修正）
  'collision.note',
  'collision.evidence.note',
  'provenance.recordedAt',            // 易变元数据
  'collision.evidence.recordedAt',
];
function diffPaths(a, b, prefix = '') {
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
      else out.push(...diffPaths(a[k], b[k], p));
    }
  } else if (a !== b) out.push(prefix || '(root)');
  return out;
}

function classifyDiffs(diskIndex, diskDefs, built) {
  const parts = [];
  const byCategory = {};
  const unexpected = [];
  const diskByPart = new Map((diskIndex.parts || []).map((e) => [String(e.partId), e]));
  for (const [partId, def] of built.definitions) {
    const diskEntry = diskByPart.get(partId);
    if (!diskEntry) { unexpected.push({ partId, reason: '影子重建出现磁盘索引没有的件' }); continue; }
    const diskDef = diskDefs.get(partId);
    if (!diskDef) { unexpected.push({ partId, reason: '磁盘 definitions/<id>.json 缺失' }); continue; }
    const paths = diffPaths(diskDef, def);
    const nonWhitelisted = paths.filter((p) => !DIFF_WHITELIST.some((w) => p === w || p.startsWith(`${w}.`) || p.startsWith(`${w} `)));
    const categories = new Set();
    if (paths.some((p) => p === 'schemaVersion')) categories.add('schema-version');
    if (paths.some((p) => p === 'contentHash')) categories.add('content-hash-flip');
    for (const p of paths) {
      if (p === 'collision.state' || p.startsWith('collision.state ')) categories.add('collision-assumed');
      if (p.startsWith('fixtureEvidence')) categories.add('fixture-evidence');
      if (p.startsWith('capabilities.assemble') && /verifiedConnectorTypes/.test(p)) categories.add('verified-types');
      if (p.startsWith('capabilities.assemble') && /(placeableConnectorTypes|connectorTypes|state|note)/.test(p)) categories.add('capabilities-new-fields');
      if (p.startsWith('capabilities.collide')) categories.add('capabilities-collide');
    }
    if (nonWhitelisted.length) {
      categories.clear();
      categories.add('unexpected');
      unexpected.push({ partId, reason: '白名单外差异', paths: nonWhitelisted });
    }
    for (const c of categories) byCategory[c] = (byCategory[c] || 0) + 1;
    parts.push({ partId, categories: [...categories].sort(), diffPaths: paths.slice(0, 12), diffPathCount: paths.length });
  }
  for (const e of (diskIndex.parts || [])) {
    if (!built.definitions.has(String(e.partId))) unexpected.push({ partId: e.partId, reason: '磁盘索引有而影子重建没有的件（定义文件集合必须不变）' });
  }
  return { parts, byCategory, unexpected };
}

// ---------------------------------------------------------------- S5b：覆盖盒 → 真引擎桥接验证

function bridgeValidate(cat, effective4740BoxesLdu) {
  const size = cat.parts['4740'].size;
  const gridBoxes = lduBoxesToCoreGridBoxes(effective4740BoxesLdu, size);
  const catBridged = { ...cat, parts: { ...cat.parts, '4740': { ...cat.parts['4740'], boxes: gridBoxes } } };
  const mk = (parts) => ({ name: 'catalog-migration-bridge', parts });
  // P1：60239 p165/p166 同参复刻（锥件带 mount+snap：mount 使 isSnotLike 放宽半格 at，snap 由 recompute 复算）。
  // recompute 与 core.validate 同一套 snap 语义，此处只做定位复算，不改变校验口径。
  const dish60239 = { id: 'd1', part: '4740', color: 0, at: [14, 0, 5], rot: 0, up: '+y', snot: 0, step: 1 };
  const cone60239 = { id: 'c1', part: '59900', color: 0, at: [14.5, 1, 5.5], rot: 0, up: '+y', snot: 0, step: 2, mount: 'd1', snap: { on: 'd1', stud: 0, receptor: 0 } };
  // N1/N2：碟置于原点，3001 同层实体共位（整数格，无 mount/snap）
  const dish0 = { id: 'd1', part: '4740', color: 0, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 1 };
  const brick = { id: 'b1', part: '3001', color: 0, at: [-1, 0, 0], rot: 0, up: '+y', snot: 0, step: 2 };
  const overlapsOf = (r) => [...(r.errors || []), ...(r.warnings || [])].filter((e) => e.code === 'overlap');
  const run = (model, catalog) => {
    recompute(model, catalog);
    const r = validate(model, catalog);
    const ovs = overlapsOf(r);
    return { ok: r.ok, errors: (r.errors || []).length, overlaps: ovs.length, firstOverlap: ovs[0]?.msg || null };
  };
  return {
    injectedCoreBoxes: gridBoxes,
    P1_bridged_coneInBowl: run(mk([dish60239, cone60239]), catBridged),  // 期望 0 error / 0 overlap
    P1_unbridged_control: run(mk([dish60239, cone60239]), cat),          // 引擎单盒口径（信息项）
    N1_bridged_brickThroughDish: run(mk([dish0, brick]), catBridged),    // 期望 overlap ≥ 1
    N2_unbridged_enginePin: run(mk([dish0, brick]), cat),                // 期望 overlap ≥ 1（引擎口径未变）
  };
}

// ---------------------------------------------------------------- 主流程

fs.mkdirSync(OUT, { recursive: true });
const report = { generatedAt: new Date().toISOString(), mode: APPLY ? 'apply' : 'dry-run', root: path.relative(ROOT, '.') || '.' };
let exitCode = 0;
try {
  // —— B2：S1 影子构建前的源文件快照（与 --apply 开始时三点比对，防中途变动被静默编入正式库）——
  report.sourceHashes = { atS1: indexSourceHashes(ROOT) };

  // —— S1：影子重建（与 assets compile --fixtures 同参，内存构建，另落影子目录）——
  const t0 = Date.now();
  const built = buildIndex(ROOT, { recordedAt: new Date().toISOString(), fixturesDir: FIXTURES_DIR });
  report.shadowBuild = {
    elapsedMs: Date.now() - t0,
    parts: built.stats.parts,
    stats: built.stats,
    buildWarnings: built.buildWarnings,
  };

  // 磁盘现状（原件只读）
  const diskIndex = readIndex(ASSETS_DIR);
  const diskDefs = new Map();
  for (const e of diskIndex.parts || []) {
    const f = path.join(ASSETS_DIR, 'definitions', `${e.partId}.json`);
    if (fs.existsSync(f)) diskDefs.set(String(e.partId), readJSON(f));
  }
  const classification = classifyDiffs(diskIndex, diskDefs, built);
  report.s1Diff = {
    byCategory: classification.byCategory,
    unexpected: classification.unexpected,
    parts: classification.parts,
  };

  // 影子目录落盘（git 忽略产物）+ 哈希自检 + 旧索引归档（供 S4 diff）
  const shadowDir = path.join(OUT, 'assets-v1');
  const storeRes = writeAssetStore(ROOT, shadowDir, { force: true, built, buildOpts: { recordedAt: report.generatedAt, fixturesDir: FIXTURES_DIR } });
  const verify = verifyStore(shadowDir);
  fs.copyFileSync(path.join(ASSETS_DIR, 'index.json'), path.join(OUT, 'index.before.json'));
  report.shadowStore = {
    dir: path.relative(ROOT, shadowDir),
    parts: storeRes.partCount,
    indexBytes: storeRes.indexBytes,
    verify: { ok: verify.ok, checked: verify.checked, problemCount: verify.problemCount },
  };
  if (!verify.ok || verify.problemCount !== 0) throw new Error('影子目录哈希自检失败');
  if (classification.unexpected.length) throw new Error(`S1 差异报告 unexpected=${classification.unexpected.length} 非空（见 shadow-diff.json），按红线停止`);

  // —— S5b：覆盖盒 → 真引擎桥接验证（影子行为，不改常驻）——
  const def4740 = loadDefinition(shadowDir, '4740', { overridesDir: path.join(ASSETS_DIR, 'overrides') });
  if (def4740.collision?.units !== 'ldu') throw new Error('S5b 前置失败：4740 生效覆盖条目不是 units=ldu（S2 未完成？）');
  const curated = readRootJSON('catalog/parts.json');
  const ext = readRootJSON('catalog/parts-ldraw.json');
  const cat = { parts: mergeCatalogParts(ext.parts, curated.parts), colors: readRootJSON('catalog/colors.json').colors };
  const bridge = bridgeValidate(cat, def4740.collision.boxes);
  report.s5bBridge = bridge;
  const bridgeOk = bridge.P1_bridged_coneInBowl.overlaps === 0 && bridge.P1_bridged_coneInBowl.errors === 0
    && bridge.N1_bridged_brickThroughDish.overlaps >= 1 && bridge.N2_unbridged_enginePin.overlaps >= 1;
  report.s5bBridge.ok = bridgeOk;

  // —— 盒级/接口夹具真实执行（资产层执行器）——
  const collisionFixtures = runCollisionFixtures(path.join(ASSETS_DIR, 'fixtures-collision'), {
    parts: cat.parts,
    effectiveCollisionOf: (id) => {
      const d = loadDefinition(shadowDir, id, { overridesDir: path.join(ASSETS_DIR, 'overrides') });
      return { boxesLdu: d.collision.boxes, size: d.geometry.sizeStud };
    },
  });
  report.collisionFixtures = {
    counted: collisionFixtures.counted, cases: collisionFixtures.cases,
    warnings: collisionFixtures.warnings,
    results: collisionFixtures.results.map((r) => ({ caseId: r.caseId, expect: r.expect, overlapped: r.overlapped, matched: r.matched })),
  };
  if (collisionFixtures.counted !== collisionFixtures.cases || collisionFixtures.warnings.length) {
    throw new Error(`盒级夹具未全部通过：${collisionFixtures.counted}/${collisionFixtures.cases}，warnings=${JSON.stringify(collisionFixtures.warnings)}`);
  }

  // —— S4 取证预演（dry-run 与 --apply 共用）：用影子索引对全部冻结锁做取证 ——
  const previewIndex = built.index;
  report.s4ForensicsAgainstShadow = lockForensics({ index: previewIndex, repoRoot: ROOT, contractFixturesDir: CONTRACT_FIXTURES_DIR, planFile: PLAN_FILE });
  report.s4Preview = {
    note: '预演 = 用影子索引对全部冻结锁做取证；--apply 才会写正式目录与锁文件',
    hashMismatchFindings: report.s4ForensicsAgainstShadow.filter((f) => (f.errorCodes || {})['asset-lock-hash-mismatch']).length,
    revisionMismatchFindings: report.s4ForensicsAgainstShadow.filter((f) => (f.errorCodes || {})['asset-lock-revision-mismatch']).length,
    totalFindings: report.s4ForensicsAgainstShadow.length,
  };

  if (APPLY) {
    // —— B4 幂等已完成态：S1 分类零翻转/零意外 且 全部冻结锁对新索引核验干净 → 显式 no-op 成功，
    // 不备份、不重编译、不重冻结（避免对 4609 份定义做无意义的 recordedAt churn）。 ——
    const flips = classification.byCategory['content-hash-flip'] || 0;
    const locksCleanAgainstNewIndex = report.s4ForensicsAgainstShadow.length > 0
      && report.s4ForensicsAgainstShadow.every((f) => f.ok !== false);
    if (classification.unexpected.length === 0 && flips === 0 && locksCleanAgainstNewIndex) {
      report.apply = {
        alreadyMigrated: true,
        note: '正式目录已是当前构建口径（S1 分类零 content-hash-flip、零 unexpected）且全部冻结锁核验干净：'
          + '无需迁移，未做备份/重编译/重冻结（幂等 no-op，重复 --apply 安全）',
        forensicsCleanFindings: report.s4ForensicsAgainstShadow.length,
      };
    } else {
      // —— 正式迁移：备份 → S3 → S4-1 → S4-2，失败即恢复（实现本体在 catalog-migration-lib.mjs）——
      const res = await runFormalMigration({
        root: ROOT,
        outDir: OUT,
        recordedAt: report.generatedAt,
        fixturesDir: FIXTURES_DIR,
        sourceHashesAtS1: report.sourceHashes.atS1,
      });
      report.apply = res.applyReport;
      if (!res.ok) throw new Error(res.error || report.apply.failure || '--apply 失败');
    }
  }

  report.ok = true;
} catch (e) {
  report.ok = false;
  report.error = String(e.message || e);
  exitCode = 1;
}
const reportFile = path.join(OUT, 'shadow-diff.json');
fs.writeFileSync(reportFile, JSON.stringify(report, null, 2) + '\n', 'utf8');
console.log(JSON.stringify({
  ok: report.ok,
  mode: report.mode,
  report: path.relative(ROOT, reportFile),
  shadowBuild: report.shadowBuild ? { parts: report.shadowBuild.parts, stats: report.shadowBuild.stats, buildWarnings: report.shadowBuild.buildWarnings } : undefined,
  s1: report.s1Diff ? { byCategory: report.s1Diff.byCategory, unexpected: report.s1Diff.unexpected.length } : undefined,
  s5b: report.s5bBridge ? { ok: report.s5bBridge.ok, P1: report.s5bBridge.P1_bridged_coneInBowl, N1: report.s5bBridge.N1_bridged_brickThroughDish, N2: report.s5bBridge.N2_unbridged_enginePin } : undefined,
  collisionFixtures: report.collisionFixtures ? `${report.collisionFixtures.counted}/${report.collisionFixtures.cases}` : undefined,
  s4Preview: report.s4Preview ? { hashMismatchFindings: report.s4Preview.hashMismatchFindings, revisionMismatchFindings: report.s4Preview.revisionMismatchFindings, totalFindings: report.s4Preview.totalFindings } : undefined,
  apply: report.apply ? {
    backup: report.apply.backupDir, refrozen: (report.apply.refrozen || []).length,
    alreadyMigrated: report.apply.alreadyMigrated === true,
    revisionReclassifications: (report.apply.revisionReclassifications || []).length,
    restored: report.apply.restored, failure: report.apply.failure,
  } : undefined,
  error: report.error,
}, null, 1));
process.exit(exitCode);
