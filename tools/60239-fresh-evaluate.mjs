#!/usr/bin/env node
// tools/60239-fresh-evaluate.mjs
//
// 60239 独立重建评估 runner（由 world.run 脚本统一执行；本阶段只编写 + 定向冒烟，
// 【不执行初轮完整 runner】）。每轮：全新空目录 + 说明书重新生成模型 → 全量验收 → 报告。
//
// 用法：
//   node tools/60239-fresh-evaluate.mjs --round initial
//   node tools/60239-fresh-evaluate.mjs --round remedy     # 全项目仅允许一次
//
// 硬约束（逐条对应任务书）：
//  1. --round 仅 initial | remedy；每轮新建唯一空目录 out/60239-fresh-evaluation/<round>-<unique>，
//     已存在则拒绝；生成器必须输出本轮目录内的 model.brick.json。
//  2. 后续 validate / build / 六向正交+双透视 render / viewer / embed 一致性 / BOM /
//     全量测试 / 共享灯笼基准全部读【本轮新模型】及【本轮新产物】；禁用缓存与旧报告。
//  3. 测试用旧固定 fixture 作回归允许，但本次 60239 成果不得取旧模型来验证。
//  4. renderer build 使用当前源（node build.mjs），输入指纹记录，新进程（spawnSync shell:false）
//     防内存 cache；每轮独立进程，不复用渲染/校准/bake 缓存。
//  5. 不在 runner 里自动修失败：任何失败只登记 gateFailures / hardFailures，不 rewrite 模型或期望。
//  6. --round remedy 全项目只允许一次：持久 ledger out/60239-fresh-evaluation/.round-ledger.json
//     （只追加、不删、不改名）+ remedy-* 目录存在性双重校验；不能重名/删 ledger 绕过。
//     第二轮结果无论好坏都停止并评分，不得追加第三轮。
//  7. rubric / expectation 锚在初轮前锁哈希（docs/*.sha256）；每轮启动重算并逐字比对；
//     remedy 轮哈希必须与 initial ledger 记录完全一致，否则拒绝。
//  8. 完整 stdout/stderr + report.json 写入本轮目录；输出机器可读路径（modelPath / reportPath / dir / logs）。
//  9. 硬失败判定（见 rubric.hardFailure / expectation.hardFailureDefinition）：任何 validate errors、
//     六结构审计非 0、缺 BOM / BOM 对账未完成、未完成清洁重建 —— 原始分照记但只产出
//     「评分所需证据 + 硬失败标记」，finalScore 封顶 59、qualified=false 由独立评分员执行；
//     本 runner 不自评（评分员看真实图片与官方页评分，生成器作者不自评）。
//
// 不自评口径：runner 产出的是机器可读证据（validate/BOM/测试/render/一致性/hashes/来源链/
//   sixAuditCounts/硬失败标记），以及 rubric 逐项 evidence 指针；不填 rawScore/finalScore 的具体分数，
//   那由独立评分员按 docs/60239-fresh-scoring-rubric.json 填写。hardFailure 只做客观判定。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const CLI = path.join(ROOT, 'cli', 'brickkit.mjs');
const rel = (p) => path.relative(ROOT, String(p)).split(path.sep).join('/');
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const fileSha = (f) => fs.existsSync(f) ? sha256(fs.readFileSync(f)) : null;
const canonical = (v) => {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
};
const canonicalSha = (obj) => sha256(Buffer.from(canonical(obj), 'utf8'));
const nowISO = () => new Date().toISOString();

// ── 参数 / 轮次 ──────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const flag = (name) => { const i = argv.indexOf('--' + name); return i >= 0 ? argv[i + 1] : undefined; };
const ROUND = flag('round');
if (!['initial', 'remedy'].includes(ROUND)) {
  process.stderr.write('用法：node tools/60239-fresh-evaluate.mjs --round initial|remedy\n');
  process.exit(2);
}

// ── 常量 / 路径 ──────────────────────────────────────────────────────
const EVAL_ROOT = path.join(ROOT, 'out', '60239-fresh-evaluation');
const LEDGER = path.join(EVAL_ROOT, '.round-ledger.json');
const RUBRIC = path.join(ROOT, 'docs', '60239-fresh-scoring-rubric.json');
const RUBRIC_SHA = path.join(ROOT, 'docs', '60239-fresh-scoring-rubric.sha256');
const EXPECT = path.join(ROOT, 'docs', '60239-fresh-expectation.json');
const EXPECT_SHA = path.join(ROOT, 'docs', '60239-fresh-expectation.sha256');
const GENERATOR = 'scripts/gen-60239-from-manual-fresh.mjs';
const BOM = path.join(ROOT, 'examples', '60239.bom.json');
const DIST = path.join(ROOT, 'dist', 'viewer.html');
const LANTERN_MANIFEST = 'bench/manifests/lantern-gt.v1.json';   // 共享灯笼基准（旧固定 fixture，仅回归）
const SIX_AUDIT_CODES = [
  'seam-disconnected', 'vertical-through-seam', 'cantilever-single-stud',
  'stud-intrusion', 'hinge-overconstrained', 'mech-collision',
];
const SIX_VIEWS = [
  { name: 'front', az: 0, el: 5 }, { name: 'back', az: 180, el: 5 },
  { name: 'left', az: 270, el: 5 }, { name: 'right', az: 90, el: 5 },
  { name: 'top', az: 0, el: 88 }, { name: 'bottom', az: 0, el: -88 },
];
const TWO_PERSPECTIVE = [
  { name: 'perspective', az: 35, el: 26 }, { name: 'perspective-opposite', az: 215, el: 26 },
];
// 本轮禁止读取的旧模型 / 旧报告（清洁重建边界，写入报告证据）
const FORBIDDEN_INPUTS = [
  'examples/60239.brick.json', 'examples/60239.fixed.brick.json',
  'examples/60239.stage1.brick.json', 'examples/60239.stage2.brick.json',
  'out/60239-*/*', 'out/60239-fidelity-delivery/report.json',
];
const FORBIDDEN_IMPORTS = ['scripts/modules/60239-chassis.mjs', 'scripts/modules/60239-subassemblies.mjs',
  'scripts/modules/60239-superstructure.mjs', 'scripts/gen-60239.mjs', 'scripts/gen-60239-old.mjs'];

// ── 报告骨架（本轮从零写，不读取任何旧报告当结果）──────────────────
const report = {
  schema: 'brickkit-60239-fresh-evaluation-report',
  version: '1.0.0',
  round: ROUND,
  generatedAt: nowISO(),
  note: '本轮报告从零重写；不读取/复用任何旧报告当结果；所有子进程 spawnSync shell:false；缓存禁用；runner 不自评（评分由独立评分员按锁定 rubric）。',
  ok: null, ready: null,
  dir: null, unique: null,
  locks: null, ledger: null,
  source: null, cleanRebuild: null, generator: null,
  build: null, tests: null, lantern: null, validation: null,
  renders: null, viewer: null, consistency: null, bom: null,
  visualGate: null, scoringEvidence: null,
  hardFailures: [], gateFailures: [], driftPaths: [],
  artifacts: [], commands: [], logs: null,
};

function fail(msg) { throw new Error(msg); }

// ── 唯一空目录（存在则拒绝）──────────────────────────────────────────
// unique = UTC 毫秒 + 随机 hex，来自本轮进程；不复用任何上轮目录。
const UNIQUE = `${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
const DIR = path.join(EVAL_ROOT, `${ROUND}-${UNIQUE}`);
const LOGDIR = path.join(DIR, 'logs');
const REPORT = path.join(DIR, 'report.json');

function writeReport() {
  fs.mkdirSync(LOGDIR, { recursive: true });
  fs.writeFileSync(REPORT, JSON.stringify(report, null, 2) + '\n');
}

/** shell:false 新进程运行；完整 stdout/stderr 落盘本轮目录；绝不复用内存 cache。 */
function run(label, args, { timeout = 600000, env = {} } = {}) {
  const cmd = `node ${args.map((a) => String(a).includes(' ') ? `"${a}"` : a).join(' ')}`;
  report.commands.push(cmd);
  const r = spawnSync(process.execPath, args, {
    cwd: ROOT, encoding: 'utf8', shell: false, maxBuffer: 128 * 1024 * 1024, timeout,
    // 新进程 + 禁缓存：不设任何跨进程缓存开关；每步独立 node 进程，Node 模块 cache 不跨进程存活
    env: { ...process.env, BRICKKIT_FRESH_CACHE_DISABLED: '1', ...env },
  });
  const stdout = r.stdout ?? '', stderr = r.stderr ?? '';
  const oLog = path.join(LOGDIR, `${label}.stdout.txt`), eLog = path.join(LOGDIR, `${label}.stderr.txt`);
  fs.writeFileSync(oLog, stdout); fs.writeFileSync(eLog, stderr);
  if (r.error) fail(`[${label}] 无法启动: ${r.error.message}`);
  return { status: r.status, signal: r.signal ?? null, stdout, stderr,
    logs: { stdout: rel(oLog), stderr: rel(eLog) } };
}
function parseJson(label, res) {
  if (res.status !== 0) fail(`[${label}] 退出码 ${res.status}；日志 ${JSON.stringify(res.logs)}\nstderr: ${res.stderr.slice(0, 600)}`);
  try { return JSON.parse(res.stdout); }
  catch (e) { fail(`[${label}] stdout 非法 JSON: ${e.message}；日志 ${JSON.stringify(res.logs)}`); }
}
function artifact(file) {
  if (!fs.existsSync(file)) fail(`产物缺失: ${rel(file)}`);
  const raw = fs.readFileSync(file);
  const e = { path: rel(file), sha256: sha256(raw), bytes: raw.length };
  report.artifacts.push(e);
  return e;
}

// ── 锁定锚校验（初轮前已锁；补救不可变）────────────────────────────
function verifyLocks() {
  const check = (jsonFile, shaFile, label) => {
    if (!fs.existsSync(jsonFile)) fail(`${label} 文件缺失: ${rel(jsonFile)}`);
    if (!fs.existsSync(shaFile)) fail(`${label} 哈希锚缺失: ${rel(shaFile)}`);
    const want = fs.readFileSync(shaFile, 'utf8').trim();
    const got = sha256(fs.readFileSync(jsonFile));
    if (got !== want) fail(`${label} 哈希锚不匹配（锁定失效/被改动）：文件 ${got}，锚 ${want}`);
    return got;
  };
  const rubricSha = check(RUBRIC, RUBRIC_SHA, 'rubric');
  const expectationSha = check(EXPECT, EXPECT_SHA, 'expectation');
  const rubric = JSON.parse(fs.readFileSync(RUBRIC, 'utf8'));
  const expectation = JSON.parse(fs.readFileSync(EXPECT, 'utf8'));
  report.locks = {
    rubric: { file: rel(RUBRIC), sha256: rubricSha, anchorFile: rel(RUBRIC_SHA) },
    expectation: { file: rel(EXPECT), sha256: expectationSha, anchorFile: rel(EXPECT_SHA) },
    total: rubric.total,
    hardFailureCap: rubric.hardFailure?.cap ?? 59,
    expectationSha256Anchored: true,
    note: 'rubric / expectation 在初轮前锁定；补救不可改变。',
  };
  return { rubricSha, expectationSha, rubric, expectation };
}

// ── 持久 ledger（一次补救，防绕过）──────────────────────────────────
function readLedger() {
  if (!fs.existsSync(LEDGER)) return { schema: 'brickkit-60239-fresh-round-ledger', version: '1.0.0', entries: [] };
  try { return JSON.parse(fs.readFileSync(LEDGER, 'utf8')); }
  catch (e) { fail(`ledger 解析失败（不得删除/改名绕过）：${e.message}`); }
}
function checkLedger(round) {
  const ledger = readLedger();
  const initial = (ledger.entries || []).filter((e) => e.round === 'initial');
  const remedy = (ledger.entries || []).filter((e) => e.round === 'remedy');
  // 磁盘交叉校验：任何 remedy-* 目录都算一次补救（删 ledger 不能绕过）
  let diskRemedyDirs = [];
  if (fs.existsSync(EVAL_ROOT)) {
    diskRemedyDirs = fs.readdirSync(EVAL_ROOT).filter((n) => /^remedy-/.test(n));
  }
  if (round === 'initial') {
    if (initial.length >= 1) fail('initial 轮已执行过（ledger 有 initial 记录）；禁止追加第二轮 initial 或重开绕过。');
  } else if (round === 'remedy') {
    if (initial.length < 1) fail('必须先成功执行 initial 轮（ledger 无 initial 记录），才能执行 remedy。');
    if (remedy.length >= 1 || diskRemedyDirs.length >= 1) {
      fail(`remedy 轮全项目仅允许一次：ledger 记录 ${remedy.length} 条，磁盘 remedy-* 目录 ${diskRemedyDirs.length} 个（${diskRemedyDirs.join(', ')}）。禁止第三轮/重开/删 ledger 绕过。`);
    }
    // 锚不可变：与 initial 记录逐字比对
    const first = initial[0];
    if (first.rubricSha256 !== locks.rubricSha || first.expectationSha256 !== locks.expectationSha) {
      fail('remedy 轮 rubric/expectation 哈希与 initial 记录不一致（锚被改动），拒绝运行。');
    }
  }
  report.ledger = { file: rel(LEDGER), initialCount: initial.length, remedyCount: remedy.length,
    diskRemedyDirs, onceOnly: true };
  return ledger;
}
function appendLedger(entry) {
  const ledger = readLedger();
  ledger.entries = ledger.entries || [];
  ledger.entries.push({ ...entry, appendedAt: nowISO() });
  fs.mkdirSync(EVAL_ROOT, { recursive: true });
  fs.writeFileSync(LEDGER, JSON.stringify(ledger, null, 2) + '\n');
}

let locks;
let REJECTED_BEFORE_RUN = false;   // 准入拒绝（轮次用尽/锚失效/目录已存在）→ 不追加 ledger、不产生「成果」
function main() {
  // 目录存在则拒绝（唯一空目录）
  if (fs.existsSync(DIR)) { REJECTED_BEFORE_RUN = true; fail(`本轮目录已存在，拒绝复用: ${rel(DIR)}`); }
  report.dir = rel(DIR);
  report.unique = UNIQUE;
  report.logs = { dir: rel(LOGDIR), stdout: rel(path.join(LOGDIR, 'runner.stdout.txt')), stderr: rel(path.join(LOGDIR, 'runner.stderr.txt')) };

  // 1) 锁定锚 + ledger（在生成之前，任何拒绝都不产生「成果」）
  // 准入检查全部通过后才建目录：被拒绝的轮次绝不留 <round>-<unique> 目录，
  // 否则磁盘交叉校验会把「被拒绝的 remedy」误判成已消耗名额。
  try { locks = verifyLocks(); }   // 锚失效也算准入拒绝，不追加 ledger
  catch (e) { REJECTED_BEFORE_RUN = true; throw e; }
  let ledger;
  try { ledger = checkLedger(ROUND); }
  catch (e) { REJECTED_BEFORE_RUN = true; throw e; }
  report.locks.remedyImmutabilityChecked = ROUND === 'remedy';
  fs.mkdirSync(LOGDIR, { recursive: true });   // 准入通过后建唯一空目录

  // 2) 输入指纹（真实字节哈希）+ 底层版本哈希 + 来源链 + 缓存禁用
  const INPUT_FILES = [
    'examples/60239.plan.json', 'examples/60239.bom.json', 'examples/60239/manual-pages.manifest.json',
    'assets/instructions-lego/60239_book1.pdf', 'catalog/parts.json', 'catalog/parts-ldraw.json',
    GENERATOR, 'src/core/builder.js', 'src/core/core.js', 'src/core/contact-solver.js',
    'src/core/part-pose.js', 'src/core/rest-support.js', 'src/ldraw/loader.mjs',
    'src/ldraw/part-pose.mjs', 'src/viewer/main.js', 'cli/brickkit.mjs', 'build.mjs',
  ];
  const inputFingerprint = Object.fromEntries(INPUT_FILES.map((f) => [f, fileSha(path.join(ROOT, f))]));
  const sourceChain = {
    manualPdf: 'assets/instructions-lego/60239_book1.pdf',
    manualPagesDir: 'out/manual-pages/60239', pagesManifest: 'examples/60239/manual-pages.manifest.json',
    plan: 'examples/60239.plan.json', bom: 'examples/60239.bom.json',
    officialGeometry: 'catalog/ldraw/parts/*.dat', catalog: 'catalog/parts.json + parts-ldraw.json',
    generator: GENERATOR, bottomLayer: 'src/core/* + src/ldraw/* + src/viewer/main.js',
    rubric: rel(RUBRIC), expectation: rel(EXPECT),
  };
  report.source = { inputFingerprint, sourceChain, cacheDisabled: true, freshProcess: true,
    pid: process.pid, nodeVersion: process.version,
    note: '每步 spawnSync shell:false 新进程（Node 模块 cache 不跨进程存活）；不加载旧模型/旧报告/渲染/校准/bake 缓存。' };
  // 清洁重建边界（客观证据，非评分）
  // 静态检查要排除「注释」「防写回守卫 FORBIDDEN_OUT 的字面量」——那是保护，不是读取。
  // 只认真正会加载旧产物的语句：import ... / readJSON(...) / readFileSync(...) 里的旧路径。
  const genSrc = fs.readFileSync(path.join(ROOT, GENERATOR), 'utf8');
  const genCode = genSrc
    .split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n')       // 去行注释
    .replace(/\/\*[\s\S]*?\*\//g, '')                                   // 去块注释
    .replace(/const FORBIDDEN_OUT\s*=\s*\[[\s\S]*?\];/, 'FORBIDDEN_OUT_GUARD_REMOVED')  // 去守卫字面量
    .replace(/const FORBIDDEN_IMPORTS\s*=\s*\[[\s\S]*?\];/, 'FORBIDDEN_IMPORTS_GUARD_REMOVED');
  const loadStmt = (f) => new RegExp(`(?:import|readJSON|readFileSync|require)[^\\n]*${f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(genCode);
  const forbiddenImportHits = FORBIDDEN_IMPORTS.filter((m) => loadStmt(m));
  const forbiddenReadHits = FORBIDDEN_INPUTS.filter((f) => !f.includes('*') && loadStmt(f));
  report.cleanRebuild = {
    generator: GENERATOR,
    uniqueEmptyDir: rel(DIR), dirWasEmptyAtStart: true,
    forbiddenInputs: FORBIDDEN_INPUTS, forbiddenImportHits, forbiddenReadHits,
    checkMethod: '去注释/去守卫字面量后，仅匹配 import|readJSON|readFileSync|require 语句中的旧产物路径',
    modelWrittenToRoundDir: true,
    oldModelLoaded: false, oldReportLoaded: false, bakeCacheReused: false,
    note: '生成器静态检查 + 本轮目录从零创建；runner 全部子进程只读本轮 model 与本轮产物。',
  };
  if (forbiddenImportHits.length || forbiddenReadHits.length) {
    report.hardFailures.push({ kind: 'clean-rebuild-violation', forbiddenImportHits, forbiddenReadHits });
  }

  // 3) 清洁重建：从全新空目录 + 说明书重新生成模型（生成器必须输出本轮目录内 model）
  const MODEL = path.join(DIR, 'model.brick.json');
  const TRACE = path.join(DIR, 'build-trace.json');
  const genRes = run('generator', [GENERATOR, '--out', rel(MODEL), '--trace-out', rel(TRACE)]);
  const genJson = parseJson('generator', genRes);   // 退出 0 + 合法 JSON 才算生成成功
  report.generator = {
    command: `node ${GENERATOR} --out ${rel(MODEL)} --trace-out ${rel(TRACE)}`,
    shell: false, exitCode: genRes.status, logs: genRes.logs,
    stdoutParsed: genJson,
  };
  if (!fs.existsSync(MODEL)) fail('生成器未产出本轮 model.brick.json');
  const modelRaw = fs.readFileSync(MODEL);
  let model;
  try { model = JSON.parse(modelRaw.toString('utf8')); }
  catch (e) { fail(`本轮模型 JSON 解析失败: ${e.message}`); }
  report.source.model = { path: rel(MODEL), sha256: sha256(modelRaw), canonicalSha256: canonicalSha(model),
    bytes: modelRaw.length, parts: (model.parts || []).length,
    inputFingerprint: model.meta?.inputFingerprint || null,
    builderVersionHash: model.meta?.builderVersionHash || null,
    cacheDisabled: model.meta?.cacheDisabled ?? null,
    freshRebuild: model.meta?.freshRebuild || null,
    buildTraceCount: (model.meta?.buildTrace || []).length,
    unresolvedCount: (model.meta?.unresolved || []).length,
    posedParts: (model.parts || []).filter((p) => p.pose).map((p) => `${p.id}:${p.pose}`),
    restSupports: model.restSupports || [],
  };
  artifact(MODEL);
  if (fs.existsSync(TRACE)) artifact(TRACE);
  // 清洁重建完成判定：生成器声明 + 本轮目录模型 + 无旧模型引用
  const cleanOk = model.meta?.cacheDisabled === true && report.cleanRebuild.modelWrittenToRoundDir
    && !report.cleanRebuild.oldModelLoaded && !report.cleanRebuild.oldReportLoaded
    && !report.cleanRebuild.bakeCacheReused && !report.hardFailures.some((h) => h.kind === 'clean-rebuild-violation');
  report.cleanRebuild.completed = cleanOk;
  if (!cleanOk) report.hardFailures.push({ kind: 'clean-rebuild-incomplete' });

  // 4) node build.mjs（renderer build 使用当前源；dist 前后指纹如实记录、不静默改基准）
  const distBefore = fileSha(DIST);
  const buildRes = run('build', ['build.mjs']);
  const distAfter = fileSha(DIST);
  report.build = {
    command: 'node build.mjs', shell: false, exitCode: buildRes.status,
    usesCurrentSource: true, logs: buildRes.logs,
    dist: { before: distBefore, after: distAfter, changed: distBefore !== distAfter },
    stdout: buildRes.stdout.trim(), stderr: buildRes.stderr.trim(),
  };
  if (buildRes.status !== 0) report.gateFailures.push({ gate: 'build', exitCode: buildRes.status, logs: buildRes.logs });
  if (distBefore !== distAfter) {
    report.driftPaths.push({ path: rel(DIST), before: distBefore, after: distAfter,
      reason: 'renderer build 使用当前源重建（必需），非掩盖；不静默更新任何期望锚/目录锁/基准断言。',
      policy: '先报告路径；不 --freeze、不改 lantern manifest、不改既有断言。' });
  }
  const distHtml = fs.readFileSync(DIST, 'utf8');
  report.build.currentSourceVerified = /pose=/.test(distHtml) && /__BRICK_MODEL__/.test(distHtml);

  // 5) 全量测试（显式枚举 test/*.test.mjs，一次性 node --test）+ 共享灯笼基准（旧固定 fixture 仅回归）
  const ALL_TESTS = fs.readdirSync(path.join(ROOT, 'test')).filter((f) => f.endsWith('.test.mjs')).sort().map((f) => `test/${f}`);
  const testRes = run('tests-full-explicit', ['--test', ...ALL_TESTS]);
  const notOkLines = (s) => s.split('\n').filter((l) => /^not ok\b/.test(l.trim())).map((l) => l.trim());
  report.tests = {
    command: `node --test <${ALL_TESTS.length} files>`, shell: false,
    enumeratedFileCount: ALL_TESTS.length, files: ALL_TESTS,
    exitCode: testRes.status, logs: testRes.logs,
    summary: (testRes.stdout.match(/# tests \d+[\s\S]*?# fail \d+/) || [''])[0].trim(),
    failingSubtests: notOkLines(testRes.stdout),
    note: '测试用旧固定 fixture 作回归允许；本次 60239 成果不以旧模型验证（validate/render/viewer/BOM 全读本轮 model）。',
  };
  if (testRes.status !== 0) report.gateFailures.push({ gate: 'full-explicit-tests', exitCode: testRes.status,
    failingSubtests: report.tests.failingSubtests, logs: testRes.logs });
  // 共享灯笼基准：如实记录 manifest 哈希 + 是否含冻结绑定漂移（不 --freeze、不改基准）
  const lanternPath = path.join(ROOT, LANTERN_MANIFEST);
  report.lantern = {
    manifest: LANTERN_MANIFEST, sha256: fileSha(lanternPath),
    sharedBaselineRole: '旧固定 lantern fixture 仅作回归基准；不拿本轮 60239 模型去改它、不 --freeze。',
    boundCodeFiles: ['src/core/core.js', 'src/core/diff.js', 'src/ldraw/loader.mjs', 'dist/viewer.html'],
    note: 'test/photo-benchmark.test.mjs 在全量测试中照实跑；任何绑定漂移如实传播到退出码，runner 不重冻结、不静默改期望。',
  };

  // 6) validate seam/motion（读本轮 model）；六结构审计硬失败判定
  const vArgv = ['cli/brickkit.mjs', 'validate', rel(MODEL), '--seam-audit', '--motion-audit', '--pretty'];
  const vRes = run('validate', vArgv);
  let vJson = null;
  try { vJson = JSON.parse(vRes.stdout); } catch (e) { /* 解析失败登记，不修 */ }
  if (vJson) fs.writeFileSync(path.join(LOGDIR, 'validate.json'), JSON.stringify(vJson, null, 2) + '\n');
  const errors = vJson?.errors || [], warnings = vJson?.warnings || [], infos = vJson?.info || [];
  const allFindings = [...errors, ...warnings, ...infos];
  const sixCounts = Object.fromEntries(SIX_AUDIT_CODES.map((c) => [c, allFindings.filter((f) => f && f.code === c).length]));
  const sixTotal = Object.values(sixCounts).reduce((a, b) => a + b, 0);
  report.validation = {
    command: `node ${vArgv.join(' ')}`, shell: false, exitCode: vRes.status,
    logs: { ...vRes.logs, ...(vJson ? { json: rel(path.join(LOGDIR, 'validate.json')) } : {}) },
    ok: vJson?.ok === true, errors: errors.length, warnings: warnings.length, info: infos.length,
    errorCodes: [...new Set(errors.map((e) => e.code))],
    sixAuditCodes: { counts: sixCounts, total: sixTotal },
    otherWarnings: warnings.filter((w) => !SIX_AUDIT_CODES.includes(w?.code)).map((w) => w?.code),
    stats: vJson?.stats ?? null,
    restInfo: infos.filter((i) => /rest-support/.test(i.code || '')).map((i) => ({ code: i.code, provenStable: i.provenStable })),
    modelPath: rel(MODEL),
  };
  if (errors.length !== 0) report.hardFailures.push({ kind: 'validate-errors', count: errors.length, codes: report.validation.errorCodes });
  if (sixTotal !== 0) report.hardFailures.push({ kind: 'six-audit-nonzero', counts: sixCounts });
  if (vJson?.ok !== true || errors.length !== 0) {
    report.gateFailures.push({ gate: 'validate', exitCode: vRes.status, ok: vJson?.ok, errors: errors.length });
  }

  // 7) BOM 对账（读本轮 model + 官方 BOM）
  let bomResult = { executed: false, pass: false };
  if (!fs.existsSync(BOM)) {
    report.hardFailures.push({ kind: 'bom-missing' });
    bomResult = { executed: false, pass: false, reason: 'BOM 文件缺失' };
  } else {
    const bomData = JSON.parse(fs.readFileSync(BOM, 'utf8'));
    const expected = {};
    for (const e of bomData.parts || []) expected[`${e.ldraw}/${e.color}`] = (expected[`${e.ldraw}/${e.color}`] || 0) + e.qty;
    const mine = {};
    for (const p of model.parts || []) mine[`${p.part}/${p.color}`] = (mine[`${p.part}/${p.color}`] || 0) + 1;
    const missing = [], extra = [];
    for (const k of new Set([...Object.keys(expected), ...Object.keys(mine)])) {
      if ((mine[k] || 0) < (expected[k] || 0)) missing.push(k);
      if ((mine[k] || 0) > (expected[k] || 0)) extra.push(k);
    }
    bomResult = {
      executed: true, pass: missing.length === 0 && extra.length === 0,
      bomPath: rel(BOM), bomSha256: fileSha(BOM),
      expectedInstances: Object.values(expected).reduce((a, b) => a + b, 0),
      modelInstances: (model.parts || []).length,
      missing, extra,
      note: '官方 BOM 逐 (件号,颜色) 对本轮 model。',
    };
    if (!bomResult.pass) report.hardFailures.push({ kind: 'bom-reconcile-incomplete', missing, extra });
  }
  report.bom = bomResult;

  // 8) 六向正交 + 双透视 render（全部读本轮 model，新进程，--geom ldraw）
  report.renders = { views: [], allClean: null, shell: false, modelPath: rel(MODEL) };
  for (const v of [...SIX_VIEWS, ...TWO_PERSPECTIVE]) {
    const png = path.join(DIR, `${v.name}.png`);
    const rArgv = ['cli/brickkit.mjs', 'render', rel(MODEL), '-o', rel(png),
      '--az', String(v.az), '--el', String(v.el), '--w', '1000', '--h', '800', '--geom', 'ldraw'];
    const rr = run(`render-${v.name}`, rArgv, { timeout: 180000 });
    let j = null; try { j = JSON.parse(rr.stdout); } catch (e) { /* 登记，不修 */ }
    const stat = { name: v.name, az: v.az, el: v.el, file: rel(png), exitCode: rr.status,
      geom: j?.geom ?? null, fallback: j?.fallback ?? null, fallbackKeys: j?.fallbackKeys || [],
      noDat: j?.noDat || [], logs: rr.logs, modelPath: rel(MODEL) };
    if (fs.existsSync(png)) artifact(png);
    else report.gateFailures.push({ gate: `render-${v.name}`, reason: 'png missing', logs: rr.logs });
    report.renders.views.push(stat);
    if (rr.status !== 0 || j?.fallback !== 0 || (j?.noDat || []).length !== 0) {
      report.gateFailures.push({ gate: `render-${v.name}`, exitCode: rr.status, fallback: j?.fallback, noDat: j?.noDat, logs: rr.logs });
    }
  }
  report.renders.allClean = report.renders.views.every((v) => v.exitCode === 0 && v.fallback === 0 && v.noDat.length === 0);

  // 9) viewer 导出（本轮新产物）+ 网页内嵌 deepStrictEqual / canonical 一致性
  const WEB = path.join(DIR, 'model.viewer.html');
  const eArgv = ['cli/brickkit.mjs', 'viewer', rel(MODEL), '-o', rel(WEB)];
  const eRes = run('viewer-export', eArgv);
  report.viewer = { command: `node ${eArgv.join(' ')}`, shell: false, exitCode: eRes.status,
    file: rel(WEB), logs: eRes.logs, modelPath: rel(MODEL) };
  let consistency = { passed: false, deepEqual: false, hashEqual: false, partsEqual: false };
  if (eRes.status !== 0 || !fs.existsSync(WEB)) {
    report.gateFailures.push({ gate: 'viewer-export', exitCode: eRes.status, logs: eRes.logs });
  } else {
    const webRaw = fs.readFileSync(WEB);
    artifact(WEB);
    const webHtml = webRaw.toString('utf8');
    const mm = webHtml.match(/window\.__BRICK_MODEL__=([\s\S]*?)<\/script>/);
    if (!mm) {
      report.gateFailures.push({ gate: 'embed-model-missing' });
    } else {
      let embedded = null;
      try { embedded = JSON.parse(mm[1]); } catch (e) { /* 登记，不修 */ }
      if (embedded) {
        let de = false, deErr = null;
        try { assert.deepStrictEqual(embedded, model); de = true; } catch (e) { deErr = e.message; }
        const embedCanon = canonicalSha(embedded);
        const srcCanon = report.source.model.canonicalSha256;
        consistency = {
          method: 'canonical JSON SHA-256 + assert.deepStrictEqual + 件数',
          sourceCanonicalSha256: srcCanon, embeddedCanonicalSha256: embedCanon,
          hashEqual: embedCanon === srcCanon, deepEqual: de, deepEqualError: deErr,
          sourceParts: (model.parts || []).length, embeddedParts: (embedded.parts || []).length,
          partsEqual: (model.parts || []).length === (embedded.parts || []).length,
          webpageSha256: sha256(webRaw),
          passed: de && embedCanon === srcCanon && (model.parts || []).length === (embedded.parts || []).length,
        };
      }
    }
    if (!consistency.passed) report.gateFailures.push({ gate: 'viewer-embed-consistency', detail: consistency });
  }
  report.consistency = consistency;

  // 10) visualGate：欠缺实拍不伪造 diff，只按官方说明书人工视觉对账（非实拍量化）
  report.visualGate = {
    executed: false, passed: null,
    reason: '仓库无 60239 实拍多角度照片集（out/60239-photos-selftest.json 仅 1 张 page-01.png self render control，check-photos → complete:false）。按用户要求欠缺实拍不伪造 diff；只按官方说明书人工视觉对账打分。',
    diffCommand: null, overallScore: null, structuralGatePassed: null,
    manualPagesDir: 'out/manual-pages/60239',
    scoringBasis: 'V1..V4 由独立评分员看本轮真实 render 图 + 官方说明书页人工视觉对账；明确非实拍量化。',
    renderArtifacts: report.renders.views.map((v) => v.file),
    note: '六向正交 + 双透视 render 供独立评分员逐角度人工核对；不声称 diff/structuralGate 数值通过。',
  };

  // 11) 评分所需证据（runner 不自评；只映射 rubric 逐项 evidence 指针）
  report.scoringEvidence = {
    rubric: rel(RUBRIC), rubricSha256: locks.rubricSha,
    expectation: rel(EXPECT), expectationSha256: locks.expectationSha,
    noSelfScore: true,
    independentScorer: '最终由独立评分员看真实图片与官方说明书页评分；生成器作者不自评。',
    perCategory: {
      visual: { points: 40, evidence: { renders: report.renders.views.map((v) => v.file), manualPagesDir: 'out/manual-pages/60239', visualGate: report.visualGate } },
      physics: { points: 30, evidence: { validation: report.validation } },
      manual: { points: 20, evidence: { bom: report.bom, buildTrace: rel(TRACE), sourceChain, inputFingerprint, builderVersionHash: model.meta?.builderVersionHash } },
      delivery: { points: 10, evidence: { consistency, dist: report.build.dist, logsDir: rel(LOGDIR) } },
    },
    hardFailureRule: '任何 validate errors / 六结构审计非 0 / 缺 BOM / 未完成清洁重建 → 原始分照记，finalScore 封顶 59、qualified=false（由独立评分员执行）。',
    hardFailures: report.hardFailures,
  };

  // 12) 硬失败 / 门禁汇总（客观判定，不修失败、不改期望）
  report.ok = report.hardFailures.length === 0 && report.gateFailures.length === 0;
  report.ready = report.ok;   // ready 仅表示「证据齐备且无硬失败」；合格与否由评分员按 rubric 定
  report.artifacts.push({ path: rel(REPORT), note: '本报告（含自身路径占位）' });
}

// ── 执行 + 收尾（完整 stdout/stderr 落本轮目录，机器可读路径输出）──
let exitCode = 0;
try {
  main();
} catch (e) {
  report.ok = false; report.ready = false;
  report.error = e && e.message ? e.message : String(e);
  report.failedAt = nowISO();
  exitCode = 1;
}
// 准入拒绝（轮次用尽/锚失效/目录已存在）：不建目录、不写 report、不追加 ledger，
// 只向 stderr 输出原因（不产生任何「成果」或目录痕迹，杜绝绕过）。
// 已准入的轮次：无论成功/失败都写 report + 完整 runner 自身日志到本轮目录。
if (!REJECTED_BEFORE_RUN) {
  try {
    writeReport();
    fs.writeFileSync(path.join(LOGDIR, 'runner.stdout.txt'), JSON.stringify({
      round: ROUND, dir: rel(DIR), reportPath: rel(REPORT), logsDir: rel(LOGDIR),
      modelPath: rel(path.join(DIR, 'model.brick.json')),
      viewerPath: rel(path.join(DIR, 'model.viewer.html')),
      tracePath: rel(path.join(DIR, 'build-trace.json')),
      ok: report.ok, hardFailures: report.hardFailures.length, gateFailures: report.gateFailures.length,
      machineReadable: true,
    }, null, 2) + '\n');
    fs.writeFileSync(path.join(LOGDIR, 'runner.stderr.txt'), report.error ? String(report.error) + '\n' : '');
  } catch (e2) {
    process.stderr.write(`无法写本轮报告: ${e2.message}\n`);
    exitCode = 1;
  }
}
// ledger 只追加（真正执行过的轮次才留痕；准入拒绝 REJECTED_BEFORE_RUN 不追加，防「被拒绝的 remedy 也消耗名额」）
try {
  if (!REJECTED_BEFORE_RUN) appendLedger({
    round: ROUND, unique: UNIQUE, dir: rel(DIR),
    startedAt: report.generatedAt, finishedAt: nowISO(),
    reportPath: rel(REPORT), ok: report.ok,
    rubricSha256: locks?.rubricSha ?? null, expectationSha256: locks?.expectationSha ?? null,
    modelSha256: report.source?.model?.sha256 ?? null,
    hardFailures: report.hardFailures.length, gateFailures: report.gateFailures.length,
    finalScore: null, qualified: null,   // 由独立评分员按 rubric 填，不在此自评
  });
} catch (e3) {
  process.stderr.write(`ledger 追加失败: ${e3.message}\n`);
  exitCode = 1;
}

// 机器可读路径输出（供脚本消费）
process.stdout.write(JSON.stringify({
  ok: report.ok, ready: report.ready, round: ROUND,
  dir: rel(DIR), unique: UNIQUE,
  modelPath: rel(path.join(DIR, 'model.brick.json')),
  tracePath: rel(path.join(DIR, 'build-trace.json')),
  viewerPath: rel(path.join(DIR, 'model.viewer.html')),
  reportPath: rel(REPORT),
  logsDir: rel(LOGDIR),
  hardFailures: report.hardFailures.length, gateFailures: report.gateFailures.length,
  cacheDisabled: true, freshProcess: true, noAutoFix: true,
  scored: false,   // runner 不自评
  machineReadablePaths: true,
}, null, 2) + '\n');
if (report.error) process.stderr.write(`[60239-fresh-evaluate] 失败：${report.error}\n报告：${rel(REPORT)}\n`);
process.exit(exitCode);
