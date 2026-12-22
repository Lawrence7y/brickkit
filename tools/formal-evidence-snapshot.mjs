#!/usr/bin/env node
/**
 * Phase 54 P54-6：显式开发侧正式证据输入快照（`brickkit-formal-evidence-snapshot/1`）。
 *
 * 定位：
 *   把仓库里**可安全隔离运行**的本地生产者（可选 build-beta --isolated-out、
 *   check-beta、catalog-verify、test-evidence）串联到调用方显式指定的新目录里，
 *   并可选调用 `tools/formal-release-check.mjs --json`。
 *   它**不是**发布器、**不**伪造任何摘要、**不**默认写仓库 `out/`、**不**覆盖已有目录、
 *   也**绝不**产生或读取 holdout / truth / 原图 / ledger / 实物复拼数据。
 *
 * 隔离机制：
 *   · `--build-beta` 调用 `tools/build-beta.mjs --isolated-out <new-dir>/beta`，
 *     所有暂存与 `_tmp` 均在该隔离目录内部，绝不回退或写入仓库 `out/`。
 *   · 若传 `--beta-dir <dir>`，则只读复制其中已有的 `.beta-build.json` 并运行只读
 *     `tools/check-beta.mjs`（与 `--build-beta` 互斥）。
 *   · `cli/brickkit.mjs catalog-verify` 会把 `verification.json` 写进 `--dir`，因此本工具
 *     先将 `catalog/ldraw` 复制到系统临时目录里再执行，复制完立即删除临时副本，
 *     绝不改写受跟踪的 `catalog/ldraw/verification.json`。
 *
 * 用法：
 *   node tools/formal-evidence-snapshot.mjs --out <新目录> [选项]
 *
 * 退出码：
 *   0  所有已调用生产者成功（若加 --check，门禁必须诚实保持 pending / exit 4）
 *   1  任一已调用生产者失败，或 --check 返回非 pending（如 release-blocked / 异常 release-ready）
 *   2  用法错误或目标已存在/父目录缺失（不写任何文件）
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const SNAPSHOT_SCHEMA = 'brickkit-formal-evidence-snapshot/1';
export const SNAPSHOT_EXIT = Object.freeze({ ok: 0, failed: 1, usage: 2 });
const MANIFEST_FILE = 'snapshot-manifest.json';
const FIXED_SAFE = Object.freeze({
  evidenceClass: 'development-evidence-inputs',
  releaseReady: false,
  satisfiesBlindTest: false,
  satisfiesPhysicalReassembly: false,
  identityAccepted: false,
  applied: 0,
});
const VALUE_FLAGS = Object.freeze({
  '--out': 'out',
  '--beta-dir': 'betaDir',
  '--test-exec': 'testExec',
  '--timeout-sec': 'timeoutSec',
});
const DEFAULT_TIMEOUT_SEC = 1800;

const USAGE = `用法：node tools/formal-evidence-snapshot.mjs --out <不存在的新目录> [选项]

在显式指定的新目录中采集开发侧构建、Beta 校验、目录核对与测试证据输入。
不会默认写仓库 out/，拒绝覆盖已存在目录，不读取或创建 holdout/truth/原图/实物复拼数据。

必填：
  --out <new-dir>          目标快照目录（必须不存在，且父目录已存在）

选项：
  --build-beta             在 <out>/beta 执行隔离构建（tools/build-beta.mjs --isolated-out），不触碰仓库 out/
  --beta-dir <dir>         只读读取已构建的 Beta 目录：复制 .beta-build.json 并运行 check-beta.mjs
  --beta-verify-sources    运行 check-beta.mjs 时追加 --verify-sources
  --beta-browser           运行 check-beta.mjs 时追加 --browser
  --skip-beta              显式跳过 Beta 校验（未传 --beta-dir / --build-beta 时默认 skipped）
  --skip-catalog           显式跳过 catalog-verify（默认在临时副本上运行，不改 tracked 文件）
  --test-file <file>       交给 tools/test-evidence.mjs 的测试文件（可重复）
  --test-exec "<command>"  交给 tools/test-evidence.mjs 的显式测试命令
  --timeout-sec N          单个生产者超时秒数（默认 ${DEFAULT_TIMEOUT_SEC}）
  --check                  生成后调用 tools/formal-release-check.mjs --json（只读；预期 pending / exit 4）
  --json                   stdout 只输出 snapshot-manifest JSON
  -h, --help               显示帮助

说明：
  未显式指定 --build-beta 或 --beta-dir 时，build-manifest 诚实记录为 skipped（不会隐式触发重型构建）。

退出码：0=已调用生产者全部成功（含 --check 诚实 pending）；1=生产者或 --check 失败；2=用法错误`;

const isRecord = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v) && !ArrayBuffer.isView(v);
const ABS_PATH_RE = /(?:[A-Za-z]:[\\/][^\s"'<>|,;()]*|\\\\[^\s"'<>|,;()]*|\/(?:home|Users|tmp|var|etc|opt|mnt|root)\/[^\s"'<>|,;()]*)/g;

/** 脱敏：抹掉已知根目录与绝对路径，确保 manifest 只含安全相对名或占位符。 */
export function redactText(value, roots = []) {
  if (typeof value !== 'string') return null;
  let out = value;
  for (const r of roots) {
    if (!r) continue;
    const norm = path.resolve(r);
    for (const candidate of [norm, norm.split(path.sep).join('/'), norm.split(path.sep).join('\\')]) {
      if (candidate && out.includes(candidate)) out = out.split(candidate).join('<redacted-path>');
    }
  }
  out = out.replace(ABS_PATH_RE, '<redacted-path>');
  return out;
}

function safeDisplayPath(target, fallback = '<external-dir>') {
  const abs = path.resolve(target);
  const rel = path.relative(ROOT, abs);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel.split(path.sep).join('/');
  return fallback;
}

function redactValue(value, roots = []) {
  if (typeof value === 'string') return redactText(value, roots);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, roots));
  if (isRecord(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactValue(v, roots);
    return out;
  }
  return value;
}

function writeJsonFile(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function readJsonObject(file) {
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  if (!isRecord(parsed)) throw new Error('json-not-object');
  return parsed;
}

function spawnProducer(args, { cwd = ROOT, timeoutSec = DEFAULT_TIMEOUT_SEC } = {}) {
  const childEnv = { ...process.env, FORCE_COLOR: '0' };
  delete childEnv.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    shell: false,
    timeout: timeoutSec * 1000,
    env: childEnv,
    maxBuffer: 64 * 1024 * 1024,
  });
}

/** 把已存在的目录摊平成真实路径（逐级解析符号链接 / junction）；非普通目录返回 null。 */
function realPathOfExistingDir(dir) {
  try {
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
    return fs.realpathSync.native(dir);
  } catch {
    return null;
  }
}

/** 真实路径是否落在仓库根或仓库 out/（含其中任何路径）。 */
function isInsideRepo(realAbs, realRoot, realOut) {
  const under = (base) => realAbs === base || realAbs.startsWith(`${base}${path.sep}`);
  return under(realRoot) || under(realOut);
}

function resolveSnapshotTarget(outArg) {
  if (typeof outArg !== 'string' || outArg.trim() === '') {
    return { ok: false, code: 'out-required', msg: '必须显式提供 --out <不存在的新目录>' };
  }
  const abs = path.resolve(outArg);
  const repoOut = path.join(ROOT, 'out');
  if (abs === ROOT || abs === repoOut) {
    return { ok: false, code: 'out-protected', msg: '--out 不能指向仓库根目录或 out/ 根本身' };
  }
  try {
    fs.lstatSync(abs);
    return { ok: false, code: 'target-exists', msg: '目标目录已存在：快照拒绝覆盖已有目标' };
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      return { ok: false, code: 'target-unreadable', msg: '目标路径无法检查' };
    }
  }
  const parent = path.dirname(abs);
  try {
    const pst = fs.lstatSync(parent);
    if (pst.isSymbolicLink() || !pst.isDirectory()) {
      return { ok: false, code: 'parent-not-directory', msg: '父路径必须是真实存在的普通目录' };
    }
  } catch {
    return { ok: false, code: 'parent-missing', msg: '父目录不存在：快照不会递归创建父目录' };
  }
  // 祖先链里可能有符号链接 / junction 把外部路径折回仓库：用真实路径二次判定。
  // 契约与 tools/eval-holdout.mjs 的 resolveExplicitReportFile 一致：真实父目录或
  // 真实目标落在仓库根 / out/ 内一律拒绝，先于任何 mkdir 与生产者调用。
  const realParent = realPathOfExistingDir(parent);
  if (realParent === null) {
    return { ok: false, code: 'parent-not-directory', msg: '父路径无法解析为真实目录' };
  }
  const realRoot = fs.realpathSync.native(ROOT);
  const realOut = realPathOfExistingDir(repoOut) ?? path.join(realRoot, 'out');
  const realTarget = path.join(realParent, path.basename(abs));
  if (isInsideRepo(realParent, realRoot, realOut) || isInsideRepo(realTarget, realRoot, realOut)) {
    return {
      ok: false,
      code: 'out-protected',
      msg: '--out 的真实路径经符号链接 / junction 折回仓库根或 out/：拒绝写入受保护目录',
    };
  }
  return { ok: true, abs };
}

export function parseArgs(argv) {
  const opts = {
    out: null,
    buildBeta: false,
    betaDir: null,
    betaVerifySources: false,
    betaBrowser: false,
    skipBeta: false,
    skipCatalog: false,
    testFiles: [],
    testExec: null,
    timeoutSec: DEFAULT_TIMEOUT_SEC,
    check: false,
    json: false,
    help: false,
    errors: [],
  };
  const seen = new Set();
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { opts.help = true; continue; }
    if (a === '--json') { if (seen.has(a)) opts.errors.push('参数重复：--json'); seen.add(a); opts.json = true; continue; }
    if (a === '--check') { if (seen.has(a)) opts.errors.push('参数重复：--check'); seen.add(a); opts.check = true; continue; }
    if (a === '--build-beta') { if (seen.has(a)) opts.errors.push('参数重复：--build-beta'); seen.add(a); opts.buildBeta = true; continue; }
    if (a === '--beta-verify-sources') { if (seen.has(a)) opts.errors.push('参数重复：--beta-verify-sources'); seen.add(a); opts.betaVerifySources = true; continue; }
    if (a === '--beta-browser') { if (seen.has(a)) opts.errors.push('参数重复：--beta-browser'); seen.add(a); opts.betaBrowser = true; continue; }
    if (a === '--skip-beta') { if (seen.has(a)) opts.errors.push('参数重复：--skip-beta'); seen.add(a); opts.skipBeta = true; continue; }
    if (a === '--skip-catalog') { if (seen.has(a)) opts.errors.push('参数重复：--skip-catalog'); seen.add(a); opts.skipCatalog = true; continue; }
    if (a === '--test-file') {
      const val = argv[i + 1];
      if (val === undefined || val === '' || val.startsWith('--')) { opts.errors.push('参数缺少取值：--test-file'); continue; }
      opts.testFiles.push(val);
      i += 1;
      continue;
    }
    if (Object.hasOwn(VALUE_FLAGS, a)) {
      if (seen.has(a)) { opts.errors.push(`参数重复：${a}`); continue; }
      const val = argv[i + 1];
      if (val === undefined || val === '' || val.startsWith('--')) { opts.errors.push(`参数缺少取值：${a}`); continue; }
      seen.add(a);
      const key = VALUE_FLAGS[a];
      if (key === 'timeoutSec') {
        const n = Number(val);
        if (!Number.isInteger(n) || n < 1) { opts.errors.push('--timeout-sec 需要 ≥1 的整数'); continue; }
        opts.timeoutSec = n;
      } else {
        opts[key] = val;
      }
      i += 1;
      continue;
    }
    opts.errors.push(`无法识别的参数：${a}`);
  }
  if (opts.help && argv.length > 1) opts.errors.push('--help 必须单独使用');
  if (!opts.help) {
    if (!opts.out) opts.errors.push('必须显式提供 --out <不存在的新目录>');
    if (opts.buildBeta && opts.betaDir) opts.errors.push('--build-beta 与 --beta-dir 互斥');
    if (opts.buildBeta && opts.skipBeta) opts.errors.push('--build-beta 与 --skip-beta 互斥');
    if (opts.skipBeta && opts.betaDir) opts.errors.push('--skip-beta 与 --beta-dir 互斥');
    if (opts.testExec !== null && opts.testFiles.length > 0) opts.errors.push('--test-exec 与 --test-file 互斥');
  }
  return opts;
}

function makeStep(name, status, { producer = null, exitCode = null, artifact = null, reasonCode = null } = {}) {
  const step = { name, status, producer, exitCode, artifact };
  if (reasonCode) step.reasonCode = reasonCode;
  return step;
}

/**
 * 运行显式开发侧证据快照。返回 { exitCode, manifest, outDir }。
 * 若 target 非法或已存在，返回 exitCode=2 且不写任何文件。
 */
export function runFormalEvidenceSnapshot(options = {}) {
  const target = resolveSnapshotTarget(options.out);
  if (!target.ok) {
    return {
      exitCode: SNAPSHOT_EXIT.usage,
      error: { code: target.code, msg: target.msg },
      manifest: null,
      outDir: null,
    };
  }

  const outDir = target.abs;
  const timeoutSec = Number.isInteger(options.timeoutSec) && options.timeoutSec >= 1 ? options.timeoutSec : DEFAULT_TIMEOUT_SEC;
  const testFiles = Array.isArray(options.testFiles) ? options.testFiles : [];
  const testExec = typeof options.testExec === 'string' && options.testExec.trim() !== '' ? options.testExec.trim() : null;
  const buildBeta = Boolean(options.buildBeta);
  const betaDir = typeof options.betaDir === 'string' && options.betaDir.trim() !== '' ? options.betaDir.trim() : null;
  const skipBeta = Boolean(options.skipBeta);
  const skipCatalog = Boolean(options.skipCatalog);
  const doCheck = Boolean(options.check);
  const betaVerifySources = Boolean(options.betaVerifySources);
  const betaBrowser = Boolean(options.betaBrowser);

  if (buildBeta && (betaDir || skipBeta)) {
    return {
      exitCode: SNAPSHOT_EXIT.usage,
      error: { code: 'conflicting-beta-options', msg: '--build-beta 与 --beta-dir / --skip-beta 互斥' },
      manifest: null,
      outDir: null,
    };
  }
  if (testExec !== null && testFiles.length > 0) {
    return {
      exitCode: SNAPSHOT_EXIT.usage,
      error: { code: 'conflicting-test-options', msg: '--test-exec 与 --test-file 互斥' },
      manifest: null,
      outDir: null,
    };
  }

  fs.mkdirSync(outDir, { recursive: false });
  const steps = {};
  const gateArgs = [];
  let anyFailure = false;
  let effectiveBetaDir = betaDir;

  // 1) build-beta：仅在显式 --build-beta 时以 --isolated-out <outDir>/beta 运行；绝不触碰仓库 out/。
  if (buildBeta) {
    const isolatedBetaDir = path.join(outDir, 'beta');
    const manifestArtifact = 'beta-build.manifest.json';
    const manifestDst = path.join(outDir, manifestArtifact);
    const res = spawnProducer([path.join(ROOT, 'tools/build-beta.mjs'), '--isolated-out', isolatedBetaDir], { timeoutSec });
    const code = Number.isInteger(res.status) ? res.status : 1;
    const manifestSrc = path.join(isolatedBetaDir, '.beta-build.json');
    if (code === 0 && fs.existsSync(manifestSrc)) {
      try {
        const parsed = readJsonObject(manifestSrc);
        writeJsonFile(manifestDst, parsed);
        effectiveBetaDir = isolatedBetaDir;
        steps.buildManifest = makeStep('build-manifest', 'passed', {
          producer: 'tools/build-beta.mjs --isolated-out', exitCode: 0, artifact: manifestArtifact,
        });
        gateArgs.push('--build-manifest', manifestDst);
      } catch {
        anyFailure = true;
        steps.buildManifest = makeStep('build-manifest', 'failed', {
          producer: 'tools/build-beta.mjs --isolated-out', exitCode: code, reasonCode: 'beta-build-manifest-unparseable',
        });
      }
    } else {
      anyFailure = true;
      steps.buildManifest = makeStep('build-manifest', 'failed', {
        producer: 'tools/build-beta.mjs --isolated-out', exitCode: code,
        reasonCode: res.signal === 'SIGTERM' || res.signal === 'SIGKILL' ? 'producer-timeout' : 'build-beta-failed',
      });
    }
  } else if (betaDir && !skipBeta) {
    const betaAbs = path.resolve(betaDir);
    const manifestSrc = path.join(betaAbs, '.beta-build.json');
    const manifestArtifact = 'beta-build.manifest.json';
    const manifestDst = path.join(outDir, manifestArtifact);
    try {
      const st = fs.lstatSync(manifestSrc);
      if (st.isSymbolicLink() || !st.isFile()) throw new Error('not-regular');
      const parsed = readJsonObject(manifestSrc);
      writeJsonFile(manifestDst, parsed);
      steps.buildManifest = makeStep('build-manifest', 'copied-existing', {
        producer: 'existing-beta-build-manifest', exitCode: 0, artifact: manifestArtifact,
      });
      gateArgs.push('--build-manifest', manifestDst);
    } catch {
      anyFailure = true;
      steps.buildManifest = makeStep('build-manifest', 'failed', {
        producer: 'existing-beta-build-manifest', exitCode: 1, reasonCode: 'beta-build-manifest-unreadable',
      });
    }
  } else {
    steps.buildManifest = makeStep('build-manifest', 'skipped', {
      producer: 'tools/build-beta.mjs', reasonCode: skipBeta ? 'skipped-by-flag' : 'build-beta-not-requested',
    });
  }

  // 2) check-beta：只读检验显式传入的 --beta-dir 或刚刚隔离构建的 <outDir>/beta。
  if (skipBeta || !effectiveBetaDir) {
    steps.betaCheck = makeStep('beta-check', 'skipped', {
      producer: 'tools/check-beta.mjs',
      reasonCode: skipBeta ? 'skipped-by-flag' : (buildBeta ? 'build-beta-failed' : 'beta-dir-not-provided'),
    });
  } else {
    const betaAbs = path.resolve(effectiveBetaDir);
    const betaArtifact = 'beta-report.json';
    const betaDst = path.join(outDir, betaArtifact);
    const args = [path.join(ROOT, 'tools/check-beta.mjs'), '--dir', betaAbs, '--json'];
    if (betaVerifySources) args.push('--verify-sources');
    if (betaBrowser) args.push('--browser');
    const res = spawnProducer(args, { timeoutSec });
    const code = Number.isInteger(res.status) ? res.status : 1;
    let parsed = null;
    try {
      parsed = res.stdout ? JSON.parse(res.stdout) : null;
    } catch {
      parsed = null;
    }
    if (isRecord(parsed)) {
      const displayDir = buildBeta ? 'beta' : safeDisplayPath(betaAbs, '<external-beta-dir>');
      const sanitized = { ...parsed, dir: displayDir };
      writeJsonFile(betaDst, sanitized);
      gateArgs.push('--beta-report', betaDst);
      const ok = code === 0 && parsed.ok === true;
      if (!ok) anyFailure = true;
      steps.betaCheck = makeStep('beta-check', ok ? 'passed' : 'failed', {
        producer: 'tools/check-beta.mjs', exitCode: code, artifact: betaArtifact,
        ...(ok ? {} : { reasonCode: 'beta-check-failed' }),
      });
    } else {
      anyFailure = true;
      steps.betaCheck = makeStep('beta-check', 'failed', {
        producer: 'tools/check-beta.mjs', exitCode: code,
        reasonCode: res.signal === 'SIGTERM' || res.signal === 'SIGKILL' ? 'producer-timeout' : 'beta-report-unparseable',
      });
    }
  }

  // 3) catalog-verify：在系统临时副本上运行，绝不改写受跟踪的 catalog/ldraw/verification.json。
  if (skipCatalog) {
    steps.catalogVerify = makeStep('catalog-verify', 'skipped', {
      producer: 'cli/brickkit.mjs catalog-verify', reasonCode: 'skipped-by-flag',
    });
  } else {
    const tmpCatalogRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-p54-6-catalog-'));
    const tmpLdraw = path.join(tmpCatalogRoot, 'ldraw');
    const catalogArtifact = 'catalog-report.json';
    const catalogDst = path.join(outDir, catalogArtifact);
    try {
      fs.cpSync(path.join(ROOT, 'catalog/ldraw'), tmpLdraw, { recursive: true });
      const res = spawnProducer([path.join(ROOT, 'cli/brickkit.mjs'), 'catalog-verify', '--dir', tmpLdraw], { timeoutSec });
      const code = Number.isInteger(res.status) ? res.status : 1;
      const verFile = path.join(tmpLdraw, 'verification.json');
      if (fs.existsSync(verFile)) {
        const parsed = readJsonObject(verFile);
        writeJsonFile(catalogDst, parsed);
        gateArgs.push('--catalog-report', catalogDst);
        const ok = code === 0 && parsed.summary?.missing === 0 && Array.isArray(parsed.summary?.hardErrors) && parsed.summary.hardErrors.length === 0;
        if (!ok) anyFailure = true;
        steps.catalogVerify = makeStep('catalog-verify', ok ? 'passed' : 'failed', {
          producer: 'cli/brickkit.mjs catalog-verify', exitCode: code, artifact: catalogArtifact,
          ...(ok ? {} : { reasonCode: 'catalog-verify-failed' }),
        });
      } else {
        anyFailure = true;
        steps.catalogVerify = makeStep('catalog-verify', 'failed', {
          producer: 'cli/brickkit.mjs catalog-verify', exitCode: code,
          reasonCode: res.signal === 'SIGTERM' || res.signal === 'SIGKILL' ? 'producer-timeout' : 'catalog-report-missing',
        });
      }
    } catch {
      anyFailure = true;
      steps.catalogVerify = makeStep('catalog-verify', 'failed', {
        producer: 'cli/brickkit.mjs catalog-verify', exitCode: 1, reasonCode: 'catalog-verify-error',
      });
    } finally {
      try { fs.rmSync(tmpCatalogRoot, { recursive: true, force: true }); } catch { /* 清理临时副本 */ }
    }
  }

  // 4) test-evidence：仅在显式提供 --test-file 或 --test-exec 时运行。
  if (testExec === null && testFiles.length === 0) {
    steps.tests = makeStep('tests', 'skipped', {
      producer: 'tools/test-evidence.mjs', reasonCode: 'no-test-inputs-provided',
    });
  } else {
    const testArtifact = 'test-evidence.json';
    const testDst = path.join(outDir, testArtifact);
    const args = [path.join(ROOT, 'tools/test-evidence.mjs'), '--out', testDst];
    if (testExec !== null) args.push('--exec', testExec);
    else args.push('--', ...testFiles.map((f) => path.resolve(f)));
    const res = spawnProducer(args, { cwd: process.cwd(), timeoutSec });
    const code = Number.isInteger(res.status) ? res.status : 1;
    if (fs.existsSync(testDst)) {
      try {
        const parsed = readJsonObject(testDst);
        // 抹除 files 与 command 里可能带的绝对路径，保留相对路径或安全占位符。
        let modified = false;
        if (Array.isArray(parsed.files)) {
          parsed.files = parsed.files.map((f) => {
            if (typeof f !== 'string') return f;
            const rel = path.relative(ROOT, path.resolve(f));
            return rel && !rel.startsWith('..') && !path.isAbsolute(rel)
              ? rel.split(path.sep).join('/')
              : path.basename(f);
          });
          modified = true;
        }
        if (typeof parsed.command === 'string') {
          const redactedCmd = redactText(parsed.command, [outDir, ROOT]);
          if (redactedCmd !== parsed.command) {
            parsed.command = redactedCmd;
            modified = true;
          }
        }
        if (modified) writeJsonFile(testDst, parsed);
        gateArgs.push('--tests-report', testDst);
        const ok = code === 0 && parsed.ok === true;
        if (!ok) anyFailure = true;
        steps.tests = makeStep('tests', ok ? 'passed' : 'failed', {
          producer: 'tools/test-evidence.mjs', exitCode: code, artifact: testArtifact,
          ...(ok ? {} : { reasonCode: parsed.error?.code || 'tests-failed' }),
        });
      } catch {
        anyFailure = true;
        steps.tests = makeStep('tests', 'failed', {
          producer: 'tools/test-evidence.mjs', exitCode: code, reasonCode: 'test-evidence-unparseable',
        });
      }
    } else {
      anyFailure = true;
      steps.tests = makeStep('tests', 'failed', {
        producer: 'tools/test-evidence.mjs', exitCode: code,
        reasonCode: res.signal === 'SIGTERM' || res.signal === 'SIGKILL' ? 'producer-timeout' : 'test-evidence-missing',
      });
    }
  }

  // 5) formal-release-check（可选）：绝不传入 holdout / physical / dataset / plan / ledger，结果绝不得为 release-ready。
  let formalCheck = null;
  if (doCheck) {
    const checkArtifact = 'formal-release-check.json';
    const checkDst = path.join(outDir, checkArtifact);
    const res = spawnProducer([path.join(ROOT, 'tools/formal-release-check.mjs'), ...gateArgs, '--json'], { timeoutSec });
    const code = Number.isInteger(res.status) ? res.status : 1;
    let parsed = null;
    try {
      parsed = res.stdout ? JSON.parse(res.stdout) : null;
    } catch {
      parsed = null;
    }
    if (isRecord(parsed)) {
      // 抹除门禁报告里可能出现的外部源路径，只保留安全占位符。
      const safeParsed = redactValue(parsed, [outDir, ROOT]);
      writeJsonFile(checkDst, safeParsed);
      const isPending = code === 4 && safeParsed.verdict === 'pending';
      const unexpectedReady = code === 0 || safeParsed.verdict === 'release-ready';
      if (!isPending || unexpectedReady) anyFailure = true;
      formalCheck = {
        status: unexpectedReady ? 'unexpected-ready' : (isPending ? 'pending' : 'blocked'),
        verdict: unexpectedReady ? 'rejected-release-ready' : (typeof safeParsed.verdict === 'string' ? safeParsed.verdict : 'unknown'),
        exitCode: code,
        artifact: checkArtifact,
        ...(unexpectedReady ? { reasonCode: 'snapshot-cannot-be-release-ready' } : {}),
      };
    } else {
      anyFailure = true;
      formalCheck = {
        status: 'failed', verdict: 'unparseable', exitCode: code, artifact: null, reasonCode: 'formal-check-unparseable',
      };
    }
  }

  const manifest = {
    schema: SNAPSHOT_SCHEMA,
    ...FIXED_SAFE,
    generatedAt: new Date().toISOString(),
    steps,
    formalCheck,
    limitations: [
      '本快照仅包含开发侧构建、Beta 校验、目录核对与测试证据输入；不满足 blind-test-passed 或 physical-reassembly-passed。',
      '本工具不读取、不创建、不引用原图、真值 payload、holdout、ledger 或实物复拼记录。',
      '隔离构建（--build-beta）使用 tools/build-beta.mjs --isolated-out <out>/beta，暂存全在隔离目录内部，绝不写入仓库 out/。',
    ],
  };

  // 最后一道防线：逐字段脱敏，杜绝绝对路径泄漏且保证 JSON 合法。
  const finalManifest = redactValue(manifest, [outDir, ROOT, betaDir ? path.resolve(betaDir) : null]);
  writeJsonFile(path.join(outDir, MANIFEST_FILE), finalManifest);

  return {
    exitCode: anyFailure ? SNAPSHOT_EXIT.failed : SNAPSHOT_EXIT.ok,
    error: null,
    manifest: finalManifest,
    outDir,
  };
}

export function runFormalEvidenceSnapshotCli(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help && opts.errors.length === 0) {
    console.log(USAGE);
    return 0;
  }
  if (opts.errors.length > 0) {
    const err = { schema: SNAPSHOT_SCHEMA, ...FIXED_SAFE, ok: false, errors: opts.errors };
    if (opts.json) console.log(JSON.stringify(err, null, 2));
    else {
      for (const e of opts.errors) console.error(e);
      console.error(USAGE);
    }
    return SNAPSHOT_EXIT.usage;
  }
  const result = runFormalEvidenceSnapshot(opts);
  if (result.error) {
    const err = { schema: SNAPSHOT_SCHEMA, ...FIXED_SAFE, ok: false, errors: [result.error] };
    if (opts.json) console.log(JSON.stringify(err, null, 2));
    else console.error(`${result.error.code}：${result.error.msg}`);
    return result.exitCode;
  }
  if (opts.json) {
    console.log(JSON.stringify(result.manifest, null, 2));
  } else {
    const fc = result.manifest.formalCheck ? `formalCheck=${result.manifest.formalCheck.verdict}(exit ${result.manifest.formalCheck.exitCode})` : 'formalCheck=not-run';
    console.log(`[formal-evidence-snapshot] exit=${result.exitCode} ${fc} manifest=${MANIFEST_FILE}`);
  }
  return result.exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = runFormalEvidenceSnapshotCli();
}
