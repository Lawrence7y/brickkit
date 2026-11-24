#!/usr/bin/env node
// tools/export-60239-latest.mjs
//
// 用「当前权威成品模型」重新导出 60239 单文件 3D 网页，并做源/网页模型一致性复核。
//
// 权威来源（本次交接只读确认，见素材证据）：
//   - scripts/gen-60239.mjs:127  b.save('examples/60239.brick.json')  —— 生成器唯一落盘目标
//   - scripts/gen-60239.mjs:57   meta.buildScript = 'scripts/gen-60239.mjs'
//   - examples/60239.brick.json:8/:32  buildScript 同上、status='complete'、front='+x'
//   - examples/60239.fixed.brick.json 是冻结负样本（meta.legacyBaseline=true），**绝不使用**
//   - docs/minifig-audit-fix.md:6  此前修复只动 src/core/core.js 审计逻辑，未动模型/生成器/CLI
//
// 本脚本只做三件事，绝不重新生成模型、绝不 build、绝不改 core/catalog/测试/基准：
//   1. shell:false 调用当前 CLI validate --seam-audit --motion-audit --pretty，保留完整
//      stdout/stderr 与解析后的 JSON；门禁 errors=0 且 6 个结构审计 code=0，
//      其余 info（gravity-overhang-uncertain / declared-overlap 等）如实记录。
//   2. shell:false 调用当前 CLI viewer 导出到独立目录 out/60239-latest-delivery/，
//      使用现有 dist/viewer.html（不 build；记录其前后哈希并断言未变）。不覆盖旧网页。
//   3. 从产物 HTML 中「按数据解析」取出内嵌模型（不执行页面脚本），与权威模型做
//      canonical JSON 哈希 + deepStrictEqual 双重语义对账，而非仅检查文件存在。
//
// 报告写入 out/60239-latest-delivery/report.json；任一导出/验证失败 → 写失败报告并以非零退出。
// 执行：node tools/export-60239-latest.mjs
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
const DIST = path.join(ROOT, 'dist', 'viewer.html');
const OUT = path.join(ROOT, 'out', '60239-latest-delivery');
const WEBPAGE = path.join(OUT, '60239-latest.viewer.html');
const REPORT = path.join(OUT, 'report.json');

// 绝不覆盖的历史网页 / 冻结负样本；仅作为防御性守卫
const FORBIDDEN_TARGETS = [
  path.join(ROOT, 'out', '60239', '60239.viewer.html'),
  path.join(ROOT, 'out', '60239.viewer.html'),
];
const SIX_AUDIT_CODES = [
  'seam-disconnected',
  'vertical-through-seam',
  'cantilever-single-stud',
  'stud-intrusion',
  'hinge-overconstrained',
  'mech-collision',
];

const rel = (p) => path.relative(ROOT, p).split(path.sep).join('/');
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const iso = (p) => fs.statSync(p).mtime.toISOString();
const nowISO = () => new Date().toISOString();

// 稳定（canonical）序列化：对象键按字典序递归排序，数组保序。用于「语义一致」哈希。
function canonical(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  const keys = Object.keys(v).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
}
const canonicalSha = (obj) => sha256(Buffer.from(canonical(obj), 'utf8'));

const report = {
  ok: false,
  generatedAt: nowISO(),
  purpose: '用当前权威成品模型重新导出 60239 网页并做源/网页模型一致性复核',
  model: null,
  validation: null,
  dist: null,
  export: null,
  webpage: null,
  consistency: null,
  commands: [],
};

function writeReport() {
  try {
    fs.writeFileSync(REPORT, JSON.stringify(report, null, 2) + '\n');
  } catch (e) {
    process.stderr.write(`[export-60239-latest] 无法写入报告: ${e.message}\n`);
  }
}
function fail(msg) {
  const err = new Error(msg);
  err.__exportFail = true;
  throw err;
}

function main() {
  // —— 前置：只写独立输出目录，目录先建 ——
  fs.mkdirSync(OUT, { recursive: true });
  for (const f of FORBIDDEN_TARGETS) {
    if (path.resolve(WEBPAGE) === path.resolve(f)) fail(`目标网页路径命中禁止覆盖的历史产物: ${rel(f)}`);
  }

  // —— 读取权威模型（只读；绝不重新生成，以免覆盖修复）——
  if (!fs.existsSync(MODEL)) fail(`找不到权威模型: ${rel(MODEL)}`);
  const modelRaw = fs.readFileSync(MODEL);
  let authoritative;
  try { authoritative = JSON.parse(modelRaw.toString('utf8')); }
  catch (e) { fail(`权威模型不是合法 JSON: ${e.message}`); }
  if (!Array.isArray(authoritative.parts)) fail('权威模型缺少 parts 数组');
  const modelPartCount = authoritative.parts.length;

  report.model = {
    path: rel(MODEL),
    sha256: sha256(modelRaw),
    canonicalSha256: canonicalSha(authoritative),
    bytes: modelRaw.length,
    parts: modelPartCount,
    mtime: iso(MODEL),
    meta: {
      name: authoritative.meta?.name ?? null,
      buildScript: authoritative.meta?.buildScript ?? null,
      status: authoritative.meta?.status ?? null,
      front: authoritative.meta?.front ?? null,
      legacyBaseline: authoritative.meta?.legacyBaseline ?? false,
    },
  };

  // —— dist：使用现有产物，绝不 build；记录前后哈希并断言未变 ——
  if (!fs.existsSync(DIST)) fail(`现有 dist/viewer.html 缺失；按交接要求使用现有 dist，不擅自 build: ${rel(DIST)}`);
  const distRawBefore = fs.readFileSync(DIST);
  const distHtmlBefore = distRawBefore.toString('utf8');
  if (!distHtmlBefore.includes('<!--MODEL-->')) fail('现有 dist/viewer.html 缺少 <!--MODEL--> 注入锚点，无法嵌入模型');
  report.dist = {
    path: rel(DIST),
    rebuilt: false,
    before: { sha256: sha256(distRawBefore), bytes: distRawBefore.length, mtime: iso(DIST) },
    note: '按交接要求使用现有 dist/viewer.html，未运行 build.mjs，未改动任何基准绑定',
  };

  // —— 步骤 1：当前 CLI validate（shell:false），保留完整 stdout/stderr 与 JSON ——
  const validateArgv = [
    'validate', rel(MODEL), '--seam-audit', '--motion-audit', '--pretty',
  ];
  const validateCmdArr = [process.execPath, rel(CLI), ...validateArgv];
  const validateCmdStr = `node ${rel(CLI)} ${validateArgv.join(' ')}`;
  report.commands.push(validateCmdStr);

  const vr = spawnSync(process.execPath, [rel(CLI), ...validateArgv], {
    cwd: ROOT, encoding: 'utf8', shell: false, maxBuffer: 64 * 1024 * 1024,
  });
  const vStdout = vr.stdout ?? '';
  const vStderr = vr.stderr ?? '';
  fs.writeFileSync(path.join(OUT, 'validate.stdout.txt'), vStdout);
  fs.writeFileSync(path.join(OUT, 'validate.stderr.txt'), vStderr);

  let vJson = null, vParseErr = null;
  try { vJson = JSON.parse(vStdout); }
  catch (e) { vParseErr = e.message; }

  const validation = {
    command: validateCmdStr,
    argv: validateCmdArr,
    shell: false,
    exitCode: vr.status,
    signal: vr.signal ?? null,
    spawnError: vr.error ? String(vr.error.message || vr.error) : null,
    logs: {
      stdout: rel(path.join(OUT, 'validate.stdout.txt')),
      stderr: rel(path.join(OUT, 'validate.stderr.txt')),
      json: null,
    },
    stdoutBytes: Buffer.byteLength(vStdout, 'utf8'),
    stderrBytes: Buffer.byteLength(vStderr, 'utf8'),
    parseError: vParseErr,
    ok: null, errorCount: null, warningCount: null, infoCount: null,
    sixAuditCodes: null,
    otherWarnings: null,
    infos: null,
    stats: null,
    gate: null,
  };

  // 先把记录挂到 report：其后任何门禁失败都能保留完整 stdout/stderr 与 JSON 路径
  report.validation = validation;

  if (vr.error) fail(`validate 无法启动: ${vr.error.message}`);
  if (vr.status !== 0) fail(`validate 退出码 ${vr.status}（非 0）；stdout/stderr 已存档`);
  if (vParseErr) fail(`validate stdout 不是合法 JSON: ${vParseErr}`);
  // 完整 JSON 单独存档（美化）
  fs.writeFileSync(path.join(OUT, 'validate.json'), JSON.stringify(vJson, null, 2) + '\n');
  validation.logs.json = rel(path.join(OUT, 'validate.json'));

  const errors = Array.isArray(vJson.errors) ? vJson.errors : null;
  const warnings = Array.isArray(vJson.warnings) ? vJson.warnings : null;
  const infos = Array.isArray(vJson.info) ? vJson.info : null;
  if (!errors || !warnings || !infos) fail('validate JSON 缺少 errors/warnings/info 数组');

  // 六个结构审计 code：跨 errors + warnings + info 全量计数，要求全为 0
  const allFindings = [...errors, ...warnings, ...infos];
  const sixCounts = {};
  for (const code of SIX_AUDIT_CODES) {
    sixCounts[code] = allFindings.filter((f) => f && f.code === code).length;
  }
  const sixTotal = Object.values(sixCounts).reduce((a, b) => a + b, 0);

  // 其余 warning（非六门禁）与 info 全量如实记录，不作为门禁
  const otherWarnings = warnings
    .filter((w) => !SIX_AUDIT_CODES.includes(w?.code))
    .map((w) => ({ code: w?.code, msg: w?.msg, parts: w?.parts }));
  const infosOut = infos.map((i) => ({ code: i?.code, msg: i?.msg, parts: i?.parts }));

  Object.assign(validation, {
    ok: vJson.ok === true,
    errorCount: errors.length,
    warningCount: warnings.length,
    infoCount: infos.length,
    sixAuditCodes: { counts: sixCounts, total: sixTotal },
    otherWarnings: { count: otherWarnings.length, items: otherWarnings },
    infos: { count: infosOut.length, codes: infosOut.map((i) => i.code), items: infosOut },
    stats: vJson.stats ?? null,
    gate: {
      required: 'ok===true 且 errors=0 且 六结构审计code=0',
      okTrue: vJson.ok === true,
      errorsZero: errors.length === 0,
      sixZero: sixTotal === 0,
    },
  });
  report.validation = validation;

  // —— validate 门禁 ——
  if (vJson.ok !== true) fail(`validate ok 不是 true（=${vJson.ok}）`);
  if (errors.length !== 0) fail(`validate errors=${errors.length}，要求 0`);
  if (sixTotal !== 0) {
    fail(`六个结构审计 code 非全零: ${JSON.stringify(sixCounts)}`);
  }
  // info（如 gravity-overhang-uncertain）已如实记录，不据此判失败

  // —— 步骤 2：当前 CLI viewer 导出到独立目录（shell:false，使用现有 dist）——
  const viewerArgv = [
    'viewer', rel(MODEL), '-o', rel(WEBPAGE),
  ];
  const viewerCmdArr = [process.execPath, rel(CLI), ...viewerArgv];
  const viewerCmdStr = `node ${rel(CLI)} ${viewerArgv.join(' ')}`;
  report.commands.push(viewerCmdStr);

  const er = spawnSync(process.execPath, [rel(CLI), ...viewerArgv], {
    cwd: ROOT, encoding: 'utf8', shell: false, maxBuffer: 64 * 1024 * 1024,
  });
  const eStdout = er.stdout ?? '';
  const eStderr = er.stderr ?? '';
  fs.writeFileSync(path.join(OUT, 'viewer.stdout.txt'), eStdout);
  fs.writeFileSync(path.join(OUT, 'viewer.stderr.txt'), eStderr);

  report.export = {
    command: viewerCmdStr,
    argv: viewerCmdArr,
    shell: false,
    exitCode: er.status,
    signal: er.signal ?? null,
    spawnError: er.error ? String(er.error.message || er.error) : null,
    stdout: eStdout.trim(),
    stderr: eStderr.trim(),
    logs: {
      stdout: rel(path.join(OUT, 'viewer.stdout.txt')),
      stderr: rel(path.join(OUT, 'viewer.stderr.txt')),
    },
  };
  if (er.error) fail(`viewer 无法启动: ${er.error.message}`);
  if (er.status !== 0) fail(`viewer 退出码 ${er.status}（非 0）；stdout/stderr 已存档`);
  if (!fs.existsSync(WEBPAGE)) fail(`viewer 未产出目标网页: ${rel(WEBPAGE)}`);

  // dist 前后哈希断言：证明未 build / 未改动基准
  const distRawAfter = fs.readFileSync(DIST);
  report.dist.after = { sha256: sha256(distRawAfter), bytes: distRawAfter.length, mtime: iso(DIST) };
  report.dist.unchanged = report.dist.before.sha256 === report.dist.after.sha256;
  if (!report.dist.unchanged) fail('dist/viewer.html 在导出过程中被改动（与「使用现有 dist」不符）');

  // —— 步骤 3：网页 SHA + 内嵌模型数据解析 + 语义一致性复核 ——
  const webRaw = fs.readFileSync(WEBPAGE);
  const webHtml = webRaw.toString('utf8');
  report.webpage = {
    path: rel(WEBPAGE),
    sha256: sha256(webRaw),
    bytes: webRaw.length,
    mtime: iso(WEBPAGE),
  };

  // CLI embed(): html.replace('<!--MODEL-->',
  //   `<script>window.__BRICK_MODEL__=${JSON.stringify(model).replace(/</g,'\\u003c')}</script>...`)
  // 只按「数据」解析内嵌模型文本，绝不执行页面内任何脚本。
  const mm = webHtml.match(/window\.__BRICK_MODEL__=([\s\S]*?)<\/script>/);
  if (!mm) fail('产物 HTML 未找到 window.__BRICK_MODEL__ 内嵌模型（不执行页面脚本，仅数据解析）');
  let embedded;
  try { embedded = JSON.parse(mm[1]); }
  catch (e) { fail(`内嵌模型文本不是合法 JSON（含 \\u003c 转义应可解析）: ${e.message}`); }
  if (!Array.isArray(embedded.parts)) fail('内嵌模型缺少 parts 数组');

  const embeddedCanonicalSha = canonicalSha(embedded);
  const embeddedPartCount = embedded.parts.length;

  let deepEqual = false, deepEqualErr = null;
  try {
    assert.deepStrictEqual(embedded, authoritative);
    deepEqual = true;
  } catch (e) { deepEqualErr = e.message; }

  const hashEqual = embeddedCanonicalSha === report.model.canonicalSha256;
  const partsEqual = embeddedPartCount === modelPartCount;
  const consistent = deepEqual && hashEqual && partsEqual;

  report.webpage.embeddedModel = {
    extraction: 'regex on window.__BRICK_MODEL__=…</script> then JSON.parse（纯数据解析，未执行页面脚本）',
    canonicalSha256: embeddedCanonicalSha,
    parts: embeddedPartCount,
  };
  report.consistency = {
    method: 'canonical JSON SHA-256 + assert.deepStrictEqual + 件数',
    modelCanonicalSha256: report.model.canonicalSha256,
    embeddedCanonicalSha256: embeddedCanonicalSha,
    hashEqual,
    deepEqual,
    deepEqualError: deepEqualErr,
    partsEqual,
    modelParts: modelPartCount,
    embeddedParts: embeddedPartCount,
    passed: consistent,
  };
  if (!consistent) {
    fail(`源/网页模型语义不一致: hashEqual=${hashEqual} deepEqual=${deepEqual} partsEqual=${partsEqual}` +
      (deepEqualErr ? ` | deepEqual: ${deepEqualErr}` : ''));
  }

  report.ok = true;
}

try {
  main();
} catch (e) {
  report.ok = false;
  report.error = e && e.message ? e.message : String(e);
  report.failedAt = nowISO();
  writeReport();
  process.stderr.write(`[export-60239-latest] 失败：${report.error}\n`);
  process.stderr.write(`[export-60239-latest] 报告（含已存档日志）：${rel(REPORT)}\n`);
  process.exit(1);
}

writeReport();
process.stdout.write(`[export-60239-latest] 成功：${rel(WEBPAGE)}\n`);
process.stdout.write(`[export-60239-latest] 模型 ${report.model.parts} 件 | 网页 SHA ${report.webpage.sha256.slice(0, 12)}… | 一致性 ${report.consistency.passed}\n`);
process.stdout.write(`[export-60239-latest] 报告：${rel(REPORT)}\n`);
process.exit(0);
