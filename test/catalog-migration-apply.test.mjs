// 正式迁移 S3/S4 机械的独立临时目录故障注入测试。
//
// 被测对象是 --apply 的真实接线本体 tools/catalog-migration-lib.mjs（tools/catalog-migration-shadow.mjs
// --apply 的实现），以及真实 CLI 脚本（spawn 级，经 BRICKKIT_MIGRATION_ROOT 重定向到沙箱根）。
// 覆盖四条必须真实接线的机制（独立审查 B1–B5 处置决议）：
//   1. 备份/恢复（B3）：fullBackup → 破坏现场 → restoreFromBackup 字节级还原 + 恢复后自检；
//   2. 源变动检测（B2）：S1 快照与 apply 开始时不一致 → 在任何写盘前中止；
//   3. 仅哈希迁移（B5）：重冻结逐文件结构化 diff 只允许 contentHash/revision、仅内容变化才写盘、
//      EOF 换行状态保持（60239.build.plan.json 无 EOF 换行不得被补出）；
//   4. revision 重分类显式许可（B1）：许可清单内 revision+contentHash 成对回填 + 取证存档；
//      清单外一律停并从备份恢复。
// 全部沙箱位于 os.tmpdir() 独立目录，不触碰仓库正式 catalog/锁/索引。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import {
  MIGRATION_SOURCE_FILES, indexSourceHashes, assertSourcesUnchanged,
  refreezeLocks, fullBackup, restoreFromBackup, deepDiffPaths,
  runFormalMigration, isRevisionReclassAllowed, REVISION_RECLASS_ALLOWED,
} from '../tools/catalog-migration-lib.mjs';
import { writeAssetStore, readIndex } from '../src/core/assets-v1/store.js';
import { buildAssetLock } from '../src/core/assets-v1/lock.js';
import { mergeCatalogParts } from '../src/core/core.js';

const REPO = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const readJSON = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const hashBuf = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function mktmp(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `bk-mig-${name}-`));
}

/** 递归快照目录：Map<相对路径, sha256>，用于字节级前后对比 */
function snapDir(dir, prefix = '') {
  const out = new Map();
  if (!fs.existsSync(dir)) return out;
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    const rel = prefix ? `${prefix}/${name}` : name;
    if (fs.statSync(p).isDirectory()) for (const [k, v] of snapDir(p, rel)) out.set(k, v);
    else out.set(rel, hashBuf(fs.readFileSync(p)));
  }
  return out;
}

const OLD1 = '1'.repeat(64), OLD2 = '2'.repeat(64), OLD3 = '3'.repeat(64);   // 锁冻结时的旧哈希
const H1 = 'a'.repeat(64), H2 = 'b'.repeat(64), H3 = 'c'.repeat(64);         // 重编译后的新哈希
function fakeIndex(parts) {
  return {
    format: 'brickkit-asset-index', version: '1.0.0', profileId: 'default-2026-10-26',
    generatedAt: '2026-11-01T00:00:00.000Z',
    parts: parts.map(([partId, revision, contentHash]) => ({
      partId, revision, contentHash, definitionFile: `definitions/${partId}.json`,
      aliases: [], capabilities: {}, connectorCount: 1, sourceType: 'curated',
    })),
  };
}
const NEW_INDEX = fakeIndex([
  ['3001', 'r1-curated', H1],      // 哈希翻转（锁里是 OLD1）
  ['3020', 'r1-curated', H2],      // 哈希翻转（锁里是 OLD2）
  ['11303', 'r1-curated', H3],     // 哈希翻转 + 供重分类用例
]);

/** 组装一个最小锁沙箱：1 份契约夹具（带 EOF 换行）+ 1 份 60239 计划（无 EOF 换行，与真实文件一致） */
function mkLockSandbox(root, { lockRevision3001 = 'r1-curated', lockRevision11303 = null } = {}) {
  const fixDir = path.join(root, 'docs/prd-v2/implementation-A/contracts/fixtures');
  fs.mkdirSync(fixDir, { recursive: true });
  fs.mkdirSync(path.dirname(path.join(root, 'examples/60239/60239.build.plan.json')), { recursive: true });
  const mkLock = (parts) => ({ profileId: 'default-2026-10-26', indexVersion: '1.0.0', parts });
  const fixtureLock = mkLock([
    { partId: '3001', revision: lockRevision3001, contentHash: OLD1 },
    { partId: '3020', revision: 'r1-curated', contentHash: OLD2 },
  ]);
  fs.writeFileSync(path.join(fixDir, 'positive-x.assembly.brick.json'),
    JSON.stringify({ meta: { name: 'x' }, placements: [], assetLock: fixtureLock }, null, 2) + '\n', 'utf8');
  const plan = {
    taskPackages: [
      { id: 0, assetLock: mkLock([{ partId: '3020', revision: 'r1-curated', contentHash: OLD2 }]) },
      ...(lockRevision11303
        ? [{ id: 1, assetLock: mkLock([{ partId: '11303', revision: lockRevision11303, contentHash: OLD3 }]) }]
        : []),
    ],
  };
  fs.writeFileSync(path.join(root, 'examples/60239/60239.build.plan.json'), JSON.stringify(plan, null, 2), 'utf8');
  return { fixDir, planFile: path.join(root, 'examples/60239/60239.build.plan.json') };
}

// ---------------------------------------------------------------- W1：源变动检测（B2）

test('[W1] indexSourceHashes/assertSourcesUnchanged：同内容 CRLF↔LF 视为一致；内容变动逐文件点名并中止', () => {
  const root = mktmp('w1');
  fs.mkdirSync(path.join(root, 'catalog'), { recursive: true });
  fs.writeFileSync(path.join(root, 'catalog/parts.json'), '{"parts":{}}\n', 'utf8');
  const h1 = indexSourceHashes(root);
  assert.equal(Object.keys(h1).length, MIGRATION_SOURCE_FILES.length, '4 个登记源都必须出现（缺失记 null）');
  // 同内容不同行尾：语义一致不得误报
  fs.writeFileSync(path.join(root, 'catalog/parts.json'), '{"parts":{}}\r\n', 'utf8');
  assert.doesNotThrow(() => assertSourcesUnchanged(h1, indexSourceHashes(root), '行尾差异'));
  // 内容变动：必须逐文件点名
  fs.writeFileSync(path.join(root, 'catalog/parts.json'), '{"parts":{"3001":{}}}\n', 'utf8');
  assert.throws(() => assertSourcesUnchanged(h1, indexSourceHashes(root), 'S1 → S3'), /catalog\/parts\.json/);
});

test('[W1b] overrides/fixtures 目录纳入源快照（S2 教训：覆盖条目也是构建输入）', () => {
  const root = mktmp('w1b');
  fs.mkdirSync(path.join(root, 'catalog/assets-v1/overrides'), { recursive: true });
  fs.writeFileSync(path.join(root, 'catalog/assets-v1/overrides/4740.json'), '[]\n', 'utf8');
  const h = indexSourceHashes(root);
  assert.ok('catalog/assets-v1/overrides/4740.json' in h, 'overrides 条目必须在快照内');
  fs.writeFileSync(path.join(root, 'catalog/assets-v1/overrides/4740.json'), '[{}]\n', 'utf8');
  assert.throws(() => assertSourcesUnchanged(h, indexSourceHashes(root), '覆盖条目变动'), /overrides\/4740\.json/);
});

// ---------------------------------------------------------------- W2：仅哈希重冻结（B5 diff 红线 + EOF 保持 + 仅内容变化写盘）

test('[W2] refreezeLocks 仅哈希：只回填 contentHash、revision 不动、EOF 保持、无变化不写盘、diff 红线成立', () => {
  const root = mktmp('w2');
  const { fixDir, planFile } = mkLockSandbox(root);
  const fixtureFile = path.join(fixDir, 'positive-x.assembly.brick.json');
  const planBefore = fs.readFileSync(planFile, 'utf8');
  assert.equal(planBefore.endsWith('\n'), false, '沙箱计划文件须与真实 60239.build.plan.json 一致（无 EOF 换行）');

  const res = refreezeLocks({ index: NEW_INDEX, contractFixturesDir: fixDir, planFile, evidenceDir: path.join(root, 'out'), tag: 'w2' });
  // OLD2→H2 被回填；3001 OLD1→H1 同步回填；revision 全程不动
  const afterFixture = readJSON(fixtureFile);
  assert.equal(afterFixture.assetLock.parts.find((p) => p.partId === '3020').contentHash, H2);
  assert.equal(afterFixture.assetLock.parts.find((p) => p.partId === '3001').contentHash, H1);
  assert.equal(afterFixture.assetLock.parts.find((p) => p.partId === '3020').revision, 'r1-curated', '仅哈希模式 revision 不得动');
  // EOF 保持：计划文件仍无 EOF 换行，夹具仍以 \n 结尾
  const planAfterRaw = fs.readFileSync(planFile, 'utf8');
  assert.equal(planAfterRaw.endsWith('\n'), false, 'B5：原文无 EOF 换行，重序列化不得补出');
  assert.equal(fs.readFileSync(fixtureFile, 'utf8').endsWith('\n'), true, '原文有 EOF 换行必须保持');
  // 字节级：结构化 diff 只允许 contentHash 路径
  const planDiff = deepDiffPaths(JSON.parse(planBefore), JSON.parse(planAfterRaw));
  assert.deepEqual(planDiff, ['taskPackages.0.assetLock.parts.0.contentHash']);
  // 幂等：同索引再跑一遍 → 零写盘（字节与 mtime 都不变）
  const st1 = fs.statSync(planFile);
  const res2 = refreezeLocks({ index: NEW_INDEX, contractFixturesDir: fixDir, planFile, evidenceDir: path.join(root, 'out'), tag: 'w2b' });
  const st2 = fs.statSync(planFile);
  assert.equal(fs.readFileSync(planFile, 'utf8'), planAfterRaw, '重复重冻结不得改变字节');
  assert.equal(st2.mtimeMs, st1.mtimeMs, '无内容变化必须跳过写盘（B5 仅内容变化才写）');
  assert.equal(res2.refrozen.length, 0, '第二次不得有任何 refrozen 记录');
  assert.equal(res.reclassifications.length, 0, '纯哈希场景无重分类');
});

test('[W3] 许可清单内重分类：revision+contentHash 成对回填 + 取证存档 + diff 红线允许这两字段', () => {
  const root = mktmp('w3');
  const { fixDir, planFile } = mkLockSandbox(root, { lockRevision11303: 'r1-extracted' });
  const planBefore = JSON.parse(fs.readFileSync(planFile, 'utf8'));
  const res = refreezeLocks({ index: NEW_INDEX, contractFixturesDir: fixDir, planFile, evidenceDir: path.join(root, 'out'), tag: 'w3' });
  assert.equal(res.reclassifications.length, 1);
  assert.equal(res.reclassifications[0].partId, '11303');
  assert.equal(res.reclassifications[0].lockRevisionBefore, 'r1-extracted');
  assert.ok(res.evidenceFile && fs.existsSync(res.evidenceFile), '重分类必须落取证存档');
  const ev = readJSON(res.evidenceFile);
  assert.equal(ev.entries[0].indexContentHash, H3);
  const planAfter = JSON.parse(fs.readFileSync(planFile, 'utf8'));
  const p11303 = planAfter.taskPackages[1].assetLock.parts[0];
  assert.equal(p11303.revision, 'r1-curated', '成对回填：revision 更新');
  assert.equal(p11303.contentHash, H3, '成对回填：contentHash 同步更新');
  const paths = deepDiffPaths(planBefore, planAfter);
  assert.ok(paths.every((x) => /^taskPackages\.\d+\.assetLock\.parts\.\d+\.(contentHash|revision)$/.test(x)),
    `diff 红线：只允许 contentHash/revision，实际 ${JSON.stringify(paths)}`);
  // 许可清单断言（B1 决议：20 件 r1-extracted→r1-curated）
  assert.equal(Object.keys(REVISION_RECLASS_ALLOWED).length, 20);
  assert.equal(isRevisionReclassAllowed('2432', 'r1-extracted', 'r1-curated'), true);
  assert.equal(isRevisionReclassAllowed('2432', 'r1-curated', 'r1-extracted'), false, '反向不允许');
  assert.equal(isRevisionReclassAllowed('3001', 'r1-extracted', 'r1-curated'), false, '清单外零件不允许');
});

test('[W4] 许可清单外的 revision 变化必须停（不得仅哈希更新、不得静默放行、不得写盘）', () => {
  const root = mktmp('w4');
  const { fixDir, planFile } = mkLockSandbox(root, { lockRevision3001: 'r9-bogus' });
  const beforePlan = fs.readFileSync(planFile, 'utf8');
  const beforeFixture = fs.readFileSync(path.join(fixDir, 'positive-x.assembly.brick.json'), 'utf8');
  assert.throws(() => refreezeLocks({ index: NEW_INDEX, contractFixturesDir: fixDir, planFile, evidenceDir: path.join(root, 'out'), tag: 'w4' }),
    /r9-bogus/, '必须点名清单外的 revision 值');
  assert.equal(fs.readFileSync(planFile, 'utf8'), beforePlan, '拒绝时计划文件不得写盘');
  assert.equal(fs.readFileSync(path.join(fixDir, 'positive-x.assembly.brick.json'), 'utf8'), beforeFixture, '拒绝时夹具不得写盘');
});

// ---------------------------------------------------------------- W5：备份/恢复（B3）

test('[W5] fullBackup/restoreFromBackup：破坏现场后字节级还原（含 overrides/fixtures 对称还原、多余文件清除）', () => {
  const root = mktmp('w5');
  const assetsDir = path.join(root, 'catalog/assets-v1');
  for (const d of ['definitions', 'profiles', 'overrides', 'fixtures', 'fixtures-collision']) fs.mkdirSync(path.join(assetsDir, d), { recursive: true });
  fs.writeFileSync(path.join(assetsDir, 'index.json'), '{"parts":[]}\n', 'utf8');
  fs.writeFileSync(path.join(assetsDir, 'definitions/3001.json'), '{"partId":"3001"}\n', 'utf8');
  fs.writeFileSync(path.join(assetsDir, 'definitions/3020.json'), '{"partId":"3020"}\n', 'utf8');
  fs.writeFileSync(path.join(assetsDir, 'profiles/default-2026-10-26.json'), '{"profileId":"default-2026-10-26"}\n', 'utf8');
  fs.writeFileSync(path.join(assetsDir, 'overrides/4740.json'), '[]\n', 'utf8');
  fs.writeFileSync(path.join(assetsDir, 'fixtures/3020.json'), '[]\n', 'utf8');
  fs.writeFileSync(path.join(assetsDir, 'fixtures-collision/4740.json'), '[]\n', 'utf8');
  const { fixDir, planFile } = mkLockSandbox(root);
  const fixtureFile = path.join(fixDir, 'positive-x.assembly.brick.json');
  const before = {
    assets: snapDir(assetsDir),
    fixture: hashBuf(fs.readFileSync(fixtureFile)),
    plan: hashBuf(fs.readFileSync(planFile)),
  };
  const backupDir = fullBackup({ assetsDir, contractFixturesDir: fixDir, planFile, backupDir: path.join(root, 'out/backup-x') });
  assert.ok(fs.existsSync(path.join(backupDir, 'index.json')), '备份必须含 index.json');
  assert.ok(fs.existsSync(path.join(backupDir, 'overrides/4740.json')), '备份必须含 overrides（对称保险）');
  assert.ok(fs.existsSync(path.join(backupDir, '_locks/60239-plan')), '备份必须含计划锁');
  // 破坏现场：改写、删除、新增
  fs.writeFileSync(path.join(assetsDir, 'index.json'), '{"parts":["corrupted"]}\n', 'utf8');
  fs.rmSync(path.join(assetsDir, 'definitions/3001.json'));
  fs.writeFileSync(path.join(assetsDir, 'definitions/ZZ-extra.json'), '{"partId":"ZZ"}\n', 'utf8');
  fs.writeFileSync(path.join(assetsDir, 'overrides/4740.json'), '[{"tampered":true}]\n', 'utf8');
  fs.writeFileSync(fixtureFile, '{"tampered":true}\n', 'utf8');
  fs.writeFileSync(planFile, '{"taskPackages":[]}', 'utf8');
  restoreFromBackup({ backupDir, assetsDir, contractFixturesDir: fixDir, planFile });
  const afterAssets = snapDir(assetsDir);
  assert.equal(afterAssets.size, before.assets.size, `恢复后文件集合必须一致（新增的 ZZ-extra 必须被清除）`);
  for (const [k, v] of before.assets) assert.equal(afterAssets.get(k), v, `恢复后 ${k} 必须字节级一致`);
  assert.equal(hashBuf(fs.readFileSync(fixtureFile)), before.fixture, '锁夹具必须字节级还原');
  assert.equal(hashBuf(fs.readFileSync(planFile)), before.plan, '计划锁必须字节级还原');
});

// ---------------------------------------------------------------- E：runFormalMigration 合成目录集成（备份→S3→S4-1→S4-2→恢复）

/** 合成沙箱：真实合并定义中的相关件 → 小目录；pre-state 无夹具构建（锁冻结基准），apply 带夹具 → 哈希翻转 */
function mkSyntheticRepo(root, { withFixtures = true } = {}) {
  const curated = readJSON(path.join(REPO, 'catalog/parts.json'));
  const ext = readJSON(path.join(REPO, 'catalog/parts-ldraw.json'));
  const merged = mergeCatalogParts(ext.parts, curated.parts);
  const wanted = ['3001', '3020', '4740', '59900', '11209'];
  const parts = Object.fromEntries(wanted.map((id) => [id, merged[id]]));
  for (const id of wanted) assert.ok(parts[id], `合成目录缺件 ${id}`);
  fs.mkdirSync(path.join(root, 'catalog'), { recursive: true });
  fs.writeFileSync(path.join(root, 'catalog/parts.json'), JSON.stringify({ parts }, null, 2) + '\n', 'utf8');
  // shadow 工具 S5b 无条件读取 parts-ldraw.json（readRootJSON），沙箱给空集即可
  fs.writeFileSync(path.join(root, 'catalog/parts-ldraw.json'), JSON.stringify({ parts: {} }, null, 2) + '\n', 'utf8');
  fs.copyFileSync(path.join(REPO, 'catalog/colors.json'), path.join(root, 'catalog/colors.json'));
  const assetsDir = path.join(root, 'catalog/assets-v1');
  if (withFixtures) {
    fs.mkdirSync(path.join(assetsDir, 'fixtures'), { recursive: true });
    fs.copyFileSync(path.join(REPO, 'catalog/assets-v1/fixtures/3020.json'), path.join(assetsDir, 'fixtures/3020.json'));
    fs.copyFileSync(path.join(REPO, 'catalog/assets-v1/fixtures/4740.json'), path.join(assetsDir, 'fixtures/4740.json'));
  }
  // pre-state：无夹具构建（写盘为「迁移前」正式目录）
  writeAssetStore(root, assetsDir, { force: true, buildOpts: { recordedAt: '2026-11-01T00:00:00.000Z' } });
  const preIndex = readIndex(assetsDir);
  // 冻结锁：契约夹具 + 计划（计划无 EOF 换行，与真实一致）
  const fixDir = path.join(root, 'docs/prd-v2/implementation-A/contracts/fixtures');
  fs.mkdirSync(fixDir, { recursive: true });
  const lockA = buildAssetLock(preIndex, ['3001', '3020']);
  const lockB = buildAssetLock(preIndex, ['4740']);
  assert.equal(lockA.missing.length, 0);
  fs.writeFileSync(path.join(fixDir, 'positive-x.assembly.brick.json'),
    JSON.stringify({ meta: { name: 'x' }, placements: [], assetLock: lockA.assetLock }, null, 2) + '\n', 'utf8');
  fs.mkdirSync(path.join(root, 'examples/60239'), { recursive: true });
  fs.writeFileSync(path.join(root, 'examples/60239/60239.build.plan.json'),
    JSON.stringify({ taskPackages: [{ id: 0, assetLock: lockA.assetLock }, { id: 1, assetLock: lockB.assetLock }] }, null, 2), 'utf8');
  return { assetsDir, fixDir, planFile: path.join(root, 'examples/60239/60239.build.plan.json') };
}

/** 白名单内翻转：改夹具 evidenceRef（fixtureEvidence + contentHash 均在 S1 白名单，S1 门禁不拦） */
function flipViaFixture(root) {
  const f = path.join(root, 'catalog/assets-v1/fixtures/3020.json');
  const doc = readJSON(f);
  doc[0].evidenceRef = `${doc[0].evidenceRef || 'fixtures/3020.json'}#flipped`;
  fs.writeFileSync(f, JSON.stringify(doc, null, 2) + '\n', 'utf8');
}

test('[E1] 源变动检测（B2）：S1 快照与 apply 开始时不一致 → 任何写盘前中止（无备份目录、现场不动）', async () => {
  const root = mktmp('e1');
  const { assetsDir, fixDir, planFile } = mkSyntheticRepo(root);
  const before = snapDir(assetsDir);
  const real = indexSourceHashes(root);
  const doctored = { ...real, 'catalog/parts.json': 'f'.repeat(64) };
  const res = await runFormalMigration({ root, outDir: path.join(root, 'out'), recordedAt: '2026-11-02T00:00:00.000Z', fixturesDir: 'catalog/assets-v1/fixtures', sourceHashesAtS1: doctored });
  assert.equal(res.ok, false, '源变动必须报失败');
  assert.match(res.error, /源文件在S1 影子构建 → --apply 开始期间发生变动/);
  assert.match(res.applyReport.failure, /catalog\/parts\.json/, '必须点名变动文件');
  assert.equal(res.applyReport.restored, false, '备份尚未建立，无恢复动作');
  const after = snapDir(assetsDir);
  assert.equal(after.size, before.size, '中止后正式目录不得有任何变化');
  for (const [k, v] of before) assert.equal(after.get(k), v, `中止后 ${k} 必须字节级不变`);
  assert.ok(!fs.existsSync(path.join(root, 'out')), '中止发生在备份之前：不得产生备份目录');
  assert.ok(fs.existsSync(fixDir) && fs.readFileSync(planFile, 'utf8').length > 0);
});

test('[E2] 成功路径：S3 重编译翻转哈希 → S4-1 取证 → S4-2 仅哈希重冻结 → 复核 0 error + EOF 保持', async () => {
  const root = mktmp('e2');
  const { assetsDir, planFile } = mkSyntheticRepo(root);
  const res = await runFormalMigration({
    root, outDir: path.join(root, 'out'), recordedAt: '2026-11-02T00:00:00.000Z', fixturesDir: 'catalog/assets-v1/fixtures',
  });
  assert.equal(res.ok, true, `apply 应成功：${res.applyReport?.failure || ''}`);
  const r = res.applyReport;
  assert.equal(r.rebuild.verifyOk, true);
  assert.ok(r.forensics.every((f) => f.ok === false), 'S4-1：全部锁必须先报失配（取证实证）');
  assert.ok(Object.keys(r.forensics[0].errorCodes).includes('asset-lock-hash-mismatch'));
  assert.equal(r.postRefreeze.every((f) => f.ok === true), true, 'S4-2 后复核必须 0 error');
  assert.ok((r.refrozen || []).length >= 1, '必须有重冻结记录');
  assert.equal(r.revisionReclassifications.length, 0, '合成场景无重分类');
  // 锁与重编译后的索引逐件一致；夹具翻转件（3020/4740）哈希已更新
  const newIndex = readIndex(assetsDir);
  const byPart = new Map(newIndex.parts.map((e) => [e.partId, e]));
  const planAfter = JSON.parse(fs.readFileSync(planFile, 'utf8'));
  assert.equal(planAfter.taskPackages[1].assetLock.parts[0].contentHash, byPart.get('4740').contentHash, '4740 哈希已回填为新索引值');
  assert.equal(planAfter.taskPackages[0].assetLock.parts.find((p) => p.partId === '3020').contentHash, byPart.get('3020').contentHash, '3020 哈希已回填为新索引值');
  // EOF 保持：计划文件仍无 EOF 换行
  assert.equal(fs.readFileSync(planFile, 'utf8').endsWith('\n'), false, 'B5：apply 成功也不得补 EOF 换行');
});

test('[E3] S3 编译失败 → 自动恢复字节级一致 + 恢复后自检（B3）', async () => {
  const root = mktmp('e3');
  const { assetsDir, fixDir, planFile } = mkSyntheticRepo(root);
  const beforeAssets = snapDir(assetsDir);
  const beforePlan = fs.readFileSync(planFile, 'utf8');
  const beforeFixture = fs.readFileSync(path.join(fixDir, 'positive-x.assembly.brick.json'), 'utf8');
  // 故障注入：源变成非法 JSON → S3 buildIndex 抛错
  fs.writeFileSync(path.join(root, 'catalog/parts.json'), '{invalid json', 'utf8');
  const res = await runFormalMigration({
    root, outDir: path.join(root, 'out'), recordedAt: '2026-11-02T00:00:00.000Z', fixturesDir: 'catalog/assets-v1/fixtures',
  });
  assert.equal(res.ok, false, 'S3 失败必须报失败');
  assert.match(res.applyReport.failure, /JSON|position/, `失败原因应是源 JSON 解析错误：${res.applyReport.failure}`);
  assert.equal(res.applyReport.restored, true, '失败必须自动恢复');
  assert.equal(res.applyReport.postRestore.verifyOk, true, '恢复后 verifyStore 必须自检通过');
  assert.equal(res.applyReport.postRestore.locksClean, true, '恢复后锁必须与恢复出的旧索引重新核验干净');
  assert.equal(res.applyReport.restoreError, undefined, '恢复本身不得抛错');
  assert.ok(res.applyReport.backupDir, '失败报告必须带备份目录位置');
  // 字节级还原
  const afterAssets = snapDir(assetsDir);
  assert.equal(afterAssets.size, beforeAssets.size);
  for (const [k, v] of beforeAssets) assert.equal(afterAssets.get(k), v, `恢复后 ${k} 必须字节级一致`);
  assert.equal(fs.readFileSync(planFile, 'utf8'), beforePlan);
  assert.equal(fs.readFileSync(path.join(fixDir, 'positive-x.assembly.brick.json'), 'utf8'), beforeFixture);
  // 源破坏留在原地（源不在备份范围）：重跑仍失败但现场仍一致
  const res2 = await runFormalMigration({
    root, outDir: path.join(root, 'out'), recordedAt: '2026-11-03T00:00:00.000Z', fixturesDir: 'catalog/assets-v1/fixtures',
  });
  assert.equal(res2.ok, false);
  assert.equal(res2.applyReport.restored, true);
});

test('[E4] S4-1 门禁：许可清单外的 revision 失配 → 停并从备份恢复（锁原样保留）', async () => {
  const root = mktmp('e4');
  const { assetsDir, planFile } = mkSyntheticRepo(root);
  // 故障注入：锁 revision 改成清单外值 + 白名单内翻转（夹具 evidenceRef → 3020 哈希翻转）
  const plan = readJSON(planFile);
  plan.taskPackages[0].assetLock.parts.find((p) => p.partId === '3001').revision = 'r9-bogus';
  fs.writeFileSync(planFile, JSON.stringify(plan, null, 2), 'utf8');
  flipViaFixture(root);
  const beforeAssets = snapDir(assetsDir);
  const beforePlan = fs.readFileSync(planFile, 'utf8');
  const res = await runFormalMigration({
    root, outDir: path.join(root, 'out'), recordedAt: '2026-11-02T00:00:00.000Z', fixturesDir: 'catalog/assets-v1/fixtures',
  });
  assert.equal(res.ok, false, '清单外 revision 变化必须停');
  assert.match(res.applyReport.failure, /许可清单/);
  assert.equal(res.applyReport.restored, true, '必须自动恢复');
  // 恢复：正式目录字节级一致；锁（含注入的 r9-bogus）原样保留——恢复的是「运行前现场」，不是审计裁决
  const afterAssets = snapDir(assetsDir);
  assert.equal(afterAssets.size, beforeAssets.size);
  for (const [k, v] of beforeAssets) assert.equal(afterAssets.get(k), v, `恢复后 ${k} 必须字节级一致`);
  assert.equal(fs.readFileSync(planFile, 'utf8'), beforePlan, '锁文件必须恢复到运行前原样');
});

// ---------------------------------------------------------------- C：真实 CLI 脚本 spawn 级（沙箱根重定向）

function copyDirSync(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const name of fs.readdirSync(src)) {
    const s = path.join(src, name), d = path.join(dest, name);
    if (fs.statSync(s).isDirectory()) copyDirSync(s, d);
    else fs.copyFileSync(s, d);
  }
}

/** spawn 级沙箱：在合成目录上再补 src/tools 镜像与 S5b/盒级夹具所需覆盖 */
function mkSpawnSandbox(name) {
  const root = mktmp(name);
  const info = mkSyntheticRepo(root);
  copyDirSync(path.join(REPO, 'src'), path.join(root, 'src'));
  fs.mkdirSync(path.join(root, 'tools'), { recursive: true });
  fs.copyFileSync(path.join(REPO, 'tools/catalog-migration-lib.mjs'), path.join(root, 'tools/catalog-migration-lib.mjs'));
  // 覆盖与盒级夹具（S5b / collisionFixtures 前置；S1 影子构建不读 overrides，故在 pre-state 之后补拷不影响分类）
  fs.mkdirSync(path.join(root, 'catalog/assets-v1/fixtures-collision'), { recursive: true });
  fs.copyFileSync(path.join(REPO, 'catalog/assets-v1/overrides/4740.json'), path.join(root, 'catalog/assets-v1/overrides/4740.json'));
  fs.copyFileSync(path.join(REPO, 'catalog/assets-v1/fixtures-collision/4740.json'), path.join(root, 'catalog/assets-v1/fixtures-collision/4740.json'));
  return { root, ...info };
}

const spawnApply = (root) => spawnSync(process.execPath, [path.join(REPO, 'tools/catalog-migration-shadow.mjs'), '--apply'], {
  cwd: root, encoding: 'utf8', timeout: 300000,
  env: { ...process.env, BRICKKIT_MIGRATION_ROOT: root },
});

test('[C1] 真实脚本 --apply（沙箱）：成功 → 重冻结 + 计划/夹具仅 contentHash 变化 + 无 EOF 补行 + 源哈希三点记录', () => {
  const { root, planFile, fixDir } = mkSpawnSandbox('c1');
  const planBefore = JSON.parse(fs.readFileSync(planFile, 'utf8'));
  const fixturePath = path.join(fixDir, 'positive-x.assembly.brick.json');
  const fixtureBefore = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
  const r = spawnApply(root);
  assert.equal(r.status, 0, `--apply 应成功：exit=${r.status}\nstdout=${(r.stdout || '').slice(0, 800)}\nstderr=${(r.stderr || '').slice(0, 800)}`);
  const summary = JSON.parse(r.stdout);
  assert.equal(summary.ok, true);
  assert.equal(summary.apply.alreadyMigrated, false);
  assert.ok(summary.apply.refrozen >= 1, `应有重冻结记录：${JSON.stringify(summary.apply)}`);
  // 结构化红线：计划与夹具的 diff 只允许 contentHash（合成场景无许可重分类）
  const planAfter = JSON.parse(fs.readFileSync(planFile, 'utf8'));
  const planPaths = deepDiffPaths(planBefore, planAfter);
  assert.ok(planPaths.length >= 1 && planPaths.every((p) => /^taskPackages\.\d+\.assetLock\.parts\.\d+\.contentHash$/.test(p)),
    `计划 diff 红线：${JSON.stringify(planPaths)}`);
  const fixtureAfter = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
  const fixPaths = deepDiffPaths(fixtureBefore, fixtureAfter);
  assert.ok(fixPaths.length >= 1 && fixPaths.every((p) => /^assetLock\.parts\.\d+\.contentHash$/.test(p)),
    `夹具 diff 红线：${JSON.stringify(fixPaths)}`);
  assert.equal(fs.readFileSync(planFile, 'utf8').endsWith('\n'), false, 'B5：无 EOF 换行保持');
  // 报告落盘且含源哈希三点记录
  const report = readJSON(path.join(root, 'out/catalog-migration-shadow/shadow-diff.json'));
  assert.equal(report.ok, true);
  assert.ok(report.sourceHashes?.atS1 && Object.keys(report.sourceHashes.atS1).length >= 4, 'S1 源快照必须落报告');
  assert.equal(report.apply.sourceHashes?.afterBackupVerified, true, 'B2：备份后源哈希必须复核');
});

test('[C2] 真实脚本 --apply 幂等（B4）：已完成态显式 no-op 成功，零写盘', () => {
  const { root, planFile, fixDir, assetsDir } = mkSpawnSandbox('c2');
  const r1 = spawnApply(root);
  assert.equal(r1.status, 0, `首次 --apply 应成功：${(r1.stdout || '').slice(0, 500)}`);
  // 完成态快照
  const before = {
    plan: fs.readFileSync(planFile, 'utf8'),
    fixture: fs.readFileSync(path.join(fixDir, 'positive-x.assembly.brick.json'), 'utf8'),
    assets: snapDir(assetsDir),
  };
  const r2 = spawnApply(root);
  assert.equal(r2.status, 0, `二次 --apply 应显式 no-op 成功：exit=${r2.status}\nstdout=${(r2.stdout || '').slice(0, 800)}`);
  const summary = JSON.parse(r2.stdout);
  assert.equal(summary.apply.alreadyMigrated, true, 'B4：必须识别已完成态');
  assert.equal(summary.apply.backup, undefined, 'no-op 不得产生备份');
  // 零写盘
  assert.equal(fs.readFileSync(planFile, 'utf8'), before.plan, 'no-op 不得改锁');
  assert.equal(fs.readFileSync(path.join(fixDir, 'positive-x.assembly.brick.json'), 'utf8'), before.fixture);
  const afterAssets = snapDir(assetsDir);
  assert.equal(afterAssets.size, before.assets.size, 'no-op 不得重写正式目录（避免 4609 份 recordedAt churn）');
  for (const [k, v] of before.assets) assert.equal(afterAssets.get(k), v, `no-op 后 ${k} 必须字节级不变`);
});

test('[C3] 真实脚本 --apply（沙箱）：门禁拒绝清单外 revision → exit 1 + 自动恢复 + 报告落盘', () => {
  const { root, planFile, assetsDir } = mkSpawnSandbox('c3');
  // 故障注入：锁 revision 清单外 + 白名单内翻转（夹具 evidenceRef → 3020 哈希翻转，S1 门禁不拦）
  const plan = readJSON(planFile);
  plan.taskPackages[0].assetLock.parts.find((p) => p.partId === '3001').revision = 'r9-bogus';
  fs.writeFileSync(planFile, JSON.stringify(plan, null, 2), 'utf8');
  flipViaFixture(root);
  const beforeAssets = snapDir(assetsDir);
  const beforePlan = fs.readFileSync(planFile, 'utf8');
  const r = spawnApply(root);
  assert.equal(r.status, 1, `门禁拒绝必须 exit 1：exit=${r.status}\nstdout=${(r.stdout || '').slice(0, 500)}`);
  const report = readJSON(path.join(root, 'out/catalog-migration-shadow/shadow-diff.json'));
  assert.equal(report.ok, false);
  assert.match(report.error, /许可清单/);
  assert.equal(report.apply.restored, true, '报告必须记录已恢复');
  assert.match(report.apply.failure, /许可清单/);
  const afterAssets = snapDir(assetsDir);
  assert.equal(afterAssets.size, beforeAssets.size);
  for (const [k, v] of beforeAssets) assert.equal(afterAssets.get(k), v, `恢复后 ${k} 必须字节级一致`);
  assert.equal(fs.readFileSync(planFile, 'utf8'), beforePlan, '锁文件恢复到运行前原样');
});
