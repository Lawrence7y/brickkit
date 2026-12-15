#!/usr/bin/env node
/**
 * 四翼机甲 · Astra —— **离线结构复现入口**（原稿 A → C / C2 / C2 split / C3）
 * =============================================================================
 * 解决什么：`out/` 被 `.gitignore` 忽略，干净检出里既没有 `out/astra-ab/raw/model.brick.json`，
 * 也没有 C2 split 这类中间稿；而 v1/v2/v3 三个修复脚本默认都读写 `out/astra-ab/**`。
 * 于是「C 到 C3 的结构修复」在没有本机 `out/` 的机器上无法复现，也无法回归。
 *
 * 本入口是**薄封装**：不改三个修复脚本的生成算法，只做四件事——
 *   ① 把唯一原稿指向夹具 `test/fixtures/astra-mecha/raw/model.brick.json`（= 本地
 *      `out/astra-ab/raw/model.brick.json` 的逐字节副本，96 件 A 组独立裸还原稿）；
 *   ② 按 v1 → v2(plain) → v2(split) → v3 的顺序用环境变量（`ASTRA_RAW` / `ASTRA_OUT` /
 *      `ASTRA_OUT2` / `ASTRA_BASE` / `ASTRA_OUT3`）把中间产物与最终产物导向**临时目录**，
 *      默认不写 `out/`，因此永远不会覆盖本机原始证据；
 *   ③ 用与 CLI `--seam-audit --motion-audit` 同源的 `validate()` 复核每一件产物，
 *      并与夹具元数据 `test/fixtures/astra-mecha/expected.json` 的件数 / 校验口径 /
 *      结构指纹逐项对账；
 *   ④ 输出一份可直接断言的 JSON 摘要（`--json`）。
 *
 * 用法：
 *   node scripts/replay-astra-mecha.mjs                       # 复现到系统临时目录 + 对账
 *   node scripts/replay-astra-mecha.mjs --out-dir .tmp/astra  # 指定输出目录（该目录不会被删除）
 *   node scripts/replay-astra-mecha.mjs --json                # 机器可读摘要
 *   node scripts/replay-astra-mecha.mjs --keep                # 保留默认临时目录便于排查
 *   node scripts/replay-astra-mecha.mjs --print-expected      # 打印夹具元数据（算法变更后手工更新）
 *
 * 注意：本入口证明的是**结构可复现**（件数 / 零穿模 / 零悬空 / 连通块 / 机关审计 / 结构指纹），
 * 不是视觉复现——`diff` 需要原始实拍照片，照片不在仓库里，口径与边界见 `docs/astra-replay.md`。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mergeCatalogParts, validate } from '../src/core/core.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, '..');
export const FIXTURE_RAW = path.join(ROOT, 'test/fixtures/astra-mecha/raw/model.brick.json');
export const FIXTURE_EXPECTED = path.join(ROOT, 'test/fixtures/astra-mecha/expected.json');

const readJSON = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const posix = (p) => p.split(path.sep).join('/');

/**
 * 结构指纹的规范化口径：只保留会改变几何 / 连接 / 机关的字段，忽略 `note` 这类散文。
 * 排序按文件内既有顺序（脚本产出顺序本身是确定性的），不额外排序。
 */
export function structuralCanon(model) {
  return {
    meta: { name: model.meta?.name ?? null, front: model.meta?.front ?? null },
    parts: (model.parts ?? []).map((p) => [
      p.id, p.part, p.color, p.at, p.rot, p.up ?? null, p.step ?? null, p.allowFloat === true,
    ]),
    mechanisms: (model.mechanisms ?? []).map((m) => [
      m.id, m.type, m.parts, m.pivot, m.axis, m.range ?? null, m.restAngle ?? null, m.default ?? null, m.evidence ?? null,
    ]),
    subassemblies: (model.subassemblies ?? []).map((s) => [
      s.id, s.parts, s.axis ?? null, s.pivot ?? null, s.restAngle ?? null,
    ]),
  };
}

export function structuralDigest(model) {
  return sha256(JSON.stringify(structuralCanon(model)));
}

/** 逐字段对比两个模型，返回差异路径清单（空数组 = 完全一致）。 */
export function diffModelFields(a, b, at = '') {
  if (a === b) return [];
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return [{ path: at || '(root)', a, b }];
    const out = [];
    if (a.length !== b.length) out.push({ path: `${at}.length`, a: a.length, b: b.length });
    for (let i = 0; i < Math.min(a.length, b.length); i += 1) out.push(...diffModelFields(a[i], b[i], `${at}[${i}]`));
    return out;
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const out = [];
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      out.push(...diffModelFields(a[key], b[key], at ? `${at}.${key}` : key));
    }
    return out;
  }
  return [{ path: at || '(root)', a, b }];
}

export const ARTIFACTS = [
  {
    key: 'c',
    label: 'C（30383 → 4081b 灯环板，通用 T2 后为负样本）',
    file: 'c/model.brick.json',
    script: 'repair-astra-mecha.mjs',
    args: ['--write'],
    env: ({ raw, outDir }) => ({ ASTRA_RAW: raw, ASTRA_OUT: path.join(outDir, 'c/model.brick.json') }),
    // 通用 T2 把「clip/bar 抽象同轴」降级为未证实：4081b（灯环板）+ 44302（双铰指）不再算真实铰接，
    // 四翼因此 8 件悬空、5 个连通块。C 从「历史 0 error」变成**预期失败**的负样本。
    expectation: 'failure',
    why: '4081b（灯环板）与 44302（双铰指）在通用 T2 的保守连接器家族口径下不再是真实铰接（bar↔clip 抽象同轴不算已证实配对），四翼 r89–r96 因此悬空、机构轴无真实铰接支撑',
  },
  {
    key: 'c2',
    label: 'C2 基准（44301 + 44302 真合页族，96 件）',
    file: 'c2/model.brick.json',
    script: 'repair-astra-mecha-v2.mjs',
    args: ['--plain', '--write'],
    env: ({ raw, outDir }) => ({ ASTRA_RAW: raw, ASTRA_OUT2: path.join(outDir, 'c2/model.brick.json') }),
    expectation: 'success',
  },
  {
    key: 'c2Split',
    label: 'C2 split（真合页 + 拆隐藏芯架，113 件）',
    file: 'c2/model.split.brick.json',
    script: 'repair-astra-mecha-v2.mjs',
    args: ['--write'],
    env: ({ raw, outDir }) => ({ ASTRA_RAW: raw, ASTRA_OUT2: path.join(outDir, 'c2/model.split.brick.json') }),
    expectation: 'success',
  },
  {
    key: 'c3',
    label: 'C3（外缝逐段消除，98 件）',
    file: 'c3/model.brick.json',
    script: 'repair-astra-mecha-v3.mjs',
    args: ['--write'],
    env: ({ outDir }) => ({
      ASTRA_BASE: path.join(outDir, 'c2/model.split.brick.json'),
      ASTRA_OUT3: path.join(outDir, 'c3/model.brick.json'),
    }),
    expectation: 'success',
  },
];

/**
 * 历史留档（**冻结，不参与断言**）：通用 T2 收紧连接器家族口径**之前**的记录。
 * 当时 clip/bar 抽象同轴即算连接，4081b↔44302 被当作配对，所以 C 是 0 error / 8 warning / 1 连通块。
 * 这些数字不再可复现，但属于历史结论，不因口径变更而作废；只与实际行为区分呈现。
 * 原稿指纹（rawSha256）与各稿结构指纹（digest）不在此块内，一个字节都没有改。
 */
export const HISTORICAL_RECORD = {
  connectorSemantics: 'pre-T2：clip/bar 抽象同轴即计为连接（4081b ↔ 44302 被当作同点同轴的配对）',
  c: { errors: 0, warnings: 8, warningCodes: ['vertical-through-seam'], connectedComponents: 1, ok: true },
  note: '通用 T2（2026-12-14）把该配对降级为「未证实」后，C 变成预期失败的负样本；历史数字仅留档，不参与断言。',
};

function loadCatalog() {
  return {
    parts: mergeCatalogParts(
      readJSON(path.join(ROOT, 'catalog/parts-ldraw.json')).parts,
      readJSON(path.join(ROOT, 'catalog/parts.json')).parts,
    ),
    colors: readJSON(path.join(ROOT, 'catalog/colors.json')).colors,
  };
}

/** 子进程环境：清掉继承来的 ASTRA_*，只留本步显式指定的，避免外部环境串味。 */
function childEnv(extra) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) if (!key.startsWith('ASTRA_')) env[key] = value;
  return Object.assign(env, extra);
}

function runStep(artifact, ctx) {
  const scriptPath = path.join(ROOT, 'scripts', artifact.script);
  const result = spawnSync(process.execPath, [scriptPath, ...artifact.args], {
    cwd: ROOT,
    env: childEnv(artifact.env(ctx)),
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw new Error(`${artifact.script} 启动失败：${result.error.message}`);
  if (result.status !== 0) {
    const detail = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim().split('\n').slice(-12).join('\n');
    throw new Error(`${artifact.script} ${artifact.args.join(' ')} 退出码 ${result.status}\n${detail}`);
  }
}

const round = (n, digits = 6) => (typeof n === 'number' && Number.isFinite(n) ? Number(n.toFixed(digits)) : n);

/** 结构化的错误签名（code + 零件集合，已排序）：负样本必须按这套具体原因失败，不能「任意失败即通过」。 */
export function errorSignature(verdict) {
  return (verdict.errors ?? [])
    .map((e) => ({ code: e.code, parts: [...(e.parts ?? [])].sort() }))
    .sort((a, b) => (a.code + '|' + a.parts.join(',')).localeCompare(b.code + '|' + b.parts.join(',')));
}

export function compareArtifactToExpected(entry, exp) {
  const problems = [];
  if (!exp) return [`期望元数据缺少 ${entry.key} 一项`];
  const same = (field) => {
    const a = JSON.stringify(entry[field]);
    const b = JSON.stringify(exp[field]);
    if (a !== b) problems.push(`${entry.key}.${field}：实际 ${a} ≠ 期望 ${b}`);
  };
  same('expectation');
  for (const field of ['parts', 'steps', 'mechanisms', 'connectedComponents', 'largestComponentRatio', 'errors', 'errorCodes', 'errorSignature', 'warnings', 'warningCodes']) same(field);
  if (entry.digest !== exp.digest) problems.push(`${entry.key}.digest：结构指纹与期望不符（几何/连接/机关字段被改动）`);

  // 负样本不是「失败就行」，也不是「改成正样本」：两个方向都要卡住。
  if (entry.expectation === 'failure' && entry.ok !== false) {
    problems.push(`${entry.key}.ok：负样本已不再失败（当前 ok=${entry.ok}）——连接口径或模型被改动，需重新评估`);
  }
  if (entry.expectation === 'failure' && entry.errors === 0) {
    problems.push(`${entry.key}.errors：负样本必须仍有 error（0 error 说明它已不是失败的负样本）`);
  }
  if (entry.expectation === 'success' && entry.ok !== true) {
    problems.push(`${entry.key}.ok：正样本校验未通过（当前 ok=${entry.ok}）`);
  }
  if (entry.expectation === 'success' && entry.errors !== 0) {
    problems.push(`${entry.key}.errors：正样本必须 0 error`);
  }
  return problems;
}

function verifyArtifact(artifact, ctx, expected, catalog) {
  const file = path.join(ctx.outDir, artifact.file);
  if (!fs.existsSync(file)) {
    const entry = { key: artifact.key, label: artifact.label, file: posix(artifact.file), expectation: artifact.expectation, missing: true, matchesExpected: false };
    return { entry, problems: [`${artifact.key} 未产出：${file}`] };
  }
  const model = readJSON(file);
  const verdict = validate(model, catalog, { seamAudit: true, motionAudit: true, photos: null });
  const errors = verdict.errors ?? [];
  const warnings = verdict.warnings ?? [];
  const entry = {
    key: artifact.key,
    label: artifact.label,
    file: posix(artifact.file),
    expectation: artifact.expectation,
    parts: model.parts?.length ?? 0,
    steps: verdict.stats?.steps ?? null,
    mechanisms: verdict.stats?.mechanisms ?? model.mechanisms?.length ?? 0,
    connectedComponents: verdict.stats?.connectedComponents ?? null,
    largestComponentRatio: round(verdict.stats?.largestComponentRatio ?? null),
    errors: errors.length,
    errorCodes: [...new Set(errors.map((e) => e.code))].sort(),
    errorSignature: errorSignature(verdict),
    warnings: warnings.length,
    warningCodes: [...new Set(warnings.map((w) => w.code))].sort(),
    digest: structuralDigest(model),
    ok: verdict.ok === true,
    ...(artifact.expectation === 'failure' ? { why: artifact.why } : {}),
  };
  const problems = compareArtifactToExpected(entry, expected?.models?.[artifact.key]);
  entry.matchesExpected = problems.length === 0;
  return { entry, problems };
}

export function buildExpected(rawSha, entries) {
  const models = {};
  for (const entry of entries) {
    models[entry.key] = {
      expectation: entry.expectation,
      label: entry.label,
      file: entry.file,
      parts: entry.parts,
      steps: entry.steps,
      mechanisms: entry.mechanisms,
      connectedComponents: entry.connectedComponents,
      largestComponentRatio: entry.largestComponentRatio,
      errors: entry.errors,
      errorCodes: entry.errorCodes,
      errorSignature: entry.errorSignature,
      warnings: entry.warnings,
      warningCodes: entry.warningCodes,
      digest: entry.digest,
      ...(entry.why ? { why: entry.why } : {}),
    };
  }
  return {
    schemaVersion: 2,
    generatedBy: 'scripts/replay-astra-mecha.mjs --print-expected',
    raw: 'test/fixtures/astra-mecha/raw/model.brick.json',
    rawSha256: rawSha,
    structuralDigest: 'sha256(JSON.stringify({ meta{name,front}, parts[id,part,color,at,rot,up,step,allowFloat], mechanisms[...], subassemblies[...] }))',
    validate: 'validate(model, catalog, { seamAudit: true, motionAudit: true, photos: null })',
    expectationSemantics: {
      success: 'errors 必须为 0、ok 为 true；同时件数/步数/机关/连通块/warning 分类/结构指纹逐项相等',
      failure: 'errors 必须 > 0 且失败签名（errorCodes + 每条 code 的零件集合）与登记的完全一致；失败原因不对、零件不同、连通块数不同或误变回正样本都算不符',
    },
    history: HISTORICAL_RECORD,
    provenance: {
      origin: 'out/astra-ab/raw/model.brick.json（A 组独立裸还原稿，96 件 / 19 步，本地 out/ 被 .gitignore 忽略）',
      scope: '仅原稿本体与结构指纹；不含照片、掩膜、diff 报告、viewer、booklet、个人信息与本机路径。',
      visualRecheck: '视觉复测（diff 六面 / 结构门禁）需要原始实拍，照片不入库，见 docs/astra-replay.md。',
      negativeSample: 'C 是预期失败的负样本：通用 T2 后 4081b + 44302 不再计作真实铰接；它不参与“严格成功”断言，但失败原因/零件/连通块被逐项锁定。',
      registration: '登记基准：通用 T2 收紧连接器家族口径后的正常状态（2026-12-14 15:27 的 t2-integration.log 与同刻现场复算）。若共享 src 再次回归（例如「连接器所有者信息在姿态变换时丢失」），复现入口按本文件报红，不迁就回归结果；修复后可用 --print-expected 重新登记。',
    },
    models,
  };
}

function parseArgs(argv) {
  const opts = { raw: FIXTURE_RAW, expected: FIXTURE_EXPECTED, outDir: null, json: false, keep: false, printExpected: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') opts.json = true;
    else if (arg === '--keep') opts.keep = true;
    else if (arg === '--print-expected') opts.printExpected = true;
    else if (arg === '--out-dir') { opts.outDir = path.resolve(argv[i + 1]); i += 1; }
    else if (arg === '--raw') { opts.raw = path.resolve(argv[i + 1]); i += 1; }
    else if (arg === '--expected') { opts.expected = path.resolve(argv[i + 1]); i += 1; }
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error(`未知参数：${arg}`);
  }
  return opts;
}

const HELP = `四翼机甲 · Astra 离线结构复现（原稿 A → C / C2 / C2 split / C3）

  node scripts/replay-astra-mecha.mjs [选项]

  --out-dir <dir>    输出目录（默认：系统临时目录下 mkdtemp；显式指定时不会自动删除）
  --raw <file>       原稿模型（默认 test/fixtures/astra-mecha/raw/model.brick.json）
  --expected <file>  期望元数据（默认 test/fixtures/astra-mecha/expected.json）
  --json             输出机器可读摘要
  --keep             保留默认临时目录（默认成功时删除）
  --print-expected   打印期望元数据 JSON（算法经确认变更后手工更新夹具）
  -h, --help         本帮助

默认永远不写 out/，因此不会覆盖本机原始证据。`;

function humanReport(summary) {
  const lines = [];
  lines.push('四翼机甲 · Astra 离线结构复现');
  lines.push(`  原稿夹具  ${path.relative(ROOT, summary.raw) || summary.raw}  (sha256 ${summary.rawSha256.slice(0, 12)}…)`);
  lines.push(`  输出目录  ${summary.outDir}`);
  lines.push('  产物        预期    件数  步数  机关  连通块  校验');
  for (const a of summary.artifacts) {
    const role = a.expectation === 'failure' ? '负样本' : '正样本';
    if (a.missing) {
      lines.push(`  ${a.key.padEnd(10)} ${role}  缺失`);
      continue;
    }
    const codes = [...(a.errorCodes ?? []).map((c) => `E:${c}`), ...a.warningCodes.map((c) => `W:${c}`)];
    lines.push(`  ${a.key.padEnd(10)} ${role} ${String(a.parts).padStart(6)} ${String(a.steps).padStart(5)} ${String(a.mechanisms).padStart(5)} ${String(a.connectedComponents).padStart(6)}  ${a.errors} error / ${a.warnings} warning${codes.length ? ` (${codes.join(', ')})` : ''}${a.matchesExpected === false ? '  ← 与期望不符' : ''}`);
  }
  for (const a of summary.artifacts.filter((x) => x.expectation === 'failure' && !x.missing)) {
    lines.push(`  负样本 ${a.key}：${a.why}`);
    const sig = (a.errorSignature ?? []).map((s) => `${s.code}[${s.parts.join(',')}]`);
    lines.push(`    锁定的失败签名：${sig.join('；')}`);
  }
  if (summary.problems.length) {
    lines.push(`  ✗ 对账失败（${summary.problems.length} 项）：`);
    for (const p of summary.problems.slice(0, 20)) lines.push(`    - ${p}`);
    if (summary.problems.length > 20) lines.push(`    … 其余 ${summary.problems.length - 20} 项见 --json`);
  } else {
    lines.push('  ✓ 全部产物与夹具期望一致（件数 / 校验口径 / 失败签名 / 结构指纹）');
  }
  lines.push(`  结果：${summary.ok ? '通过' : '未通过'}（C 为预期失败负样本，必须按上述签名失败；C2/split/C3 为严格成功；视觉复测需原始实拍，不在本命令范围内）`);
  return lines.join('\n');
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) { console.log(HELP); return; }
  if (!fs.existsSync(opts.raw)) throw new Error(`找不到原稿：${opts.raw}`);

  const rawBuf = fs.readFileSync(opts.raw);
  const rawSha = sha256(rawBuf);
  // --print-expected 只重算并打印，不读旧元数据（避免空白/半写文件把重登记弄死）。
  const hasExpected = !opts.printExpected && fs.existsSync(opts.expected);
  let expected = null;
  if (hasExpected) {
    try {
      expected = readJSON(opts.expected);
    } catch (error) {
      throw new Error(`期望元数据不是合法 JSON：${opts.expected}（${error.message}）`);
    }
  }
  const temp = opts.outDir ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-astra-replay-'));
  const outDir = opts.outDir ?? temp;
  fs.mkdirSync(outDir, { recursive: true });
  const ctx = { raw: opts.raw, outDir };

  const problems = [];
  let artifacts = [];
  let failed = null;
  try {
    for (const artifact of ARTIFACTS) runStep(artifact, ctx);
    const catalog = loadCatalog();
    const verified = ARTIFACTS.map((artifact) => verifyArtifact(artifact, ctx, expected, catalog));
    artifacts = verified.map((v) => v.entry);
    for (const v of verified) problems.push(...v.problems);
    if (expected && expected.rawSha256 && expected.rawSha256 !== rawSha) {
      problems.unshift(`原稿夹具 sha256 ${rawSha.slice(0, 12)}… 与期望 ${expected.rawSha256.slice(0, 12)}… 不符（夹具被换过，请用 --print-expected 重新登记）`);
    }
  } catch (error) {
    failed = error;
    problems.push(String(error.message ?? error));
  }

  const summary = {
    ok: !failed && problems.length === 0,
    raw: opts.raw,
    rawSha256: rawSha,
    expected: hasExpected ? opts.expected : null,
    outDir,
    expectedFailures: artifacts.filter((a) => a.expectation === 'failure').map((a) => a.key),
    artifacts: artifacts,
    problems,
  };

  if (opts.printExpected) {
    if (failed) throw failed;
    console.log(JSON.stringify(buildExpected(rawSha, artifacts), null, 2));
    if (temp) fs.rmSync(temp, { recursive: true, force: true });
    return;
  }

  // 默认临时目录：成功即清理；失败保留现场（路径已打印），--keep 时一律保留。
  if (temp && !opts.keep && summary.ok) fs.rmSync(temp, { recursive: true, force: true });

  if (opts.json) console.log(JSON.stringify(summary, null, 2));
  else console.log(humanReport(summary));

  if (!summary.ok) process.exitCode = 1;
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  try {
    main();
  } catch (error) {
    console.error(`[astra-replay] ${error.message ?? error}`);
    process.exitCode = 1;
  }
}
