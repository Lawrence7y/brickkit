#!/usr/bin/env node
/**
 * @fileoverview `brickkit repair-visible` —— 「可见特征保护 + 最小改动修复候选」命令行入口。
 *
 * 内核在 `src/core/repair-visible.js`（纯函数、零 I/O，判据与门禁全在那里）。本文件只做三件事：
 * **读文件 → 调内核 → 只在显式要求时写一份新模型**。默认**完全只读**：不给 `--out` 就绝不写模型。
 *
 * ── 用法 ────────────────────────────────────────────────────────────────────
 *   node tools/repair-visible.mjs examples/cottage.brick.json                    # 只读诊断 + 候选
 *   node tools/repair-visible.mjs m.brick.json --lock p12,p31 --pretty           # 锁定证据件
 *   node tools/repair-visible.mjs m.brick.json --lock-file locks.json --pretty   # 从 JSON 读锁定件
 *   node tools/repair-visible.mjs m.brick.json --out out/m.repaired.brick.json   # 写新模型
 *   node tools/repair-visible.mjs m.brick.json --no-remove --pretty              # 只许移动，不许删件
 *   node tools/repair-visible.mjs m.brick.json --report out/repair.json          # 报告落盘
 *
 * 输出（stdout）：一份 JSON 报告，字段见 docs/repair-visible.md 第 4 节。
 * 退出码：`0` = 找到至少一个通过全部门禁的候选（给了 `--out` 时表示已写盘）；
 *         `1` = 无解（`noSolution` 给出逐故障原因；**不写盘**）；
 *         `2` = 参数/输入/写盘路径被拒（用法错误、模型读不出、拒绝覆盖源文件等）。
 *
 * ── 写盘的三条硬保证（本文件负责，内核不碰文件）──────────────────────────────
 *   1. **拒绝覆盖源文件**：`--out` 与输入模型同路径（含 realpath/同 inode）一律拒绝，
 *      `--report` 同样不得指向输入模型；`--out` 指向一个已存在的**别的**文件时也必须 `--force`。
 *   2. **保留原件身份**：产物只做「移动/删除」，零件 id、件号、颜色、步序一律原样；
 *      写盘前用写出的**文本重新解析**再跑一次 `validate`，错误数与候选报告不符就拒写
 *      （防止 JSON 往返把 `undefined` 字段丢掉后含义漂移）。
 *   3. **无解不写**：没有候选时 `--out` 不会创建任何文件。
 *
 * 本文件不新增任何判据、不绕过任何门禁：候选是否成立、是否新增错误/警告、锁定件有没有被碰，
 * 全部由内核判定并原样写进报告；这里只负责「别写坏文件」。
 *
 * ── 目录选择（基线不漂移）─────────────────────────────────────────────────
 * 同一个模型在 `brickkit validate` 与本工具里必须得到同一套 errors/warnings，否则「修」就成了
 * 在另一套标准下打折。所以目录按 CLI 的 `cat` 同源合并，并且 `meta.minifigCavityCalibration: true`
 * 的模型会先跑 `applyMinifigCavityCalibration`（判据在 `catalogForModel`，单独可测）。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { mergeCatalogParts, validate } from '../src/core/core.js';
import { applyMinifigCavityCalibration } from '../src/core/minifig-native-interfaces.js';
import { repairVisible, VALIDATE_OPTS } from '../src/core/repair-visible.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 用法说明（`--help` 与参数错误共用一份，避免文档漂移）。 */
export const USAGE = `用法: node tools/repair-visible.mjs <model.brick.json> [选项]

选项:
  --lock <id,id,...>      锁定证据零件 ID（逗号分隔；可重复给多次）
  --lock-file <path>      JSON 文件提供锁定件：["p1"] 或 { "locked": ["p1"] }
  --out <path>            把排序第一的候选写成**新模型**（默认不写任何文件）
  --force                 允许 --out / --report 覆盖一个已存在的、且不是输入模型的文件
  --report <path>         把报告 JSON 写到该路径（不得指向输入模型或 --out）
  --no-remove             只允许「吸附到合法凸点」，禁止删除件（含整簇删除）
  --max-candidates <n>    最多保留几个候选（默认 8）
  --per-fault <n>         单处故障最多接收几个候选（默认 6）
  --max-evaluations <n>   全流程最多真跑几次 validate（默认 64）
  --reach <n>             父件预筛半径（格；默认 4 ≈ 1.6 砖高）
  --include-models        报告里带上每个候选的完整模型（体积大，默认不带）
  --pretty                美化输出 JSON
  --help                  打印本说明
`;

/* ─────────────────────────── 参数 ─────────────────────────── */

const BOOL_FLAGS = new Set(['force', 'no-remove', 'include-models', 'pretty', 'help']);
const VALUE_FLAGS = new Set(['lock', 'lock-file', 'out', 'report', 'max-candidates', 'per-fault', 'max-evaluations', 'reach']);

/** 参数解析：只认本工具声明的旗标；未知旗标直接报错（不静默吞掉用户的意图）。 */
export function parseArgs(argv = []) {
  const out = { positionals: [], locks: [], errors: [] };
  for (let i = 0; i < argv.length; i++) {
    const token = String(argv[i]);
    if (!token.startsWith('--')) { out.positionals.push(token); continue; }
    const name = token.slice(2);
    if (BOOL_FLAGS.has(name)) { out[name] = true; continue; }
    if (!VALUE_FLAGS.has(name)) { out.errors.push(`未知选项 --${name}`); continue; }
    const value = argv[i + 1];
    if (value === undefined || String(value).startsWith('--')) { out.errors.push(`选项 --${name} 缺少取值`); continue; }
    i++;
    if (name === 'lock') out.locks.push(...String(value).split(',').map((s) => s.trim()).filter(Boolean));
    else out[name] = String(value);
  }
  return out;
}

function numeric(value, fallback, name, errors, min = 0) {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min) { errors.push(`--${name} 必须是 ≥${min} 的整数，收到 ${value}`); return fallback; }
  return n;
}

/* ─────────────────────────── 目录 / 文件 ─────────────────────────── */

/** 与 `cli/brickkit.mjs` 同源的合并目录（精选目录 + LDraw 实测接口 + 颜色表）。 */
export function loadRepoCatalog(rootDir = ROOT) {
  const readJSON = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
  const curated = readJSON(path.join(rootDir, 'catalog/parts.json')).parts;
  const extFile = path.join(rootDir, 'catalog/parts-ldraw.json');
  const ext = fs.existsSync(extFile) ? readJSON(extFile).parts : {};
  const colors = readJSON(path.join(rootDir, 'catalog/colors.json')).colors;
  return { parts: mergeCatalogParts(ext, curated), colors, curated, ext };
}

function readModel(file) {
  const text = fs.readFileSync(file, 'utf8');
  return { model: JSON.parse(text), bytes: Buffer.byteLength(text), sha256: crypto.createHash('sha256').update(text).digest('hex') };
}

/**
 * 目录选择：与 `brickkit validate` 同口径（`cli/brickkit.mjs` 的 `catForModel`）。
 *
 * `meta.minifigCavityCalibration: true` 的模型要用**人仔空腔标定后**的目录，否则同一个模型在
 * `brickkit validate` 与本工具里会得到两套基线——那比没有工具更糟。标定是**数据开关**
 * （不是按套装名猜），因此这里只认这个字段；显式传入的 `catalog` 永远优先（测试用）。
 */
export function catalogForModel(model, catalog) {
  if (!model?.meta?.minifigCavityCalibration) return catalog;
  const calibrated = applyMinifigCavityCalibration(catalog);
  return calibrated?.catalog ?? catalog;
}

function readLocks(file) {
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (Array.isArray(data)) return data.map(String);
  for (const key of ['locked', 'ids', 'parts', 'evidence']) {
    if (Array.isArray(data?.[key])) return data[key].map(String);
  }
  throw new Error(`锁定文件 ${file} 需要是数组，或含 locked / ids / parts / evidence 数组的对象`);
}

/* ─────────────────────────── 写盘护栏 ─────────────────────────── */

function realOrNull(file) {
  try {
    return fs.realpathSync(file);
  } catch {
    return null;   // 不存在就是 null：存在性由调用方分别处理
  }
}

function sameFile(a, b) {
  const ra = realOrNull(a), rb = realOrNull(b);
  if (ra && rb) return ra === rb;
  return path.resolve(a) === path.resolve(b);
}

/**
 * 校验输出路径是否安全。返回 `{ ok, error }`；`ok:false` 时调用方必须放弃写盘（退出码 2）。
 *
 * 判据（缺一不可）：
 *   · 不得与输入模型同路径（`--out` / `--report` 都算）——这是「拒绝覆盖源文件」那条铁律；
 *   · `--report` 不得与 `--out` 同路径（否则两份产物互相覆盖）；
 *   · 目标已存在且不是输入模型时，必须显式 `--force`（默认不覆盖任何既有文件）；
 *   · 目标父目录必须已存在（不偷偷 mkdir，路径打错要当场暴露）。
 */
export function checkOutputPath({ kind, target, input, other, force = false }) {
  if (!target) return { ok: false, error: `${kind} 路径为空` };
  const abs = path.resolve(target);
  if (sameFile(abs, input)) return { ok: false, error: `拒绝覆盖输入模型：${kind} 指向 ${abs}` };
  if (other && sameFile(abs, other)) return { ok: false, error: `拒绝写盘：${kind} 与另一份产物指向同一路径 ${abs}` };
  const dir = path.dirname(abs);
  if (!fs.existsSync(dir)) return { ok: false, error: `${kind} 的父目录不存在：${dir}` };
  if (fs.existsSync(abs) && !force) {
    return { ok: false, error: `${kind} 目标已存在：${abs}（确认要覆盖非输入文件请加 --force）` };
  }
  return { ok: true, path: abs };
}

/**
 * 候选模型落盘前的自检：把**要写出的文本**重新解析，再跑一次与内核同一个 `validate`。
 * 任何错误数不一致都拒写——JSON 往返不能悄悄改变模型含义。
 */
function verifySerialized(text, expected) {
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return { ok: false, error: `序列化结果无法解析：${err?.message ?? err}` };
  }
  const report = validate(parsed, expected.catalog, VALIDATE_OPTS);
  if (report.errors.length !== expected.errors) {
    return { ok: false, error: `写盘自检失败：重新解析后 errors=${report.errors.length}，候选报告是 ${expected.errors}` };
  }
  if (report.warnings.length !== expected.warnings) {
    return { ok: false, error: `写盘自检失败：重新解析后 warnings=${report.warnings.length}，候选报告是 ${expected.warnings}` };
  }
  if (!Array.isArray(parsed.parts) || parsed.parts.length !== expected.parts) {
    return { ok: false, error: `写盘自检失败：零件数 ${parsed.parts?.length ?? '(缺失)'} ≠ ${expected.parts}` };
  }
  return { ok: true, report };
}

/* ─────────────────────────── 主流程 ─────────────────────────── */

/**
 * 跑一次完整流程（可被测试直接调用，不经过子进程）。
 * @param {object} options `{ argv, cwd, root, catalog }`
 * @returns {{exitCode:number, report:object|null, written:object|null, message:string|null}}
 */
export function runRepair({ argv = [], cwd = process.cwd(), root = ROOT, catalog = null } = {}) {
  const args = parseArgs(argv);
  const errors = [...args.errors];
  if (args.help) return { exitCode: 0, report: null, written: null, message: USAGE };
  if (args.positionals.length !== 1) errors.push(`需要且只需要一个模型路径（收到 ${args.positionals.length} 个）`);
  if (errors.length) return { exitCode: 2, report: null, written: null, message: `${errors.join('；')}\n\n${USAGE}` };

  const inputPath = path.resolve(cwd, args.positionals[0]);
  if (!fs.existsSync(inputPath)) return { exitCode: 2, report: null, written: null, message: `模型文件不存在：${inputPath}` };

  let loaded = null;
  try {
    loaded = readModel(inputPath);
  } catch (err) {
    return { exitCode: 2, report: null, written: null, message: `模型读取/解析失败：${err?.message ?? err}` };
  }

  const locked = [...args.locks];
  if (args['lock-file']) {
    try {
      locked.push(...readLocks(path.resolve(cwd, args['lock-file'])));
    } catch (err) {
      return { exitCode: 2, report: null, written: null, message: `锁定文件读取失败：${err?.message ?? err}` };
    }
  }

  const limits = {};
  // `max-evaluations 0` 是合法的（= 只诊断、不评估任何候选），其余必须是 ≥1；
  // `reach 0` 也合法（= 只允许包围盒贴住的父件），语义明确，不拦。
  const maxCandidates = numeric(args['max-candidates'], undefined, 'max-candidates', errors, 1);
  if (maxCandidates !== undefined) limits.maxCandidates = maxCandidates;
  const perFault = numeric(args['per-fault'], undefined, 'per-fault', errors, 1);
  if (perFault !== undefined) limits.perFault = perFault;
  const maxEvaluations = numeric(args['max-evaluations'], undefined, 'max-evaluations', errors, 0);
  if (maxEvaluations !== undefined) limits.maxEvaluations = maxEvaluations;
  const reach = numeric(args.reach, undefined, 'reach', errors, 0);
  if (reach !== undefined) limits.reach = reach;
  if (errors.length) return { exitCode: 2, report: null, written: null, message: `${errors.join('；')}\n\n${USAGE}` };

  const cat = catalog ?? catalogForModel(loaded.model, loadRepoCatalog(root));
  const result = repairVisible(loaded.model, cat, {
    locked,
    limits,
    allowRemove: !args['no-remove'],
    includeModel: true,          // 内部必须留一份完整模型：写盘要用它（报告默认剥掉，见下方 report）
  });

  // 报告：给 stdout / --report 的版本（默认剥掉整模型，只留指纹与改动清单）
  const keepModels = Boolean(args['include-models']);
  const stripModel = (c) => {
    const { model, ...rest } = c;   // 解构剥离（不是置 undefined）：JSON 里不留一个值 undefined 的键
    return rest;
  };
  const report = {
    tool: 'brickkit repair-visible',
    ...result,
    candidates: keepModels ? result.candidates : result.candidates.map(stripModel),
    input: { ...result.input, path: inputPath, bytes: loaded.bytes, sha256: loaded.sha256 },
  };

  // ── 写盘护栏 ──
  // 校验顺序刻意是「报告路径 → 产物路径 → 写产物 → 写报告」：
  //   · 报告路径先定，产物路径才能拿它查「两份产物撞同一个文件」；
  //   · 任一步失败时，只要报告路径本身合法，**报告照写**——拒绝原因必须留得下来，
  //     否则用户只看到一个退出码，不知道是哪条护栏拦的。
  const writeState = { requested: Boolean(args.out), written: false };
  const finalize = ({ reportPath = null } = {}) => {
    const final = finish(report, writeState);
    if (reportPath) {
      // 先把「报告自己写在哪」记进去再落盘：报告文件里也带上这条，才能自证来历。
      const before = final.write;
      final.write = { ...before, reportPath: { written: true, path: reportPath } };
      try {
        fs.writeFileSync(reportPath, `${JSON.stringify(final, null, 2)}\n`);
      } catch (err) {
        // 报告写不进去不该让整次运行崩掉：结果仍在 stdout，拒绝原因也留在 write 里。
        final.write = { ...before, reportPath: { written: false, refused: `报告写盘失败：${err?.message ?? err}` } };
      }
    }
    return final;
  };
  const refuse = (message, exitCode = 2, reportPath = null) => {
    writeState.refused = writeState.refused ?? message;
    return { exitCode, report: finalize({ reportPath }), written: null, message };
  };

  let reportPath = null;
  if (args.report) {
    const checked = checkOutputPath({ kind: '--report', target: path.resolve(cwd, args.report), input: inputPath, force: Boolean(args.force) });
    if (!checked.ok) {
      writeState.reportPath = { written: false, refused: checked.error };
      return { exitCode: 2, report: finish(report, writeState), written: null, message: checked.error };
    }
    reportPath = checked.path;
  }
  let outPath = null;
  if (args.out) {
    const checked = checkOutputPath({
      kind: '--out', target: path.resolve(cwd, args.out), input: inputPath, other: reportPath, force: Boolean(args.force),
    });
    if (!checked.ok) return refuse(checked.error, 2, reportPath);
    outPath = checked.path;
  }

  let written = null;
  if (args.out) {
    const chosen = result.candidates.find((c) => c.id === result.chosen) ?? null;
    const chosenModel = chosen?.model ?? null;
    if (!chosenModel) {
      return refuse('无解：没有任何通过门禁的候选，未写盘', 1, reportPath);
    }
    const text = `${JSON.stringify(chosenModel, null, 2)}\n`;
    const verify = verifySerialized(text, {
      catalog: cat, errors: chosen.remaining.errors, warnings: chosen.remaining.warnings, parts: chosenModel.parts.length,
    });
    if (!verify.ok) return refuse(verify.error, 1, reportPath);
    try {
      fs.writeFileSync(outPath, text);
    } catch (err) {
      return refuse(`写盘失败：${err?.message ?? err}（路径 ${outPath}）`, 2, reportPath);
    }
    const persisted = fs.readFileSync(outPath, 'utf8');
    written = {
      path: outPath,
      bytes: Buffer.byteLength(persisted),
      sha256: crypto.createHash('sha256').update(persisted).digest('hex'),
      parts: chosenModel.parts.length,
      candidate: chosen.id,
      validated: { errors: verify.report.errors.length, warnings: verify.report.warnings.length },
    };
    Object.assign(writeState, { written: true, ...written });
  }

  const finalReport = finalize({ reportPath });
  // 退出码：有候选 0；无解 1；给了 --out 却因路径/自检没写成 2。
  const exitCode = !result.ok ? 1 : (args.out ? (written ? 0 : 2) : 0);
  return { exitCode, report: finalReport, written, message: writeState.refused ?? null };
}

/** 把「写盘状态」挂到报告上（`--out` 未给时写成 `{requested:false, written:false}`）。 */
function finish(report, writeState) {
  return { ...report, write: { requested: false, written: false, ...writeState } };
}

/** 人类可读的一行摘要（stderr），stdout 仍然只有 JSON。 */
function summary(report) {
  if (!report) return '';
  const lines = [`${report.status}｜故障 ${report.stats.faults} 处｜候选 ${report.stats.accepted} 个｜评估 ${report.stats.evaluations} 次（拒绝 ${report.stats.rejected}）`];
  if (report.chosen) {
    const c = report.candidates.find((x) => x.id === report.chosen);
    lines.push(`首选 ${c.id}（${c.kind}，改动 ${c.changeCount} 件）：${c.changes.map((ch) => (ch.op === 'remove' ? `删除 ${ch.id}` : `移动 ${ch.id}`)).join('、')}；剩余错误 ${c.remaining.errors} / 警告 ${c.remaining.warnings}`);
  } else if (report.noSolution) {
    lines.push(`无解：${report.noSolution.reason} —— ${report.noSolution.detail}`);
  }
  if (report.write?.written) lines.push(`已写新模型：${report.write.path}`);
  return `${lines.join('\n')}\n`;
}

/* ─────────────────────────── 入口 ─────────────────────────── */

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  const args = parseArgs(process.argv.slice(2));
  const out = runRepair({ argv: process.argv.slice(2) });
  if (out.report) process.stdout.write(`${JSON.stringify(out.report, null, args.pretty ? 2 : 0)}\n`);
  if (out.message) process.stderr.write(`${out.message}\n`);
  if (out.report) process.stderr.write(summary(out.report));
  process.exitCode = out.exitCode;
}
