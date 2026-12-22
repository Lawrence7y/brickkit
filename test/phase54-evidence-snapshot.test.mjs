// Phase 54 P54-6：显式开发侧正式证据输入快照测试。
// 全部离线、全部使用 os.tmpdir() 临时目录并在结束后清理；
// 不触碰仓库 out/、reconstructions/、catalog/ldraw/verification.json 或任何 holdout/真值/实物记录。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  parseArgs as parseBuildBetaArgs,
  resolveIsolatedTargetDir,
  createBuildStage,
} from '../tools/build-beta.mjs';
import {
  SNAPSHOT_SCHEMA,
  SNAPSHOT_EXIT,
  parseArgs,
  runFormalEvidenceSnapshot,
  runFormalEvidenceSnapshotCli,
} from '../tools/formal-evidence-snapshot.mjs';
import { mergeCatalogParts } from '../src/core/core.js';
import { OFFICIAL_ALIASES } from '../src/ldraw/ldraw.js';
import { createProtectedOutFixture, FIXTURE_PREFIX } from './helpers/protected-out-fixture.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VERIFICATION_JSON = path.join(ROOT, 'catalog/ldraw/verification.json');
const ABS_PATH_RE = /(?:[A-Za-z]:[\\/][^\s"'<>|]+|\/(?:home|Users|tmp|var|etc|opt|mnt|root)\/[^\s"'<>|]+)/;

const sha256File = (file) => (fs.existsSync(file) ? crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') : null);

function makeTmp(t, prefix = 'bk-p54-6-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeMiniTest(dir, name, passing = true) {
  const file = path.join(dir, name);
  const body = passing
    ? "import test from 'node:test'; import assert from 'node:assert/strict'; test('ok', () => { assert.equal(1, 1); });\n"
    : "import test from 'node:test'; import assert from 'node:assert/strict'; test('fail', () => { assert.equal(1, 2); });\n";
  fs.writeFileSync(file, body, 'utf8');
  return file;
}

test('P54-6a: explicit --out is required, unknown/duplicate/conflicting flags exit 2 without writing', () => {
  assert.ok(parseArgs([]).errors.some((e) => e.includes('--out')));
  assert.ok(parseArgs(['--out', '/tmp/a', '--bogus']).errors.length > 0);
  assert.ok(parseArgs(['--out', '/tmp/a', '--out', '/tmp/b']).errors.length > 0);
  assert.ok(parseArgs(['--out', '/tmp/a', '--skip-beta', '--beta-dir', 'x']).errors.length > 0);
  assert.ok(parseArgs(['--out', '/tmp/a', '--build-beta', '--beta-dir', 'x']).errors.length > 0);
  assert.ok(parseArgs(['--out', '/tmp/a', '--build-beta', '--skip-beta']).errors.length > 0);
  assert.ok(parseArgs(['--out', '/tmp/a', '--test-exec', 'node -v', '--test-file', 't.mjs']).errors.length > 0);
  assert.ok(parseArgs(['--help', '--json']).errors.length > 0);
  assert.equal(runFormalEvidenceSnapshotCli([]), SNAPSHOT_EXIT.usage);
});

test('P54-6b: refuses to overwrite existing target or recurse missing parent or write repo out/', (t) => {
  const tmp = makeTmp(t);
  const existing = path.join(tmp, 'existing');
  fs.mkdirSync(existing);
  const sentinel = path.join(existing, 'keep.txt');
  fs.writeFileSync(sentinel, 'untouched', 'utf8');

  const r1 = runFormalEvidenceSnapshot({ out: existing, skipCatalog: true });
  assert.equal(r1.exitCode, SNAPSHOT_EXIT.usage);
  assert.equal(r1.error.code, 'target-exists');
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'untouched');

  const missingParent = path.join(tmp, 'does-not-exist', 'child');
  const r2 = runFormalEvidenceSnapshot({ out: missingParent, skipCatalog: true });
  assert.equal(r2.exitCode, SNAPSHOT_EXIT.usage);
  assert.equal(r2.error.code, 'parent-missing');
  assert.equal(fs.existsSync(missingParent), false);

  const repoOut = runFormalEvidenceSnapshot({ out: path.join(ROOT, 'out'), skipCatalog: true });
  assert.equal(repoOut.exitCode, SNAPSHOT_EXIT.usage);
  assert.equal(repoOut.error.code, 'out-protected');
});

test('P54-6c: real test-evidence + formal-release-check keep verdict pending (exit 4) and build-beta skipped when unrequested', (t) => {
  const tmp = makeTmp(t);
  const testFile = writeMiniTest(tmp, 'pass.test.mjs', true);
  const snapDir = path.join(tmp, 'snap');

  const res = runFormalEvidenceSnapshot({
    out: snapDir,
    skipCatalog: true,
    testFiles: [testFile],
    check: true,
  });
  assert.equal(res.exitCode, SNAPSHOT_EXIT.ok, JSON.stringify(res.manifest));
  const m = res.manifest;
  assert.equal(m.schema, SNAPSHOT_SCHEMA);
  assert.equal(m.evidenceClass, 'development-evidence-inputs');
  assert.equal(m.releaseReady, false);
  assert.equal(m.satisfiesBlindTest, false);
  assert.equal(m.satisfiesPhysicalReassembly, false);
  assert.equal(m.identityAccepted, false);
  assert.equal(m.applied, 0);

  assert.equal(m.steps.buildManifest.status, 'skipped');
  assert.equal(m.steps.buildManifest.reasonCode, 'build-beta-not-requested');
  assert.equal(m.steps.betaCheck.status, 'skipped');
  assert.equal(m.steps.catalogVerify.status, 'skipped');
  assert.equal(m.steps.tests.status, 'passed');
  assert.equal(m.steps.tests.artifact, 'test-evidence.json');
  assert.equal(m.formalCheck.status, 'pending');
  assert.equal(m.formalCheck.verdict, 'pending');
  assert.equal(m.formalCheck.exitCode, 4);

  const fc = JSON.parse(fs.readFileSync(path.join(snapDir, 'formal-release-check.json'), 'utf8'));
  assert.equal(fc.verdict, 'pending');
  assert.equal(fc.exitCode, 4);
  assert.equal(fc.gates.tests.status, 'passed');
  assert.equal(fc.gates['blind-test-passed'].status, 'pending');
  assert.equal(fc.gates['physical-reassembly-passed'].status, 'pending');

  const serialized = JSON.stringify(m);
  assert.equal(serialized.includes(ROOT), false, 'manifest must not leak repo absolute path');
  assert.equal(serialized.includes(tmp), false, 'manifest must not leak temp absolute path');
  assert.equal(ABS_PATH_RE.test(serialized), false, 'manifest must not leak absolute path patterns');
  for (const forbidden of ['truthPayload', 'originalImage', 'holdoutData', 'ledgerEntries', 'reassemblerAlias']) {
    assert.equal(serialized.includes(forbidden), false, `manifest must not include ${forbidden}`);
  }
});

test('P54-6d: producer failures (failing test + invalid beta dir) fail closed with release-blocked', (t) => {
  const tmp = makeTmp(t);
  const badTest = writeMiniTest(tmp, 'fail.test.mjs', false);
  const emptyBeta = path.join(tmp, 'empty-beta');
  fs.mkdirSync(emptyBeta);
  const snapDir = path.join(tmp, 'snap-fail');

  const res = runFormalEvidenceSnapshot({
    out: snapDir,
    betaDir: emptyBeta,
    skipCatalog: true,
    testFiles: [badTest],
    check: true,
  });
  assert.equal(res.exitCode, SNAPSHOT_EXIT.failed);
  const m = res.manifest;
  assert.equal(m.releaseReady, false);
  assert.equal(m.steps.buildManifest.status, 'failed');
  assert.equal(m.steps.betaCheck.status, 'failed');
  assert.equal(m.steps.tests.status, 'failed');
  assert.equal(m.formalCheck.status, 'blocked');
  assert.equal(m.formalCheck.verdict, 'release-blocked');
  assert.equal(m.formalCheck.exitCode, 1);

  const betaJson = fs.readFileSync(path.join(snapDir, 'beta-report.json'), 'utf8');
  assert.equal(betaJson.includes(emptyBeta), false, 'beta-report.json must redact external absolute beta dir');
});

// ── P54-6e 前置条件：完整官方镜像 catalog/ldraw-full/（602MB 本地素材）**不随仓库分发**。
//   · 镜像在位 → 全量复算（正向用例 P54-6e：成功复算全部件、0 missing、0 hardErrors、pending exit 4）。
//   · 镜像不在 → 只能对随仓库分发的 catalog/ldraw 子集做真实复算；此时 catalog-verify
//     **必须失败**（fail closed），且缺失项必须逐条能由「该件的 .dat 未分发」解释（负例 P54-6e-slim）。
//   · 镜像在位但损坏/不全 → 仍然走正向用例，让它红；**不得**转走负例。
const FULL_MIRROR_DIR = path.join(ROOT, 'catalog', 'ldraw-full');
const fullMirrorInstalled = () => fs.existsSync(FULL_MIRROR_DIR);

/** 随仓库分发的 catalog/ldraw 里实际存在的 .dat 文件名（不含扩展名，小写）。 */
function distributedDatNames() {
  const names = new Set();
  for (const dir of ['parts', 'p']) {
    const abs = path.join(ROOT, 'catalog', 'ldraw', dir);
    if (!fs.existsSync(abs)) continue;
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.toLowerCase().endsWith('.dat')) {
        names.add(entry.name.toLowerCase().replace(/\.dat$/, ''));
      }
    }
  }
  return names;
}

/** 实时合并目录的件号表（parts-ldraw 自动件 + parts 精选件），与 cli/brickkit.mjs 同口径。 */
function mergedCatalogPartIds() {
  const ext = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts-ldraw.json'), 'utf8')).parts || {};
  const curated = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts.json'), 'utf8')).parts || {};
  return Object.keys(mergeCatalogParts(ext, curated));
}

test('P54-6e: real catalog-verify runs on isolated temp copy without mutating tracked verification.json', (t) => {
  if (!fullMirrorInstalled()) {
    // 缺完整镜像 → 无法复算全部件，本用例的前置条件不成立：**登记为跳过并说明原因**，
    // 不静默转走负例（缺镜像环境下的严格负例见 P54-6e-slim）。
    t.skip('完整官方镜像 catalog/ldraw-full/ 未安装（602MB 本地素材，不随仓库分发）：'
      + '本用例要求对实时合并目录复算全部件、0 missing、0 hardErrors，缺镜像时无法成立；'
      + '缺镜像环境下「真实 catalog-verify 必须失败且缺失项确由未分发 .dat 引起」的严格负例见 P54-6e-slim');
    return;
  }
  const tmp = makeTmp(t);
  const snapDir = path.join(tmp, 'snap-catalog');
  const beforeHash = sha256File(VERIFICATION_JSON);

  const res = runFormalEvidenceSnapshot({
    out: snapDir,
    check: true,
  });
  const afterHash = sha256File(VERIFICATION_JSON);
  assert.equal(afterHash, beforeHash, 'tracked catalog/ldraw/verification.json must not be modified');

  assert.equal(res.exitCode, SNAPSHOT_EXIT.ok, JSON.stringify(res.manifest));
  assert.equal(res.manifest.steps.catalogVerify.status, 'passed');
  assert.equal(res.manifest.steps.catalogVerify.artifact, 'catalog-report.json');
  assert.equal(res.manifest.formalCheck.verdict, 'pending');
  assert.equal(res.manifest.formalCheck.exitCode, 4);

  const catReport = JSON.parse(fs.readFileSync(path.join(snapDir, 'catalog-report.json'), 'utf8'));
  assert.equal(catReport.summary.missing, 0);
  assert.deepEqual(catReport.summary.hardErrors, []);
  assert.equal(catReport.summary.verified, catReport.summary.total, '完整镜像下必须复算合并目录的全部件');
  assert.equal(catReport.results.length, catReport.summary.verified);
  assert.equal(JSON.stringify(res.manifest).includes(tmp), false);
});

test('P54-6e-slim: 缺完整镜像时真实 catalog-verify 必须失败，缺失项确由未分发 .dat 引起（fail closed）', (t) => {
  if (fullMirrorInstalled()) {
    t.skip('本机装有完整官方镜像 catalog/ldraw-full/：全量复算的正向用例 P54-6e 才是有效断言，'
      + '本负例的前提（缺完整镜像、只能复算分发子集）不成立');
    return;
  }
  // ── 前置条件独立判定（不依赖任何历史产物、不看旧 verification.json） ──
  // (1) 完整镜像目录确实不存在；
  assert.equal(fs.existsSync(FULL_MIRROR_DIR), false, '前置条件：catalog/ldraw-full/ 必须不存在');
  // (2) 随仓库分发的 catalog/ldraw 只是一个子集：按与工具一致的件号解析口径，
  //     分发子集能覆盖的件 < 合并目录件数 → 真实复算必然不完整 → 必须 fail closed。
  const datNames = distributedDatNames();
  const hasDistributedDat = (id) => {
    const key = String(id).toLowerCase();
    if (datNames.has(key)) return true;
    const official = OFFICIAL_ALIASES[key];
    return Boolean(official) && datNames.has(String(official).toLowerCase());
  };
  const mergedIds = mergedCatalogPartIds();
  const mergedCount = mergedIds.length;
  const covered = mergedIds.filter((id) => hasDistributedDat(id)).length;
  assert.ok(datNames.size > 0, '前置条件：分发目录里应当至少有部分 .dat');
  assert.ok(covered < mergedCount,
    `前置条件：分发子集只覆盖 ${covered}/${mergedCount} 件，必须不足以支撑全量复算`);

  const tmp = makeTmp(t);
  const snapDir = path.join(tmp, 'snap-catalog-slim');
  const beforeHash = sha256File(VERIFICATION_JSON);

  // 真实执行：走正式快照工具，它内部在**系统临时副本**上跑 cli/brickkit.mjs catalog-verify，
  // 绝不写仓库根的 catalog/ldraw/verification.json（测试也不在仓库根直接调那个命令）。
  const res = runFormalEvidenceSnapshot({
    out: snapDir,
    check: true,
  });
  const afterHash = sha256File(VERIFICATION_JSON);

  // 1) 受跟踪的全量产物哈希不变（不得被本次精简复算替换）
  assert.ok(typeof beforeHash === 'string' && beforeHash.length === 64, '受跟踪的全量产物必须存在');
  assert.equal(afterHash, beforeHash, 'tracked catalog/ldraw/verification.json must not be modified');
  const tracked = JSON.parse(fs.readFileSync(VERIFICATION_JSON, 'utf8'));
  assert.equal(tracked.summary.missing, 0, '受跟踪产物仍应是全量复算结果，不得被本次精简复算替换');
  assert.equal(tracked.results.length, tracked.summary.verified, '受跟踪产物自身必须自洽');

  // 2) 真实生产者返回失败码（不得把失败说成通过）
  assert.equal(res.manifest.steps.catalogVerify.producer, 'cli/brickkit.mjs catalog-verify');
  assert.equal(res.manifest.steps.catalogVerify.status, 'failed', '缺镜像时 catalog-verify 必须失败');
  assert.equal(res.manifest.steps.catalogVerify.exitCode, 1, 'catalog-verify 必须以失败码退出');
  assert.equal(res.manifest.steps.catalogVerify.artifact, 'catalog-report.json');
  assert.equal(res.exitCode, SNAPSHOT_EXIT.failed, JSON.stringify(res.manifest.steps.catalogVerify));

  // 3) fresh 生成的报告：缺失集逐条可依据（缺失件的 .dat 确实未分发）
  const catReport = JSON.parse(fs.readFileSync(path.join(snapDir, 'catalog-report.json'), 'utf8'));
  assert.equal(catReport.summary.total, mergedCount, '复算必须针对实时合并目录的全部件');
  assert.equal(catReport.summary.verified, catReport.results.length);
  assert.equal(catReport.summary.missing, catReport.missing.length);
  assert.equal(catReport.summary.verified + catReport.summary.missing, catReport.summary.total);
  assert.ok(catReport.summary.missing > 0, '缺镜像时必须有缺失项');
  for (const id of catReport.missing) {
    assert.equal(hasDistributedDat(id), false,
      `缺失项 ${id} 在分发子集里却有对应 .dat：缺失原因不是「.dat 未分发」，不得据此放行`);
  }
  for (const row of catReport.results) {
    assert.equal(hasDistributedDat(row.id), true,
      `复算行 ${row.id} 没有对应的分发 .dat：这一行不是真实几何复算出来的`);
  }

  // 4) 子集里仍有被复算的有效行，且没有硬错误
  assert.ok(catReport.summary.verified > 0, '分发子集里必须仍有被复算的行');
  assert.deepEqual(catReport.summary.hardErrors, [], '子集内不得出现硬错误');
  assert.deepEqual(catReport.summary.hardErrorsHandWritten, [], '子集内不得出现手写硬错误');
  assert.equal(catReport.results.every((r) => r.ok === true), true, '子集内每一行都必须 ok');

  // 5) 正式门禁拒绝（不得停在 pending，更不得 release-ready）
  assert.equal(res.manifest.formalCheck.status, 'blocked');
  assert.equal(res.manifest.formalCheck.verdict, 'release-blocked');
  assert.equal(res.manifest.formalCheck.exitCode, 1, '正式门禁必须以失败码退出');
  assert.notEqual(res.manifest.formalCheck.exitCode, 4, '正式门禁不得停在 pending');
  assert.equal(res.manifest.releaseReady, false);
  assert.equal(JSON.stringify(res.manifest).includes(tmp), false, 'manifest 不得泄露临时目录绝对路径');
});

// ───────────────────────────────────────────── Phase 54 P54-7: build-beta --isolated-out

test('P54-7a: build-beta parseArgs preserves default shape and validates --isolated-out exclusions', () => {
  assert.deepEqual(parseBuildBetaArgs([]), { out: 'out/beta', assetsOnly: false, reuseAssets: false, help: false });
  assert.equal(parseBuildBetaArgs(['--isolated-out', '/tmp/iso']).isolatedOut, '/tmp/iso');
  assert.throws(() => parseBuildBetaArgs(['--isolated-out']), /缺少实参/);
  assert.throws(() => parseBuildBetaArgs(['--isolated-out', '--assets-only']), /缺少实参/);
  assert.throws(() => parseBuildBetaArgs(['--isolated-out', 'a', '--isolated-out', 'b']), /不得重复/);
  assert.throws(() => parseBuildBetaArgs(['--isolated-out', 'a', '--out', 'out/b']), /互斥/);
  assert.throws(() => parseBuildBetaArgs(['--isolated-out', 'a', '--reuse-assets']), /互斥/);
});

test('P54-7b: resolveIsolatedTargetDir accepts fresh temp dir and rejects existing, missing parent, and repo escapes', (t) => {
  const tmp = makeTmp(t, 'bk-p54-7-');
  const fresh = path.join(tmp, 'fresh-beta');
  const ok = resolveIsolatedTargetDir(ROOT, fresh);
  assert.equal(ok.isolated, true);
  assert.equal(ok.rel, '<isolated-beta>');
  assert.equal(ok.abs, path.join(fs.realpathSync(tmp), 'fresh-beta'));

  const existing = path.join(tmp, 'exists');
  fs.mkdirSync(existing);
  assert.throws(() => resolveIsolatedTargetDir(ROOT, existing), /已存在/);

  const existingFile = path.join(tmp, 'file.txt');
  fs.writeFileSync(existingFile, 'x', 'utf8');
  assert.throws(() => resolveIsolatedTargetDir(ROOT, existingFile), /已存在/);

  assert.throws(() => resolveIsolatedTargetDir(ROOT, path.join(tmp, 'no-such-parent', 'child')), /父目录不存在/);
  assert.throws(() => resolveIsolatedTargetDir(ROOT, ROOT), /已存在|仓库根目录/);
  assert.throws(() => resolveIsolatedTargetDir(ROOT, path.join(ROOT, 'out', 'new-iso-check')), /out\/ 目录/);
  assert.throws(() => resolveIsolatedTargetDir(ROOT, path.join(ROOT, 'dist', 'new-iso-check')), /dist\/ 目录/);

  // Symlink/junction parent pointing into repo out/ must be refused.
  const linkParent = path.join(tmp, 'link-to-out');
  fs.symlinkSync(path.join(ROOT, 'out'), linkParent, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => resolveIsolatedTargetDir(ROOT, path.join(linkParent, 'escape-beta')), /符号链接|out\/ 目录/);

  // CLI exits 2 on invalid --isolated-out without touching repo out/.
  const cliBad = spawnSync(process.execPath, [path.join(ROOT, 'tools/build-beta.mjs'), '--isolated-out', existing], {
    cwd: ROOT, encoding: 'utf8', windowsHide: true,
  });
  assert.equal(cliBad.status, 2);
});

test('P54-7c: createBuildStage keeps staging inside isolated target and cleans up on both success and failure', (t) => {
  const tmp = makeTmp(t, 'bk-p54-7-stage-');
  const targetOk = resolveIsolatedTargetDir(ROOT, path.join(tmp, 'iso-ok'));
  const stageOk = createBuildStage({ root: ROOT, target: targetOk });
  assert.ok(stageOk.stageDir.startsWith(targetOk.abs + path.sep), 'stageDir must live inside isolated target');
  assert.ok(stageOk.tmpDir.startsWith(stageOk.stageDir + path.sep), 'tmpDir must live inside stageDir');
  assert.ok(fs.existsSync(stageOk.tmpDir));
  stageOk.cleanup({ succeeded: true });
  assert.equal(fs.existsSync(stageOk.stageDir), false, 'stageDir removed after success');
  assert.equal(fs.existsSync(targetOk.abs), true, 'target kept after success');

  const targetFail = resolveIsolatedTargetDir(ROOT, path.join(tmp, 'iso-fail'));
  const stageFail = createBuildStage({ root: ROOT, target: targetFail });
  fs.writeFileSync(path.join(stageFail.stageDir, 'partial.bin'), 'dirty', 'utf8');
  stageFail.cleanup({ succeeded: false });
  assert.equal(fs.existsSync(stageFail.stageDir), false);
  assert.equal(fs.existsSync(targetFail.abs), false, 'failed isolated target removed cleanly');
});

// ──────────────────────────────────────── Phase 54 P54-13: --out 祖先符号链接逃逸审计

const linkKindForPlatform = () => (process.platform === 'win32' ? 'junction' : 'dir');

/** 轻量快照：仓库 out/ 顶层条目 + 会被逃逸路径命中的子目录 + 残留报告哈希。 */
function snapshotRepoOutState() {
  const repoOut = path.join(ROOT, 'out');
  // 全新检出里 out/ 可能整个不存在（它被 .gitignore，且快照明确排除 out/）：
  // 这时快照就是「空」，而不是抛 ENOENT 让用例以环境错误收场。
  const top = (fs.existsSync(repoOut) ? fs.readdirSync(repoOut) : [])
    // 过滤掉本仓库其它用例自建的瞬时夹具目录（test/helpers/protected-out-fixture.mjs）：
    // 它们是测试自己造、自己删的临时输入，不是仓库产物；并发的用例文件可能正好在
    // 本用例的前后快照之间创建/删除它们，那不是「产物被动过」。
    .filter((name) => !name.startsWith(FIXTURE_PREFIX))
    .sort();
  const childRoot = path.join(repoOut, 'obj-cottage-diff');
  const childEntries = fs.existsSync(childRoot)
    ? fs.readdirSync(childRoot, { withFileTypes: true })
      .map((e) => `${e.name}:${e.isDirectory() ? 'd' : e.isSymbolicLink() ? 'l' : 'f'}`).sort()
    : null;
  const residue = path.join(repoOut, 'formal-holdout-report.json');
  const residueStat = fs.existsSync(residue)
    ? (({ size, mtimeMs }) => `${size}:${mtimeMs}`)(fs.statSync(residue))
    : null;
  return { top, childEntries, residueStat };
}

test('P54-13a: direct symlink/junction parent is rejected before any write', (t) => {
  const tmp = makeTmp(t, 'bk-p54-13-');
  const before = snapshotRepoOutState();
  const link = path.join(tmp, 'direct-link-to-out');
  fs.symlinkSync(path.join(ROOT, 'out'), link, linkKindForPlatform());
  const target = path.join(link, 'direct-escape-snapshot');

  const res = runFormalEvidenceSnapshot({ out: target, skipCatalog: true });
  assert.equal(res.exitCode, SNAPSHOT_EXIT.usage);
  assert.equal(res.error.code, 'parent-not-directory');
  assert.equal(res.outDir, null);
  assert.equal(fs.existsSync(path.join(ROOT, 'out', 'direct-escape-snapshot')), false);
  assert.deepEqual(snapshotRepoOutState(), before, 'repo out/ must stay byte-for-byte unchanged');
});

test('P54-13b: nested junction to repo out with a real child parent is rejected by realpath guard', (t) => {
  const tmp = makeTmp(t, 'bk-p54-13-');
  // 夹具：仓库 out/ 下本用例自建的真实子目录（用完即删，不依赖工作区历史产物）。
  const protectedOut = createProtectedOutFixture(t, ROOT);
  const before = snapshotRepoOutState();
  const link = path.join(tmp, 'nested-link-to-out');
  fs.symlinkSync(protectedOut.repoOut, link, linkKindForPlatform());
  const target = path.join(link, protectedOut.nestedName, 'nested-out-escape-snapshot');

  const res = runFormalEvidenceSnapshot({ out: target, skipCatalog: true });
  assert.equal(res.exitCode, SNAPSHOT_EXIT.usage);
  assert.equal(res.error.code, 'out-protected');
  assert.match(res.error.msg, /真实路径.*折回仓库根或 out\//);
  assert.equal(res.outDir, null);
  assert.equal(fs.existsSync(path.join(protectedOut.nested, 'nested-out-escape-snapshot')), false);
  assert.deepEqual(snapshotRepoOutState(), before, 'repo out/ must stay byte-for-byte unchanged');
});

test('P54-13c: nested junction to repo root is rejected by realpath guard', (t) => {
  const tmp = makeTmp(t, 'bk-p54-13-');
  const before = snapshotRepoOutState();
  const link = path.join(tmp, 'nested-link-to-root');
  fs.symlinkSync(ROOT, link, linkKindForPlatform());
  const target = path.join(link, 'tools', 'nested-root-escape-snapshot');

  const res = runFormalEvidenceSnapshot({ out: target, skipCatalog: true });
  assert.equal(res.exitCode, SNAPSHOT_EXIT.usage);
  assert.equal(res.error.code, 'out-protected');
  assert.match(res.error.msg, /真实路径.*折回仓库根或 out\//);
  assert.equal(res.outDir, null);
  assert.equal(fs.existsSync(path.join(ROOT, 'tools', 'nested-root-escape-snapshot')), false);
  assert.deepEqual(snapshotRepoOutState(), before, 'repo out/ must stay byte-for-byte unchanged');
});

test('P54-13d: allowed fresh external temp target still succeeds without absolute-path leakage', (t) => {
  const tmp = makeTmp(t, 'bk-p54-13-');
  const before = snapshotRepoOutState();
  const fresh = path.join(tmp, 'fresh-snapshot');

  const res = runFormalEvidenceSnapshot({ out: fresh, skipCatalog: true });
  assert.equal(res.exitCode, SNAPSHOT_EXIT.ok, JSON.stringify(res.manifest));
  assert.equal(res.error, null);
  assert.equal(res.outDir, fresh);
  assert.equal(fs.existsSync(path.join(fresh, 'snapshot-manifest.json')), true);
  const serialized = JSON.stringify(res.manifest);
  assert.equal(serialized.includes(tmp), false);
  assert.equal(serialized.includes(ROOT), false);
  assert.equal(ABS_PATH_RE.test(serialized), false);
  assert.deepEqual(snapshotRepoOutState(), before, 'repo out/ must stay byte-for-byte unchanged');
});

test('P54-13e: CLI --json escape error stays redacted and exits 2 without writing', (t) => {
  const tmp = makeTmp(t, 'bk-p54-13-');
  const protectedOut = createProtectedOutFixture(t, ROOT);
  const link = path.join(tmp, 'cli-link-to-out');
  fs.symlinkSync(protectedOut.repoOut, link, linkKindForPlatform());
  const target = path.join(link, protectedOut.nestedName, 'cli-escape-snapshot');

  const cli = spawnSync(process.execPath, [
    path.join(ROOT, 'tools/formal-evidence-snapshot.mjs'),
    '--out', target, '--skip-catalog', '--json',
  ], { cwd: ROOT, encoding: 'utf8', windowsHide: true });
  assert.equal(cli.status, SNAPSHOT_EXIT.usage);
  const parsed = JSON.parse(cli.stdout);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.errors[0].code, 'out-protected');
  assert.equal(JSON.stringify(parsed).includes(tmp), false, 'CLI error must not leak temp absolute path');
  assert.equal(JSON.stringify(parsed).includes(ROOT), false, 'CLI error must not leak repo absolute path');
  assert.equal(fs.existsSync(path.join(protectedOut.nested, 'cli-escape-snapshot')), false);
});
