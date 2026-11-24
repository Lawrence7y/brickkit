#!/usr/bin/env node
// tools/60239-fidelity-final-verify.mjs
//
// 60239 fidelity 集成的最终验收脚本（由 world.run 统一执行；本阶段只编写 + 定向冒烟，
// 不在此跑全量）。全部子进程用 spawnSync(shell:false) 调用当前仓库 CLI / node / build.mjs，
// 完整 stdout/stderr + 解析后的 JSON 一律归档到 out/60239-fidelity-delivery/validation/，
// 报告写 out/60239-fidelity-delivery/report.json。任一门禁失败 → 写失败报告并以非零退出。
//
// 做的事（逐项对应交接任务书）：
//   0. 记录本次运行时间戳；**绝不读取/复用任何旧报告当本次结果**（报告先清空重写）。
//   1. shell:false `node build.mjs` 重建 dist/viewer.html —— 因为 src/viewer/main.js 的
//      geomFor 已按 poseGeometryKey(part,color,pose) 取网格，而旧 dist 是 pose 上线前编译的，
//      不重建会把 seated-v1 人仔退回「站立 / fallback」。记录 dist 前后 sha256 且**显式报告
//      基准指纹漂移路径**，不静默更新任何期望锚或目录锁。
//   2. 全量显式枚举 test/*.test.mjs（86 个文件名逐个列出，非 `node --test` 自动发现），
//      shell:false 跑 `node --test <...all files...>`；另跑必要定向批次单独留痕。
//   3. shell:false `node cli/brickkit.mjs validate ... --seam-audit --motion-audit --pretty`；
//      门禁 ok===true、errors=0、六个结构审计 code=0，且 fidelity 结构化合同自洽。
//   4. shell:false 六向正交 render（az 0/180/270/90 el 5；az 0 el 88/-88）+ 双透视
//      render（az 35/215 el 26），全部 --geom ldraw；要求每张 fallback=0 / noDat 为空。
//   5. shell:false CLI viewer 导出到 out/60239-fidelity-delivery/60239.viewer.html
//      （独立新产物，**不改任何旧网页**），并从 model.meta.fidelity 生成一段可见的
//      fidelity 状态横幅注入该新网页（注入点在数据脚本之外，不破坏内嵌模型 JSON）。
//   6. 报告：源模型 / 网页 sha256、网页内嵌模型与源模型 assert.deepStrictEqual（纯数据
//      解析，不执行页面脚本）、canonical 哈希、BOM 对账、seated 缓存键在烘焙几何中存在、
//      全部 artifacts 清单与哈希。
//   7. 结构化 fidelity 状态检查：status 必须 in-progress（不冒充还原完成），四项未完成边界
//      必须在 meta.fidelity.inProgress 里逐条登记；坐进驾驶位必须标 blocked/uncertain。
//
// 执行：node tools/60239-fidelity-final-verify.mjs
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const CLI = path.join(ROOT, 'cli', 'brickkit.mjs');
const MODEL = path.join(ROOT, 'examples', '60239.brick.json');
const BOM = path.join(ROOT, 'examples', '60239.bom.json');
const DIST = path.join(ROOT, 'dist', 'viewer.html');
const OUT = path.join(ROOT, 'out', '60239-fidelity-delivery');
const LOGDIR = path.join(OUT, 'validation');
const WEBPAGE = path.join(OUT, '60239.viewer.html');
const REPORT = path.join(OUT, 'report.json');

const rel = (p) => path.relative(ROOT, p).split(path.sep).join('/');
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const nowISO = () => new Date().toISOString();

// 绝不覆盖的旧网页（防御性守卫）
const FORBIDDEN_TARGETS = [
  path.join(ROOT, 'out', '60239', '60239.viewer.html'),
  path.join(ROOT, 'out', '60239.viewer.html'),
  path.join(ROOT, 'out', '60239-latest-delivery', '60239-latest.viewer.html'),
];
const SIX_AUDIT_CODES = [
  'seam-disconnected', 'vertical-through-seam', 'cantilever-single-stud',
  'stud-intrusion', 'hinge-overconstrained', 'mech-collision',
];
// 全量显式枚举（本次运行当刻从 test/ 读取全部 *.test.mjs，逐文件名列出，不自动发现）
const ALL_TESTS = fs.readdirSync(path.join(ROOT, 'test'))
  .filter((f) => f.endsWith('.test.mjs')).sort().map((f) => `test/${f}`);
// 已知的「预存在基准指纹漂移」测试：photo-benchmark.test.mjs 钉死 bench/manifests/lantern-gt.v1.json
// 里 core.js / loader.mjs / dist/viewer.html 的 blob 哈希；core.js 的期望连 HEAD 都对不上（会话前即漂移），
// loader/dist 由本阶段 pose 接线 + node build.mjs 进一步变化。按任务「先报告路径，不静默更新期望锚
// 或目录锁，不为全量绿破坏基准」：不 --freeze 重冻结、不改 manifest。
//
// 【独立审查修复 2026-11-09】旧版本把该红测从 gated 批次里剔除、且「不据以判脚本失败」，
// 造成「真实失败测试不传播到退出码、脚本仍 ok:true」的失败传播缺口。本版改为：
//   · 全量 86 文件**一次性** `node --test`（ALL_TESTS 全量、不剔除任何文件）；
//   · 真实失败一律传播：`exitCode!==0` ⇒ 进 report.gateFailures ⇒ 末尾 report.ok=false 且脚本 exit(1)；
//   · 该红测仍单独分类为 knownDrift（reason/policy 如实上报），但**绝不**把它转成绿、也不
//     冒充「全量全绿」；只有 world.run 在证据充分后统一重冻结 manifest 才能让全量转绿。
const KNOWN_DRIFT_TEST = 'test/photo-benchmark.test.mjs';
const KNOWN_DRIFT_REASON = 'bench/manifests/lantern-gt.v1.json 冻结的 code.core(4bc43689…)/code.loader(21d0992a…)/code.viewerHtml(e295e4ca…) blob 与当前工作树不符：core.js 期望连 HEAD 都对不上（会话前即漂移），loader/dist 由 pose 接线 + build.mjs 变化。按「先报告路径、不静默更新期望锚或目录锁、不为全量绿破坏基准」不重冻结；该红测会如实传播到退出码。';
// 必要定向批次（单独留痕，便于定位）
const TARGETED_TESTS = [
  'test/minifig-pose.test.mjs', 'test/rest-support.test.mjs',
  'test/core.test.mjs', 'test/physics-audit.test.mjs', 'test/viewer-xray.test.mjs',
  'test/minifig-audit-semantics.test.mjs', 'test/p16c-cabin-minifig.test.mjs',
  'test/p17c-superstructure.test.mjs', 'test/p18-60239-full.test.mjs',
  'test/60239-manual-fidelity.test.mjs', 'test/ldraw-anchor-fidelity.test.mjs',
  'test/ldraw-loader.test.mjs', 'test/ldraw.test.mjs', 'test/builder.test.mjs',
];
const SIX_VIEWS = [
  { name: 'front', az: 0, el: 5 }, { name: 'back', az: 180, el: 5 },
  { name: 'left', az: 270, el: 5 }, { name: 'right', az: 90, el: 5 },
  { name: 'top', az: 0, el: 88 }, { name: 'bottom', az: 0, el: -88 },
];
const TWO_PERSPECTIVE = [
  { name: 'perspective', az: 35, el: 26 }, { name: 'perspective-opposite', az: 215, el: 26 },
];

// canonical 序列化（对象键字典序递归排序，数组保序）用于语义哈希
function canonical(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
}
const canonicalSha = (obj) => sha256(Buffer.from(canonical(obj), 'utf8'));

const report = {
  ok: false,
  generatedAt: nowISO(),
  purpose: '60239 fidelity 集成最终验收：build / 全量显式枚举测试 / validate seam-motion / 六向正交+双透视 render / viewer 导出 / 网页内嵌 deepEqual / BOM / artifacts / fidelity 合同',
  note: '本次报告从零重写，不读取任何旧报告当结果；所有子进程 shell:false；dist 指纹漂移显式上报路径；任何真实失败（含已知基准漂移红测）都传播到 report.ok=false 与非零退出码，不冒充全绿。',
  source: null, dist: null, build: null, tests: null, validation: null,
  renders: null, export: null, webpage: null, consistency: null,
  bom: null, fidelity: null, visualGate: null, gateFailures: [],
  artifacts: [], commands: [], driftPaths: [],
};

function writeReport() {
  fs.mkdirSync(LOGDIR, { recursive: true });
  fs.writeFileSync(REPORT, JSON.stringify(report, null, 2) + '\n');
}
function fail(msg) { throw new Error(msg); }

/** shell:false 运行一个命令，完整 stdout/stderr 落盘到 LOGDIR，返回 { status, stdout, stderr, logs }。 */
function run(label, argv, { timeout = 600000 } = {}) {
  const cmdStr = `node ${argv.map((a) => String(a).includes(' ') ? `"${a}"` : a).join(' ')}`;
  report.commands.push(cmdStr);
  const r = spawnSync(process.execPath, argv, {
    cwd: ROOT, encoding: 'utf8', shell: false, maxBuffer: 128 * 1024 * 1024, timeout,
  });
  const stdout = r.stdout ?? '', stderr = r.stderr ?? '';
  const oLog = path.join(LOGDIR, `${label}.stdout.txt`), eLog = path.join(LOGDIR, `${label}.stderr.txt`);
  fs.writeFileSync(oLog, stdout); fs.writeFileSync(eLog, stderr);
  if (r.error) fail(`[${label}] 无法启动: ${r.error.message}`);
  return { status: r.status, signal: r.signal ?? null, stdout, stderr, logs: { stdout: rel(oLog), stderr: rel(eLog) } };
}

/** 解析 CLI 的 JSON stdout（render/validate/viewer 都打印单行 JSON）。 */
function parseJson(label, res) {
  if (res.status !== 0) fail(`[${label}] 退出码 ${res.status}；日志 ${JSON.stringify(res.logs)}\nstderr: ${res.stderr.slice(0, 500)}`);
  let j;
  try { j = JSON.parse(res.stdout); }
  catch (e) { fail(`[${label}] stdout 非法 JSON: ${e.message}；日志 ${JSON.stringify(res.logs)}`); }
  return j;
}

/** 把产物登记进 artifacts（路径 + sha256 + bytes）。 */
function artifact(file) {
  if (!fs.existsSync(file)) fail(`产物缺失: ${rel(file)}`);
  const raw = fs.readFileSync(file);
  const entry = { path: rel(file), sha256: sha256(raw), bytes: raw.length };
  report.artifacts.push(entry);
  return entry;
}

function main() {
  fs.mkdirSync(OUT, { recursive: true });
  fs.mkdirSync(LOGDIR, { recursive: true });
  for (const f of FORBIDDEN_TARGETS) {
    if (path.resolve(WEBPAGE) === path.resolve(f)) fail(`目标网页命中禁止覆盖的旧产物: ${rel(f)}`);
  }

  // ── 源模型 / BOM / dist 现状 ──
  if (!fs.existsSync(MODEL)) fail(`找不到模型: ${rel(MODEL)}`);
  const modelRaw = fs.readFileSync(MODEL);
  let model;
  try { model = JSON.parse(modelRaw.toString('utf8')); }
  catch (e) { fail(`模型 JSON 解析失败: ${e.message}`); }
  report.source = {
    path: rel(MODEL), sha256: sha256(modelRaw), canonicalSha256: canonicalSha(model),
    bytes: modelRaw.length, parts: model.parts.length,
    status: model.meta?.status ?? null,
    posedParts: model.parts.filter((p) => p.pose).map((p) => `${p.id}:${p.pose}`),
  };
  artifact(MODEL);

  const distBefore = sha256(fs.readFileSync(DIST));
  report.dist = { path: rel(DIST), before: { sha256: distBefore }, after: null, changed: null };

  // ── 步骤 1：node build.mjs（重建 dist 让 seated 网格按 poseGeometryKey 解析）──
  const buildRes = run('build', ['build.mjs']);
  report.build = {
    command: 'node build.mjs', shell: false, exitCode: buildRes.status,
    stdout: buildRes.stdout.trim(), stderr: buildRes.stderr.trim(), logs: buildRes.logs,
  };
  if (buildRes.status !== 0) fail(`node build.mjs 退出码 ${buildRes.status}`);
  const distAfter = sha256(fs.readFileSync(DIST));
  report.dist.after = { sha256: distAfter };
  report.dist.changed = distBefore !== distAfter;
  if (report.dist.changed) {
    // 基准指纹漂移：显式上报路径，不静默改期望锚 / 目录锁 / 基准断言
    report.driftPaths.push({
      path: rel(DIST), before: distBefore, after: distAfter,
      reason: 'src/viewer/main.js 的 geomFor 已改用 poseGeometryKey，旧 dist 是 pose 上线前编译的；重建是 seated-v1 网格正确解析的必要条件，不是掩盖。',
      policy: '先报告路径：不静默更新任何期望锚 / 目录锁 / 基准断言；相关既有断言（P18 等）按真实交付状态另做结构化合同。',
    });
  }
  // 构建产物必须真的含 poseGeometryKey 逻辑（否则 seated 会 fallback 到站立）
  const distHtml = fs.readFileSync(DIST, 'utf8');
  if (!/pose=/.test(distHtml) || !/__BRICK_MODEL__/.test(distHtml)) {
    fail('重建后的 dist/viewer.html 缺少 pose 缓存键逻辑或 <!--MODEL--> 注入锚点');
  }

  // ── 步骤 2：全量显式枚举测试（一次性 86 文件）+ 必要定向批次 ──
  // 【独立审查修复】旧版把 photo-benchmark 红测剔出 gated 批次且「不据以判失败」，导致真实失败
  // 不传播到退出码、脚本仍 ok:true。本版：ALL_TESTS 全量一次性跑；任何非零退出码都进入
  // report.gateFailures，末尾据此把 report.ok=false 且 process.exit(1)。knownDrift 只做分类上报，
  // 不豁免、不冒充全绿、不重冻结。
  const targetedRes = run('tests-targeted', ['--test', ...TARGETED_TESTS]);
  const fullRes = run('tests-full-explicit', ['--test', ...ALL_TESTS]);   // 全量 86，不剔除任何文件
  const driftRes = run('tests-known-drift', ['--test', KNOWN_DRIFT_TEST]); // 单跑仅用于分类/留痕
  const notOkLines = (stdout) => stdout.split('\n').filter((l) => /^not ok\b/.test(l.trim())).map((l) => l.trim());
  const fullFailNames = notOkLines(fullRes.stdout);
  const driftFailNames = notOkLines(driftRes.stdout);
  const allTestsPassed = targetedRes.status === 0 && fullRes.status === 0;
  report.tests = {
    targeted: { files: TARGETED_TESTS, exitCode: targetedRes.status, logs: targetedRes.logs,
      summary: (targetedRes.stdout.match(/# tests \d+[\s\S]*?# fail \d+/) || [''])[0].trim() },
    fullExplicit: { enumeratedFileCount: ALL_TESTS.length, files: ALL_TESTS,
      exitCode: fullRes.status, logs: fullRes.logs,
      summary: (fullRes.stdout.match(/# tests \d+[\s\S]*?# fail \d+/) || [''])[0].trim(),
      failingSubtests: fullFailNames },
    knownDrift: {
      file: KNOWN_DRIFT_TEST, exitCode: driftRes.status, logs: driftRes.logs,
      failingSubtests: driftFailNames,
      reason: KNOWN_DRIFT_REASON,
      policy: '不 --freeze 重冻结、不改 manifest、不改基准断言；该红测如实传播到退出码（report.ok=false / exit 1），不冒充零失败、不剔出全量枚举。',
      summary: (driftRes.stdout.match(/# tests \d+[\s\S]*?# fail \d+/) || [''])[0].trim(),
    },
    allTestsPassed,
    shell: false,
  };
  // 真实失败一律进 gateFailures（末尾决定 exit 码），绝不「容忍红测还报 ok:true」。
  if (targetedRes.status !== 0) {
    report.gateFailures.push({ gate: 'targeted-tests', exitCode: targetedRes.status,
      failingSubtests: notOkLines(targetedRes.stdout), logs: targetedRes.logs });
  }
  if (fullRes.status !== 0) {
    report.gateFailures.push({ gate: 'full-explicit-tests', exitCode: fullRes.status,
      enumeratedFileCount: ALL_TESTS.length, failingSubtests: fullFailNames, logs: fullRes.logs,
      knownDriftClassification: fullFailNames.length && driftFailNames.length
        ? `全量批次含 ${KNOWN_DRIFT_TEST} 的预存在基准指纹漂移（已单独分类，见 tests.knownDrift），但仍按真实失败传播到退出码；是否重冻结由 world.run 统一决定。`
        : null });
  }
  report.driftPaths.push({
    path: KNOWN_DRIFT_TEST, kind: 'test-manifest-fingerprint',
    exitCode: driftRes.status, failingSubtests: driftFailNames, reason: KNOWN_DRIFT_REASON,
    policy: '预存在漂移，显式上报且不豁免（传播到 report.ok / exit 码）；本脚本不擅自 --freeze。',
  });

  // ── 步骤 3：validate seam/motion ──
  const validateArgv = ['cli/brickkit.mjs', 'validate', rel(MODEL), '--seam-audit', '--motion-audit', '--pretty'];
  const vRes = run('validate', validateArgv);
  const vJson = parseJson('validate', vRes);
  fs.writeFileSync(path.join(LOGDIR, 'validate.json'), JSON.stringify(vJson, null, 2) + '\n');
  const errors = vJson.errors || [], warnings = vJson.warnings || [], infos = vJson.info || [];
  const allFindings = [...errors, ...warnings, ...infos];
  const sixCounts = {};
  for (const c of SIX_AUDIT_CODES) sixCounts[c] = allFindings.filter((f) => f && f.code === c).length;
  const sixTotal = Object.values(sixCounts).reduce((a, b) => a + b, 0);
  report.validation = {
    command: `node ${validateArgv.join(' ')}`, shell: false, exitCode: vRes.status,
    logs: { ...vRes.logs, json: rel(path.join(LOGDIR, 'validate.json')) },
    ok: vJson.ok === true, errors: errors.length, warnings: warnings.length, info: infos.length,
    sixAuditCodes: { counts: sixCounts, total: sixTotal },
    stats: vJson.stats ?? null,
    infos: infos.map((i) => i?.code),
    otherWarnings: warnings.filter((w) => !SIX_AUDIT_CODES.includes(w?.code)).map((w) => w?.code),
  };
  if (vJson.ok !== true) fail('validate ok 非 true');
  if (errors.length !== 0) fail(`validate errors=${errors.length}，要求 0`);
  if (sixTotal !== 0) fail(`六个结构审计 code 非全零: ${JSON.stringify(sixCounts)}`);
  // 其余 warning 也应为 0（不降低门槛）
  if (warnings.filter((w) => !SIX_AUDIT_CODES.includes(w?.code)).length !== 0) {
    fail(`validate 出现非门禁 warning: ${JSON.stringify(report.validation.otherWarnings)}`);
  }
  // 结构化 fidelity 合同
  const fidelity = model.meta?.fidelity;
  report.fidelity = {
    status: model.meta?.status, verdict: fidelity?.verdict,
    posedMinifig: fidelity?.posedMinifig ?? null,
    fixed: fidelity?.fixed ?? null, inProgress: fidelity?.inProgress ?? null,
    knownIssuesCount: (model.meta?.knownIssues || []).length,
    contract: null,
  };
  if (!fidelity) fail('模型缺 meta.fidelity 结构化合同');
  if (model.meta.status !== 'manual-fidelity-in-progress' || fidelity.verdict !== 'manual-fidelity-in-progress') {
    fail(`fidelity 状态必须如实标 in-progress，实际 status=${model.meta.status} verdict=${fidelity.verdict}`);
  }
  if (model.meta.status === 'complete') fail('不得声称说明书还原完成');
  for (const k of ['minifigSeatedInCabin', 'exportLdrawOrigin', 'frontWhitePiecesL02', 'wheelGroundContactL03']) {
    if (typeof fidelity.inProgress?.[k] !== 'string' || !fidelity.inProgress[k]) fail(`fidelity.inProgress.${k} 缺失`);
  }
  if (!/blocked/.test(fidelity.inProgress.minifigSeatedInCabin) || !/uncertain|质量代理/.test(fidelity.inProgress.minifigSeatedInCabin)) {
    fail('坐进驾驶位必须标 blocked 且说明 uncertain 根因（不得重分类成 stable 凑绿）');
  }
  // BOM 对账
  const bom = JSON.parse(fs.readFileSync(BOM, 'utf8'));
  const bomRef = {};
  for (const e of bom.parts) bomRef[`${e.ldraw}/${e.color}`] = (bomRef[`${e.ldraw}/${e.color}`] || 0) + e.qty;
  const mine = {};
  for (const p of model.parts) mine[`${p.part}/${p.color}`] = (mine[`${p.part}/${p.color}`] || 0) + 1;
  const missing = [], extra = [];
  for (const k of new Set([...Object.keys(bomRef), ...Object.keys(mine)])) {
    if ((mine[k] || 0) < (bomRef[k] || 0)) missing.push(k);
    if ((mine[k] || 0) > (bomRef[k] || 0)) extra.push(k);
  }
  report.bom = {
    path: rel(BOM), sha256: sha256(fs.readFileSync(BOM)),
    parts: model.parts.length, bomTotal: bom.parts.reduce((s, e) => s + e.qty, 0),
    missing, extra, pass: model.parts.length === 91 && missing.length === 0 && extra.length === 0,
  };
  if (!report.bom.pass) fail(`BOM 对账失败: parts=${model.parts.length} missing=${missing.length} extra=${extra.length}`);
  report.fidelity.contract = { passed: true, note: 'status/verdict/四项 inProgress/fidelity.pose/BOM 全部自洽' };

  // ── 步骤 4：六向正交 + 双透视 render（全部 --geom ldraw，fallback=0 / noDat 空）──
  const renderViews = [...SIX_VIEWS, ...TWO_PERSPECTIVE];
  report.renders = { views: [], allClean: null, shell: false };
  for (const v of renderViews) {
    const outPng = path.join(OUT, `${v.name}.png`);
    const argv = ['cli/brickkit.mjs', 'render', rel(MODEL), '-o', rel(outPng),
      '--az', String(v.az), '--el', String(v.el), '--w', '1000', '--h', '800', '--geom', 'ldraw'];
    const rr = run(`render-${v.name}`, argv, { timeout: 180000 });
    const j = parseJson(`render-${v.name}`, rr);
    const stat = {
      name: v.name, az: v.az, el: v.el, file: rel(outPng),
      exitCode: rr.status, geom: j.geom, ldraw: j.ldraw, fallback: j.fallback,
      fallbackKeys: j.fallbackKeys || [], noDat: j.noDat || [], logs: rr.logs,
    };
    artifact(outPng);
    report.renders.views.push(stat);
    if (j.geom !== 'ldraw') fail(`[render ${v.name}] geom 非 ldraw`);
    if ((j.fallback || 0) !== 0) fail(`[render ${v.name}] fallback=${j.fallback}（seated 网格未对齐会退化到站立）: ${JSON.stringify(j.fallbackKeys)}`);
    if ((j.noDat || []).length !== 0) fail(`[render ${v.name}] noDat 非空: ${JSON.stringify(j.noDat)}`);
  }
  report.renders.allClean = report.renders.views.every((v) => v.fallback === 0 && v.noDat.length === 0);

  // ── 步骤 5：viewer 导出（独立新产物，不改旧网页）──
  const viewerArgv = ['cli/brickkit.mjs', 'viewer', rel(MODEL), '-o', rel(WEBPAGE)];
  const eRes = run('viewer-export', viewerArgv);
  report.export = {
    command: `node ${viewerArgv.join(' ')}`, shell: false, exitCode: eRes.status,
    stdout: eRes.stdout.trim(), stderr: eRes.stderr.trim(), logs: eRes.logs,
  };
  if (eRes.status !== 0) fail(`viewer 导出退出码 ${eRes.status}`);
  if (!fs.existsSync(WEBPAGE)) fail(`viewer 未产出: ${rel(WEBPAGE)}`);

  // 正式网页标清 fidelity 状态：注入可见横幅（只改这个新网页，不碰旧网页、不动内嵌模型脚本）。
  // 横幅内容由 model.meta.fidelity 生成，明确「未还原完成」及四项未完成边界。
  let html = fs.readFileSync(WEBPAGE, 'utf8');
  const statusText = `说明书还原状态：${model.meta.status}（未完成，不等同于还原完成）`;
  const unfinished = Object.entries(fidelity.inProgress).map(([k, v]) => `<li><b>${k}</b>：${String(v).replace(/</g, '&lt;')}</li>`).join('');
  const banner = `<aside id="fidelity-banner" style="position:fixed;left:12px;bottom:12px;z-index:9999;max-width:min(560px,92vw);padding:12px 14px;border:2px solid #b26a00;border-radius:10px;background:#fff7e6;color:#4a2f00;font:13px/1.5 system-ui,sans-serif;box-shadow:0 6px 24px rgba(0,0,0,.22)"><strong style="font-size:14px">${statusText}</strong><div style="margin:6px 0">已落地：p161 pose=seated-v1 真实屈腿（网格/碰撞盒/连接器同源）；L-01 尾部外挑已修复。</div><ul style="margin:4px 0 0;padding-left:18px">${unfinished}</ul><div style="margin-top:6px;font-size:12px;color:#6b4a10">证据：${rel(path.join(ROOT, 'docs', '60239-fidelity-integration.md'))} · 坐姿为独立配件，未坐进驾驶位</div></aside>`;
  // 注入到 </body> 之前：不影响 <script>window.__BRICK_MODEL__=…</script> 的纯数据解析
  if (!html.includes('</body>')) fail('viewer 产物缺 </body>，无法注入 fidelity 横幅');
  html = html.replace('</body>', () => `${banner}\n</body>`);
  fs.writeFileSync(WEBPAGE, html);
  report.webpage = { path: rel(WEBPAGE), fidelityBannerInjected: true, bannerStatus: statusText };

  // ── 步骤 6：网页内嵌模型 deepEqual + 源/网页哈希 + seated 缓存键存在性 ──
  const webRaw = fs.readFileSync(WEBPAGE);
  const webHtml = webRaw.toString('utf8');
  const webSha = sha256(webRaw);
  artifact(WEBPAGE);
  const mm = webHtml.match(/window\.__BRICK_MODEL__=([\s\S]*?)<\/script>/);
  if (!mm) fail('产物 HTML 未找到 window.__BRICK_MODEL__ 内嵌模型（纯数据解析，不执行页面脚本）');
  let embedded;
  try { embedded = JSON.parse(mm[1]); }
  catch (e) { fail(`内嵌模型 JSON 解析失败: ${e.message}`); }
  let deepEqual = false, deepEqualErr = null;
  try { assert.deepStrictEqual(embedded, model); deepEqual = true; }
  catch (e) { deepEqualErr = e.message; }
  const hashEqual = canonicalSha(embedded) === report.source.canonicalSha256;
  // 内嵌烘焙几何必须包含 seated 缓存键，且不含「站立 73200 键被引用」的退化
  const gm = webHtml.match(/window\.__LDRAW_GEOM__=([\s\S]*?)<\/script>/);
  let seatedKeyPresent = false, bakedKeys = [];
  if (gm) {
    try {
      const baked = JSON.parse(gm[1]);
      bakedKeys = Object.keys(baked.data || {}).filter((k) => k.startsWith('73200'));
      seatedKeyPresent = bakedKeys.includes('73200|272|pose=seated-v1');
    } catch (e) { /* 解析失败则 seatedKeyPresent 保持 false，下面判失败 */ }
  }
  report.webpage.sha256 = webSha;
  report.webpage.bytes = webRaw.length;
  report.consistency = {
    method: 'canonical JSON SHA-256 + assert.deepStrictEqual + 件数 + 内嵌 seated 缓存键',
    sourceSha256: report.source.sha256, webpageSha256: webSha,
    modelCanonicalSha256: report.source.canonicalSha256,
    embeddedCanonicalSha256: canonicalSha(embedded),
    hashEqual, deepEqual, deepEqualError: deepEqualErr,
    sourceParts: model.parts.length, embeddedParts: (embedded.parts || []).length,
    partsEqual: model.parts.length === (embedded.parts || []).length,
    bakedSeatedKeys: bakedKeys, seatedKeyPresent,
    passed: false,
  };
  if (!deepEqual) fail(`网页内嵌模型与源模型 deepStrictEqual 失败: ${deepEqualErr}`);
  if (!hashEqual) fail('网页内嵌模型 canonical 哈希与源模型不一致');
  if (!report.consistency.partsEqual) fail('网页内嵌模型件数与源模型不一致');
  if (!seatedKeyPresent) fail(`内嵌烘焙几何缺 seated-v1 缓存键（会退化成站立）: ${JSON.stringify(bakedKeys)}`);
  report.consistency.passed = true;

  // ── 视觉/说明书门禁：如实声明「未执行、不得当作通过」──
  // 【独立审查修复】旧版全文无 diff/structuralGate，易被误读成「已过视觉门禁」。本版显式落一个
  // visualGate 字段：仓库无 60239 实拍照片集（out/60239-photos-selftest.json 只有 1 张 page-01.png
  // 「self render control」，check-photos → complete:false），brickkit diff / overall.score /
  // structuralGate.passed 无法在不伪造证据的前提下运行。按 AGENTS.md 四大红线第 3 条，六向+顶底
  // 正交 render 只用于人工逐角度留存，不是数值视觉对账；绝不把 test 绿或 render 成功说成视觉/说明书对齐。
  report.visualGate = {
    executed: false,
    passed: null,                       // 未执行 ⇒ 既非 true 也非 false，绝不填 true
    reason: '仓库无 60239 实拍多角度照片集：唯一候选 out/60239-photos-selftest.json 仅 1 张 page-01.png「self render control」（check-photos → complete:false），不足以做四向+顶底正交数值对账与单视角一票否决。',
    diffCommand: null,
    overallScore: null,
    structuralGatePassed: null,
    agConformance: 'AGENTS.md 四大红线第 3 条（四向+顶底正交视觉对账 + diff 双门槛 overall.score≥0.6 且 structuralGate.passed===true）**未满足**；本验收只交付结构与产物证据，不宣称视觉保真或说明书对齐。',
    manualPagesReviewedButNotScored: 'page-20/21/22/28/31/32/33 仅用于逐页人工核对装配关系（见 docs/60239-fidelity-integration.md），未纳入 diff 数值门禁。',
  };

  // ── 收尾：所有日志/摘要归档路径清单 ──
  report.artifacts.push({ path: rel(REPORT), note: '本报告（写于最终判定之后，含自身路径占位）' });
  // 真实失败传播：任何 gateFailure（含已知基准漂移红测）都让 report.ok=false 且交给下方非零退出，
  // 绝不「容忍红测还报 ok:true」。产物仍完整落盘供复核。
  report.ok = report.gateFailures.length === 0;
}

try {
  main();
} catch (e) {
  report.ok = false;
  report.error = e && e.message ? e.message : String(e);
  report.failedAt = nowISO();
  writeReport();
  process.stderr.write(`[60239-fidelity-final-verify] 失败：${report.error}\n`);
  process.stderr.write(`[60239-fidelity-final-verify] 报告（含已存档日志）：${rel(REPORT)}\n`);
  process.exit(1);
}

writeReport();
const failed = report.gateFailures.length > 0;
if (failed) {
  process.stderr.write(`[60239-fidelity-final-verify] 未就绪（ready:false）：${report.gateFailures.length} 项真实门禁失败已传播到非零退出码。\n`);
  for (const g of report.gateFailures) {
    process.stderr.write(`  · ${g.gate} exit=${g.exitCode} 失败子测试=${(g.failingSubtests || []).length} 日志=${JSON.stringify(g.logs)}\n`);
  }
  process.stderr.write(`  已知基准指纹漂移不豁免、不重冻结；全量测试未全绿，不得宣称通过。报告：${rel(REPORT)}\n`);
  process.exit(1);
}
process.stdout.write(`[60239-fidelity-final-verify] 成功：${rel(WEBPAGE)}\n`);
process.stdout.write(`[60239-fidelity-final-verify] 全量显式枚举 ${report.tests.fullExplicit.enumeratedFileCount} 文件一次跑完 | 六向+双透视 render ${report.renders.views.length} 张 | 网页 deepEqual ${report.consistency.deepEqual} | seatedKey ${report.consistency.seatedKeyPresent} | visualGate.executed=${report.visualGate.executed}\n`);
process.stdout.write(`[60239-fidelity-final-verify] dist 指纹漂移：${report.dist.changed ? '有（已上报路径，见 report.driftPaths）' : '无'}\n`);
process.stdout.write(`[60239-fidelity-final-verify] 报告：${rel(REPORT)}\n`);
process.exit(0);
