#!/usr/bin/env node
/**
 * 一次性 holdout 盲测运行器（最小 Holdout 框架 §5.2.5）。
 *
 * 这个工具的全部价值在于**它能诚实地说「还没采」「只跑了一半」**：
 *   · 未采集 → `verdict: 'holdout-not-collected'` + exit 4，报告里不出现任何分数、件 F1、diff 分；
 *   · 泄漏 / 校验 error → exit 1 `holdout-blocked`，评估开始前就拒绝；
 *   · 已消费的 runId / family → exit 2 `holdout-already-consumed`，ledger 只追加不覆盖；
 *   · 评估跑完但跳过了轮廓对账（`--no-diff`）→ 最多 `partial-evaluation` + exit 3，**不是**盲测通过；
 *   · 真正完成一次完整合法评估 → 才可能 exit 0 `blind-test-passed`。
 *
 * 多对象 holdout 只能用 `--pred-manifest` 逐对象绑定预测：单个 `--pred` 套给多个对象会把
 * 「A 的预测」算到 B 头上——报告里有分数，实际什么也没评估到。缺漏/多余/无效预测在读真值前拒绝；
 * 预测模型本身也必须过最低结构检查（parts 非空数组 + 必要字段），`{}` / `{parts:[]}` / `{parts:[null]}`
 * 这类 JSON 不得被当成「跑了但得 0 分」——它们根本没进入评测。
 *
 * 与既有工具的分工：dataset 校验与泄漏判定在 `src/core/optimize/dataset.js`，
 * holdout 语义在 `src/core/optimize/holdout.js`，件级真值在 `tools/eval-gt.mjs`，
 * 轮廓对账在 `src/core/diff.js`，绝对尺度在 `src/core/convert/scale-gate.js`。
 * 本文件只做编排与记账，不重写任何一条判定逻辑，也不产生任何 fallback 分数。
 *
 * 协议与字段说明：docs/holdout-run-protocol.md
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { mergeCatalogParts } from '../src/core/core.js';
import { applyMinifigCavityCalibration } from '../src/core/minifig-native-interfaces.js';
import { runDiff } from '../src/core/diff.js';
import { computeModelSpan } from '../src/core/convert/layer-profile.js';
import { evaluateScaleGate } from '../src/core/convert/scale-gate.js';
import { validateDataset, detectGroupLeakage, summarizeCoverage } from '../src/core/optimize/dataset.js';
import { holdoutReadiness, evaluationView, linkBenchManifest } from '../src/core/optimize/holdout.js';
import { evaluateAgainstGroundTruth } from './eval-gt.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 报告 schema；改字段要同步 docs/holdout-run-protocol.md。 */
export const HOLDOUT_REPORT_SCHEMA = 'brickkit-holdout-report/1';
/** ledger 每行 schema；append-only，一行一次已完成的评估。 */
export const HOLDOUT_LEDGER_SCHEMA = 'brickkit-holdout-run/1';

/**
 * 默认验收口径。门槛不在这里「可调低」——改它必须同时改协议文档并重跑整份 holdout。
 *
 * 两个**显式**策略开关（不是隐藏的硬规则）：
 *   · `requireTruthModel`：没有真值模型（`truth.modelPath`）就判这条对象不通过。
 *     理由：没有真值就只剩 diff，而 diff 会按掩膜面积归一 —— 那正是「均匀偏小也高分」的来源。
 *     如果确实只想报外观，把它设为 false，`rubricDigest` 会记下这个选择。
 *   · `requireScaleAnchor`：没有 `expectedDims` 就判这条对象不通过。理由同上，且更硬：
 *     一次性盲测的机会只消费一次，不该在「尺寸根本没量过」时被判通过。
 */
export const DEFAULT_HOLDOUT_RUBRIC = Object.freeze({
  minPartF1: 0.8,
  minDiffScore: 0.6,
  requireStructuralGate: true,
  scaleTolerance: 0.15,
  minVolumeRatio: 0.55,
  requireTruthModel: true,
  requireScaleAnchor: true,
});

/** 退出码语义（与 spec §5.2.5 一致，不要在别处另立一套）。 */
export const HOLDOUT_EXIT = Object.freeze({
  passed: 0,
  failed: 1,       // 校验/泄漏/评估未达标
  usage: 2,        // 参数、schema、绑定漂移、ledger 已消费
  partial: 3,      // 评估不完整（--no-diff 跳过轮廓对账）：不是失败，也绝不是正式通过
  notCollected: 4, // 诚实的 pending
});

/** partial-evaluation 的文案：结论只在「跑完了但少一个门」时出现，不能被读成通过。 */
export const PARTIAL_VERDICT_NOTE = 'partial-evaluation：本次跳过了轮廓对账（--no-diff），只做了件级真值与尺度判定；这不是 blind-test-passed，不得当作盲测通过。';

/** 带 --no-diff 但另外那些条件也没达标时的文案：失败原因照旧保留。 */
export const PARTIAL_FAILED_NOTE = 'blind-test-failed（--no-diff）：轮廓对账被跳过，且已判定的条件未全部达标；失败原因见 results[].reasons。';

export const USAGE = `用法：node tools/eval-holdout.mjs --dataset <ds.json> --plan <plan.json> [选项]

必填：
  --dataset <file>     评测清单（brickkit-eval-dataset/1）
  --plan <file>        holdout 方案（brickkit-holdout-plan/1）

正式评估（仅在 plan.status=collected 且 dataset 交叉验证一致时需要）：
  --pred <model>       单对象 holdout 的复原模型（.brick.json）；多对象必须改用 --pred-manifest
  --pred-manifest <f>  多对象预测清单：{"predictions":{"<objectId>":"<file.brick.json>"}}
                       相对路径按清单所在目录解析；与 --pred 互斥；缺漏/多余/无效预测在读真值前 exit 2
  （预测模型最低结构：parts 非空数组，每件含有效件号 part 与 3 个有限数字的 at 等必要字段；
    只查结构，不因物理评分低/件号不在目录里而拒绝）
  --run-id <id>         本次一次性评估 id（写入 ledger；第二次同名会被拒绝）
  --rubric <json>      覆盖默认门槛：{minPartF1,minDiffScore,requireStructuralGate,scaleTolerance,minVolumeRatio}
  --no-diff            跳过轮廓对账（只做件级真值 + 尺度）：结论最高 partial-evaluation（exit 3），
                       永远不是 blind-test-passed；该次消耗照样记账并可追溯

其它：
  --report <file>      报告落盘路径（**必须显式给出**；无默认路径）——必须是仓库 out/ 之外、
                       尚不存在的新文件，父目录必须已存在；拒绝指向仓库 out/ 或覆盖已有文件（exit 2）
  --ledger <file>      append-only 账本（默认 bench/fixtures/holdout.run.v1.ledger.jsonl）
  --bench-dir <dir>    跨基准泄漏检查的 manifest 目录（默认 bench/manifests）
  --json               只输出 JSON
  -h, --help           显示本帮助

退出码：
  0  完整 holdout 评估完成且全部门槛达标（report.verdict=blind-test-passed）
  1  校验 error / 分组泄漏 / 跨基准泄漏 / 评估未达标（holdout-blocked 或 blind-test-failed）
  2  参数或 schema 错误、预测绑定缺漏/多余/无效/缺失、绑定漂移、runId 或 family 已被消费、
     objectId 不能安全用作 diff 输出目录名（object-id-unsafe，不写任何文件）；
     所有读取失败的错误消息均为脱敏后的原因码描述，不含绝对路径
  3  部分评测（report.verdict=partial-evaluation）：跳过了轮廓对账（--no-diff），不是失败也不是通过
  4  holdout 尚未采集（holdout-not-collected）——这是默认诚实结论，不是失败

示例（当前仓库状态：尚未采集，exit 4）：
  node tools/eval-holdout.mjs --dataset bench/fixtures/dataset.dev.v1.json \\
    --plan bench/fixtures/holdout.plan.v1.json --report <out-of-tree-new-file.json> --json`;

// ------------------------------------------------------------------ 小工具

const sha256Of = (value) => crypto
  .createHash('sha256')
  .update(typeof value === 'string' ? value : JSON.stringify(value))
  .digest('hex');

const resolveFrom = (p) => path.resolve(ROOT, p);

/**
 * 路径展示口径：仓库内用相对路径，仓库外用绝对路径（统一 `/` 分隔）。
 * 报告与账本共用同一个函数，保证两处记录的 path 逐字一致。
 */
function displayPathOf(file) {
  const abs = path.resolve(file);
  const rel = path.relative(ROOT, abs);
  const insideRoot = rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  return (insideRoot ? rel : abs).split(path.sep).join('/');
}

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * 把底层 fs / JSON 读取错误折算成**稳定的原因码**：
 *   · `SyntaxError`（JSON.parse 失败）→ `json-parse`；
 *   · fs 错误取 `err.code`（ENOENT / EISDIR / EACCES / EPERM …）；
 *   · 其余 → `io-error`。
 * 系统错误文本（`err.message` 内含**绝对路径**）绝不进入报告、预检或 CLI 输出：
 * 失败原因只用「原因码 + 有界上下文（label / 行号 / objectId / 清单声明值）」表达。
 */
export function readErrorReason(err) {
  if (err instanceof SyntaxError) return 'json-parse';
  return err && typeof err.code === 'string' && err.code !== '' ? err.code : 'io-error';
}

/** 面向报告与 CLI 的稳定读取失败描述：只含 label 与原因码，不含任何路径或系统错误文本。 */
export function describeReadFailure(err, label) {
  return `${label} 无法读取（${readErrorReason(err)}）：系统错误详情已省略`;
}

/**
 * objectId 会被直接用作 diff 输出目录名（`<objectId>-diff`）与 diff 产物文件名的一部分。
 * 含路径分隔符、`..`、盘符或绝对路径前缀的值会把输出写到报告目录**之外**（路径穿越）。
 * 这里只做「能否安全当作输出目录名」的局部边界检查（失败关闭：任何输出写入之前拒绝），
 * 不改动 dataset schema，也不重写 `validateDataset` 的任何判定。
 */
export const SAFE_OBJECT_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,126}[A-Za-z0-9_-])?$/;

/** 返回第一个不能安全用作 diff 输出目录名的 holdout objectId（全部合法时返回 null）。 */
export function findUnsafeHoldoutObjectId(objects) {
  for (const object of Array.isArray(objects) ? objects : []) {
    const id = object?.objectId;
    if (typeof id !== 'string' || !SAFE_OBJECT_ID_PATTERN.test(id)) return id ?? null;
  }
  return null;
}

export function readJsonFile(file) {
  const raw = fs.readFileSync(file, 'utf8');
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  return JSON.parse(text);
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

/**
 * 把路径解析为「真实路径」：要求其父目录存在且逐级无符号链接/junction，否则返回 null。
 * 用于把「新文件（尚不存在）」的父目录链摊平，再判断它真实落在哪里。
 */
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
function isProtectedRealPath(realAbs, realRoot, realOut) {
  const under = (base) => realAbs === base || realAbs.startsWith(`${base}${path.sep}`);
  return under(realRoot) || under(realOut);
}

/**
 * 解析显式报告路径（契约同 `tools/formal-evidence-snapshot.mjs` 的 `--out`）：
 *   · 必须显式给出（没有默认路径，绝不默认写仓库 `out/`）；
 *   · 拒绝指向仓库根、仓库 `out/`（或其中任何路径）、以及已存在的任何文件（不覆盖已有产物）；
 *   · 目标父目录必须已存在且是普通目录（不递归建父目录、不跟随符号链接）：
 *     父目录本身是符号链接/junction → 拒绝；更上层的祖先链里有指向仓库的符号链接/junction
 *     （把外部路径“折”回仓库 `out/` 或仓库根）同样拒绝；
 *   · 祖先链跨平台统一用 fs.realpathSync.native 解析，再用真实路径二次判断是否落在仓库内。
 * 该检查先于任何输入读取与任何字节写入：不合法就是 usage 错误（exit 2）。
 */
export function resolveExplicitReportFile(reportArg) {
  if (typeof reportArg !== 'string' || reportArg.trim() === '') {
    return { ok: false, code: 'report-required', msg: '必须显式提供 --report <新文件路径>：本工具没有默认报告路径，也不默认写仓库 out/' };
  }
  const abs = path.resolve(ROOT, reportArg);
  const repoOut = path.join(ROOT, 'out');
  if (abs === ROOT || abs === repoOut || abs.startsWith(`${repoOut}${path.sep}`)) {
    return { ok: false, code: 'report-protected', msg: '--report 不能指向仓库根或仓库 out/（含其中任何路径）：请指定 out/ 之外的新文件' };
  }
  try {
    fs.lstatSync(abs);
    return { ok: false, code: 'report-exists', msg: '报告目标已存在：本工具拒绝覆盖已有文件' };
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      return { ok: false, code: 'report-unreadable', msg: '报告目标无法检查' };
    }
  }
  const parent = path.dirname(abs);
  // 父目录自身必须是真实存在的普通目录（不是符号链接/junction）。
  try {
    const pst = fs.lstatSync(parent);
    if (pst.isSymbolicLink() || !pst.isDirectory()) {
      return { ok: false, code: 'report-parent-not-directory', msg: '报告目标的父路径必须是真实存在的普通目录' };
    }
  } catch {
    return { ok: false, code: 'report-parent-missing', msg: '报告目标的父目录不存在：不递归创建父目录' };
  }
  // 祖先链里可能有符号链接/junction 把目标折回仓库：用真实路径二次判定。
  const realParent = realPathOfExistingDir(parent);
  if (realParent === null) {
    return { ok: false, code: 'report-parent-not-directory', msg: '报告目标的父路径无法解析为真实目录' };
  }
  const realRoot = fs.realpathSync.native(ROOT);
  const realOut = realPathOfExistingDir(repoOut) ?? path.join(realRoot, 'out');
  const realTarget = path.join(realParent, path.basename(abs));
  if (isProtectedRealPath(realParent, realRoot, realOut) || isProtectedRealPath(realTarget, realRoot, realOut)) {
    return { ok: false, code: 'report-protected', msg: '--report 的真实路径落在仓库根或仓库 out/ 内（经符号链接/junction 折回）：拒绝写入受保护目录' };
  }
  return { ok: true, abs };
}

function parseArgs(argv) {
  const opts = {
    dataset: null, plan: null, pred: null, predManifest: null, runId: null, rubric: null,
    report: null, ledger: 'bench/fixtures/holdout.run.v1.ledger.jsonl',
    benchDir: 'bench/manifests', diff: true, json: false, help: false, unknown: [],
  };
  const seen = new Set();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const take = () => {
      if (seen.has(arg)) { opts.unknown.push(`${arg}（参数重复）`); return null; }
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) { opts.unknown.push(`${arg}（缺少取值）`); return null; }
      seen.add(arg);
      i += 1;
      return value;
    };
    switch (arg) {
      case '--dataset': opts.dataset = take(); break;
      case '--plan': opts.plan = take(); break;
      case '--pred': opts.pred = take(); break;
      case '--pred-manifest': opts.predManifest = take(); break;
      case '--run-id': opts.runId = take(); break;
      case '--rubric': opts.rubric = take(); break;
      case '--report': opts.report = take() ?? opts.report; break;
      case '--ledger': opts.ledger = take() ?? opts.ledger; break;
      case '--bench-dir': opts.benchDir = take() ?? opts.benchDir; break;
      case '--no-diff': opts.diff = false; break;
      case '--json': opts.json = true; break;
      case '-h': case '--help': opts.help = true; break;
      default: opts.unknown.push(arg);
    }
  }
  return opts;
}

function normalizeRubric(overrides) {
  const rubric = { ...DEFAULT_HOLDOUT_RUBRIC, ...(overrides && typeof overrides === 'object' ? overrides : {}) };
  return rubric;
}

/**
 * 读 append-only ledger。坏行**不丢弃**：静默跳过坏行等于让「已消费」记录凭空消失，
 * 那正是重放保护最不该失守的地方。返回错误让调用方以 exit 2 拒绝。
 */
export function loadLedger(file) {
  if (!fs.existsSync(file)) return { ok: true, entries: [], errors: [] };
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split(/\r?\n/).map((line, index) => ({ line: line.trim(), no: index + 1 })).filter((x) => x.line);
  const entries = [];
  const errors = [];
  for (const { line, no } of lines) {
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        errors.push({ code: 'ledger-entry-invalid', msg: `第 ${no} 行不是 JSON 对象` });
        continue;
      }
      entries.push(parsed);
    } catch (err) {
      // JSON.parse 的错误文本会带原行内容片段（可能含路径）：只留行号与原因码。
      errors.push({ code: 'ledger-corrupt', msg: `第 ${no} 行无法解析（${readErrorReason(err)}）：系统错误详情已省略` });
    }
  }
  return { ok: errors.length === 0, entries, errors };
}

/**
 * 一次性消费检查：同一个 `runId` 不能重跑，同一 family 也不能再以 holdout 身份评估
 * （否则「看完一次结果再调参再报第二次」就绕过了盲测的全部意义）。
 */
export function checkConsumption(ledgerEntries, { runId, familyIds = [] }) {
  const reasons = [];
  const usedRunIds = new Set(ledgerEntries.map((e) => e?.runId).filter((x) => typeof x === 'string'));
  const usedFamilies = new Set(ledgerEntries.flatMap((e) => (Array.isArray(e?.familyIds) ? e.familyIds : [])));
  if (usedRunIds.has(runId)) reasons.push(`runId 已被消费：${runId}`);
  for (const familyId of familyIds) {
    if (usedFamilies.has(familyId)) reasons.push(`family 已被消费：${familyId}（若据其结果调参，必须转为 dev 并在方案里记录）`);
  }
  return {
    ok: reasons.length === 0,
    reasons,
    usedRunIds: [...usedRunIds],
    usedFamilies: [...usedFamilies],
  };
}

/** 合法朝向枚举（与 `schema/brickbuild.schema.json` 的 parts[].up / `src/core/core.js` 一致）。 */
const PREDICTION_PART_UPS = Object.freeze(['+y', '-y', '+z', '-z', '+x', '-x']);

/** 报错里的值描述：短、可读、不会把一份大模型全吐出来。 */
function describeValue(value) {
  if (value === undefined) return 'undefined';
  let text;
  try {
    text = JSON.stringify(value);
  } catch {
    text = String(value);
  }
  if (text === undefined) text = String(value);
  return text.length > 60 ? `${text.slice(0, 57)}...` : text;
}

/**
 * 预测模型的最低结构检查：只回答「这份 JSON 能不能当成 .brick.json 模型拿来算分」。
 *
 * 为什么必须在读真值之前做：`{}` / `{parts:[]}` / `{parts:"not-an-array"}` 都能过「是 JSON 对象」这一关，
 * 然后一路读真值、跑评测，得出一个没有意义的 0 分（真值白白暴露一次）；`{parts:[null]}` 更会在评测里
 * 直接 TypeError 崩掉。两者都是用法错误（exit 2），不是「跑完了一项低分」。
 *
 * 检查口径（对齐 `schema/brickbuild.schema.json`，取**最低**必要条件）：
 *   · 顶层是 JSON 对象；`parts` 是非空数组（空数组 = 什么都没预测，0 分不是结果）；
 *   · 每件是 JSON 对象，含 `id`（非空字符串、不重复）、`part`（非空件号字符串）、
 *     `color`（有限数字）、`at`（3 个有限数字的 [x, 层, z]）；
 *   · 写了的可选字段必须可解析：`rot` 有限数字、`up` 在朝向枚举内、`snot` 整数。
 *
 * 刻意**不**检查（那属于评分/审计，不属于结构）：件号是否在目录里、颜色是否在色表里、
 * `at` 是不是整数层/合法落点、朝向是否物理成立、与真值的件数/位置对不对得上、任何评分高低。
 * 结构合法但物理评分低的预测必须照常进入评测并如实得低分，而不是被当成用法错误。
 * `step` / `status` / `evidence` 等不影响计算的字段也不在这里要求。
 *
 * @returns {{ok: true} | {ok: false, msg: string, index: number|null, field: string}}
 */
export function validatePredictionModelShape(model) {
  const bad = (msg, index = null, field = '') => ({ ok: false, msg, index, field });
  if (!isPlainObject(model)) {
    return bad(`预测模型必须是 JSON 对象（收到 ${describeValue(model)}）`);
  }
  if (!Array.isArray(model.parts)) {
    return bad(`parts 必须是非空数组（收到 ${describeValue(model.parts)}）`, null, 'parts');
  }
  if (model.parts.length === 0) {
    return bad('parts 不能是空数组：没有零件的预测算不出任何结果', null, 'parts');
  }
  const seenIds = new Map();
  for (let i = 0; i < model.parts.length; i += 1) {
    const part = model.parts[i];
    const at = `parts[${i}]`;
    if (!isPlainObject(part)) return bad(`${at} 必须是对象（收到 ${describeValue(part)}）`, i, 'parts');
    if (typeof part.id !== 'string' || part.id.trim() === '') {
      return bad(`${at}.id 必须是非空字符串（收到 ${describeValue(part.id)}）`, i, 'id');
    }
    const firstIndex = seenIds.get(part.id);
    if (firstIndex !== undefined) {
      return bad(`${at}.id 与 parts[${firstIndex}].id 重复：${part.id}`, i, 'id');
    }
    seenIds.set(part.id, i);
    if (typeof part.part !== 'string' || part.part.trim() === '') {
      return bad(`${at}.part 必须是非空件号字符串（收到 ${describeValue(part.part)}）`, i, 'part');
    }
    if (typeof part.color !== 'number' || !Number.isFinite(part.color)) {
      return bad(`${at}.color 必须是有限数字（收到 ${describeValue(part.color)}）`, i, 'color');
    }
    if (!Array.isArray(part.at) || part.at.length !== 3
      || !part.at.every((v) => typeof v === 'number' && Number.isFinite(v))) {
      return bad(`${at}.at 必须是 3 个有限数字的 [x, 层, z]（收到 ${describeValue(part.at)}）`, i, 'at');
    }
    if (part.rot !== undefined && (typeof part.rot !== 'number' || !Number.isFinite(part.rot))) {
      return bad(`${at}.rot 必须是有限数字（收到 ${describeValue(part.rot)}）`, i, 'rot');
    }
    if (part.up !== undefined && !PREDICTION_PART_UPS.includes(part.up)) {
      return bad(`${at}.up 必须是 ${PREDICTION_PART_UPS.join(' / ')} 之一（收到 ${describeValue(part.up)}）`, i, 'up');
    }
    if (part.snot !== undefined && !Number.isInteger(part.snot)) {
      return bad(`${at}.snot 必须是整数（收到 ${describeValue(part.snot)}）`, i, 'snot');
    }
  }
  return { ok: true };
}

/** 读一份预测模型并做最低结构检查；失败返回结构化的 code，不抛异常。 */
function readPredictionModel(file, objectId) {
  let model;
  try {
    model = readJsonFile(file);
  } catch (err) {
    // 脱敏：错误文本只含 objectId + 原因码，不带解析后的绝对路径，也不带系统错误文本。
    return {
      ok: false,
      code: 'pred-unreadable',
      msg: `对象「${objectId}」的预测文件无法读取（${readErrorReason(err)}）：系统错误详情已省略`,
    };
  }
  const shape = validatePredictionModelShape(model);
  if (!shape.ok) {
    return {
      ok: false,
      code: 'pred-invalid-model',
      msg: `对象「${objectId}」的预测不是可计算的 .brick.json 模型：${shape.msg}`,
      details: { index: shape.index, field: shape.field },
    };
  }
  return { ok: true, model, digest: sha256Of(model) };
}

/**
 * 预测绑定：把「哪个 holdout 对象用哪份预测模型」变成显式的一对一映射。
 *
 * 为什么必须有这一步：单个 `--pred` 套到多个 holdout 对象上，等于拿 A 的预测给 B 算分——
 * 报告里有分数，实际上什么都没评估到。因此：
 *   · 多对象只接受 `--pred-manifest`（`{"predictions":{"<objectId>":"<file.brick.json>"}}`），
 *     相对路径按**清单所在目录**解析；
 *   · 单对象继续兼容 `--pred`；两参数互斥；
 *   · 缺漏 / 多余 / 无效（读不到、不是 JSON 对象、或过不了最低结构检查）预测一律在读真值
 *     （`truth.modelPath`）**之前**拒绝（exit 2），不写 ledger。
 *
 * 本函数只读预测与清单文件：不碰任何真值文件，不写任何账本。
 *
 * @returns {{ok: true, mode: 'pred'|'pred-manifest', model: object|null, manifest: object|null,
 *   predictions: Array<{objectId: string, declared: string, path: string, digest: string, source: string}>,
 *   models: Map<string, {model: object, prediction: object}>}
 *   | {ok: false, blockedBy: {code: string, msg: string, [key: string]: any}}}
 */
export function resolvePredictionBinding({ holdoutObjects = [], predPath = null, predManifestPath = null } = {}) {
  const fail = (blockedBy) => ({ ok: false, blockedBy });
  // 参数先归一化：非字符串/空串的预测来源一律算「未给」，绝不让 null/数字流进 path.resolve。
  const predGiven = typeof predPath === 'string' && predPath.trim() !== '';
  const manifestGiven = typeof predManifestPath === 'string' && predManifestPath.trim() !== '';
  if (predGiven && manifestGiven) {
    return fail({
      code: 'pred-and-pred-manifest-mutually-exclusive',
      msg: '--pred 与 --pred-manifest 互斥：单对象用 --pred，多对象必须用 --pred-manifest 逐对象绑定',
    });
  }

  const objectIds = (Array.isArray(holdoutObjects) ? holdoutObjects : [])
    .map((object) => (typeof object?.objectId === 'string' && object.objectId !== '' ? object.objectId : null))
    .filter(Boolean);
  if (new Set(objectIds).size !== objectIds.length) {
    return fail({
      code: 'pred-mapping-duplicate-objects',
      msg: 'holdout 对象清单存在重复 objectId：拒绝歧义预测绑定',
    });
  }
  const objectIdSet = new Set(objectIds);

  if (manifestGiven) {
    const manifestFile = resolveFrom(predManifestPath);
    let manifest;
    try {
      manifest = readJsonFile(manifestFile);
    } catch (err) {
      // 脱敏：只报原因码，不带绝对路径与系统错误文本（清单声明路径见调用方的 --pred-manifest 参数）。
      return fail({
        code: 'pred-manifest-unreadable',
        msg: describeReadFailure(err, '预测清单'),
      });
    }
    if (!isPlainObject(manifest) || !isPlainObject(manifest.predictions)) {
      return fail({
        code: 'pred-manifest-invalid',
        msg: `预测清单必须是 {"predictions":{"<objectId>":"<file.brick.json>"}}（收到 ${JSON.stringify(manifest?.predictions ?? manifest)}）`,
      });
    }
    const table = manifest.predictions;
    for (const [objectId, value] of Object.entries(table)) {
      if (typeof value !== 'string' || value.trim() === '') {
        return fail({
          code: 'pred-manifest-invalid',
          msg: `predictions["${objectId}"] 必须是非空文件路径字符串（收到 ${JSON.stringify(value)}）`,
        });
      }
    }
    const declaredKeys = Object.keys(table);
    const missing = objectIds.filter((id) => !Object.hasOwn(table, id));
    const extra = declaredKeys.filter((id) => !objectIdSet.has(id));
    if (missing.length > 0 || extra.length > 0) {
      const code = missing.length > 0 && extra.length > 0
        ? 'pred-mapping-mismatch'
        : (missing.length > 0 ? 'pred-mapping-missing' : 'pred-mapping-extra');
      return fail({
        code,
        msg: `预测清单与 holdout 对象必须一一对应：缺少 [${missing.join(', ')}]，多余 [${extra.join(', ')}]`,
        missing,
        extra,
      });
    }

    const predictions = [];
    const models = new Map();
    const manifestDir = path.dirname(manifestFile);
    for (const objectId of objectIds) {
      const declared = table[objectId];
      // 相对路径按清单所在目录解析（不是仓库根，也不是当前工作目录）。
      const file = path.resolve(manifestDir, declared);
      const read = readPredictionModel(file, objectId);
      if (!read.ok) {
        // blockedBy.path 记录清单里的声明值（有界上下文），不回显解析后的绝对路径。
        return fail({
          code: read.code, msg: read.msg, objectId, path: declared,
          ...(read.details ? { details: read.details } : {}),
        });
      }
      const prediction = { objectId, declared, path: displayPathOf(file), digest: read.digest, source: 'pred-manifest' };
      predictions.push(prediction);
      models.set(objectId, { model: read.model, prediction });
    }
    return {
      ok: true,
      mode: 'pred-manifest',
      model: null,
      manifest: { path: displayPathOf(manifestFile), digest: sha256Of(manifest) },
      predictions,
      models,
    };
  }

  if (objectIds.length > 1) {
    return fail({
      code: 'pred-manifest-required-for-multi-object',
      msg: `--pred 只能绑定单个 holdout 对象，当前有 ${objectIds.length} 个（${objectIds.join(', ')}）：`
        + '请改用 --pred-manifest 逐对象指定预测（用一份预测给多个对象打分等于什么都没评估）',
      objectIds,
    });
  }

  // 零/单对象且没有可用的 --pred：结构化用法错误，绝不让 null 流进 path.resolve 抛 TypeError。
  if (!predGiven) {
    return fail({
      code: 'pred-missing',
      msg: '缺少预测来源：单对象 holdout 需要 --pred <model.brick.json>（多对象必须用 --pred-manifest 逐对象绑定）',
      objectIds,
    });
  }

  const predFile = resolveFrom(predPath);
  const read = readPredictionModel(predFile, objectIds[0] ?? 'pred');
  if (!read.ok) {
    return fail({
      code: read.code, msg: read.msg, objectId: objectIds[0] ?? null, path: String(predPath),
      ...(read.details ? { details: read.details } : {}),
    });
  }
  const predictions = objectIds.map((objectId) => ({
    objectId, declared: String(predPath), path: displayPathOf(predFile), digest: read.digest, source: 'pred',
  }));
  const models = new Map();
  for (const prediction of predictions) {
    models.set(prediction.objectId, { model: read.model, prediction });
  }
  return {
    ok: true,
    mode: 'pred',
    model: { path: displayPathOf(predFile), digest: read.digest },
    manifest: null,
    predictions,
    models,
  };
}

function loadCatalog() {
  const cat = {
    parts: mergeCatalogParts(
      readJsonFile(path.join(ROOT, 'catalog/parts-ldraw.json')).parts,
      readJsonFile(path.join(ROOT, 'catalog/parts.json')).parts,
    ),
    colors: readJsonFile(path.join(ROOT, 'catalog/colors.json')).colors,
  };
  applyMinifigCavityCalibration(cat);
  return cat;
}

/** 跨所有已公开 bench manifest 核对 holdout 照片/真值有没有混进去。 */
export function collectBenchLeaks(dataset, benchDir) {
  if (!fs.existsSync(benchDir)) return { checked: [], leaks: [] };
  const checked = [];
  const leaks = [];
  for (const name of fs.readdirSync(benchDir).sort()) {
    if (!name.endsWith('.json')) continue;
    // 期望锚（*.expectation.sha256）不是 manifest；.json 里只有 *.<ver>.json 才是。
    let manifest = null;
    try { manifest = readJsonFile(path.join(benchDir, name)); } catch { continue; }
    if (!manifest || typeof manifest !== 'object' || manifest.kind !== 'brickkit-photo-benchmark') continue;
    checked.push(name);
    for (const leak of linkBenchManifest(dataset, manifest).leaks) {
      leaks.push({ ...leak, benchmark: name });
    }
  }
  return { checked, leaks };
}

const blankCapabilities = {
  appearance: false, perPart: false, connectionGraph: false, physicalBuild: false, scale: false,
};

/**
 * 一次 holdout 评估（CLI 与测试共用的唯一入口）。
 * 所有分支都先写报告再返回退出码：报告是给人看的，退出码是给脚本看的，两者必须一致。
 */
export async function runHoldout({
  datasetPath, planPath, predPath = null, predManifestPath = null, runId = null, rubricOverrides = null,
  reportPath = null, ledgerPath = 'bench/fixtures/holdout.run.v1.ledger.jsonl',
  benchDir = 'bench/manifests', diff = true,
} = {}) {
  // 输出路径先于任何输入读取：不合法（缺省/指向仓库 out//已存在/父目录缺失）→ exit 2，
  // 不读 dataset/plan/pred/ledger，也不写任何字节（不落报告、不碰真值、不碰 ledger）。
  const target = resolveExplicitReportFile(reportPath);
  if (!target.ok) {
    return { exitCode: HOLDOUT_EXIT.usage, report: null, reportFile: null, error: { code: target.code, msg: target.msg } };
  }
  const reportFile = target.abs;
  const finish = (exitCode, report) => {
    fs.writeFileSync(reportFile, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    return { exitCode, report, reportFile };
  };

  // 编程调用也守同一条：缺必需输入是用法错误（exit 2），不能靠 path.resolve 抛 TypeError。
  if (typeof datasetPath !== 'string' || datasetPath === '' || typeof planPath !== 'string' || planPath === '') {
    return finish(HOLDOUT_EXIT.usage, {
      schema: HOLDOUT_REPORT_SCHEMA, generatedAt: new Date().toISOString(), verdict: 'holdout-blocked',
      blockedBy: { code: 'dataset-or-plan-missing', msg: '必须提供 datasetPath 与 planPath' },
      scoringCapabilities: { ...blankCapabilities }, results: [],
    });
  }

  // 两参数互斥：与数据集状态无关的用法错误，必须在任何路径（包括 pending）之前就拒绝。
  if (predPath && predManifestPath) {
    return finish(HOLDOUT_EXIT.usage, {
      schema: HOLDOUT_REPORT_SCHEMA, generatedAt: new Date().toISOString(), verdict: 'holdout-blocked',
      blockedBy: {
        code: 'pred-and-pred-manifest-mutually-exclusive',
        msg: '--pred 与 --pred-manifest 互斥：单对象用 --pred，多对象必须用 --pred-manifest 逐对象绑定',
      },
      scoringCapabilities: { ...blankCapabilities }, results: [],
    });
  }

  // —— 输入读取：任何一处读不到都是 exit 2（参数/schema 问题），不是 pending ——
  let dataset;
  let plan;
  try {
    dataset = readJsonFile(resolveFrom(datasetPath));
  } catch (err) {
    // 脱敏：系统错误文本内含绝对路径，绝不进入报告；原因码 + 用户传入的路径参数（dataset.path 字段）已足够定位。
    return finish(HOLDOUT_EXIT.usage, {
      schema: HOLDOUT_REPORT_SCHEMA, generatedAt: new Date().toISOString(), verdict: 'holdout-blocked',
      blockedBy: { code: 'dataset-unreadable', msg: describeReadFailure(err, 'dataset') },
      scoringCapabilities: { ...blankCapabilities }, results: [],
    });
  }
  let planReadError = null;
  try {
    plan = readJsonFile(resolveFrom(planPath));
  } catch (err) {
    plan = null;
    planReadError = { code: 'plan-unreadable', msg: describeReadFailure(err, 'plan') };
  }

  const validation = validateDataset(dataset);
  const leakage = detectGroupLeakage(dataset);
  const readiness = holdoutReadiness(dataset, plan);
  const coverage = summarizeCoverage(dataset);
  const rubric = normalizeRubric(rubricOverrides);
  const bench = collectBenchLeaks(dataset, resolveFrom(benchDir));

  const baseReport = {
    schema: HOLDOUT_REPORT_SCHEMA,
    generatedAt: new Date().toISOString(),
    dataset: { id: dataset?.id ?? null, path: String(datasetPath), digest: sha256Of(dataset) },
    plan: { id: plan?.id ?? null, path: String(planPath), status: plan?.status ?? null, digest: plan ? sha256Of(plan) : null },
    rubric,
    rubricDigest: sha256Of(rubric),
    validation: {
      ok: validation.ok,
      errorCount: validation.errors.length,
      warningCount: validation.warnings.length,
      errors: validation.errors,
      warnings: validation.warnings,
      stats: validation.stats,
    },
    leakage,
    benchLeaks: bench.leaks,
    benchChecked: bench.checked,
    readiness,
    coverage,
    scaleAnchors: readiness.scaleAnchors,
    scoringCapabilities: readiness.scoringCapabilities,
  };

  if (planReadError) {
    return finish(HOLDOUT_EXIT.usage, { ...baseReport, verdict: 'holdout-blocked', blockedBy: planReadError, results: [] });
  }

  // —— 阻断：数据/泄漏问题必须评估前就拒绝 ——
  if (!validation.ok || !leakage.ok || bench.leaks.length > 0) {
    return finish(HOLDOUT_EXIT.failed, {
      ...baseReport,
      verdict: 'holdout-blocked',
      blockedBy: {
        code: !validation.ok ? 'dataset-invalid' : (!leakage.ok ? 'group-leakage' : 'bench-leakage'),
        validationErrors: validation.errors.length,
        groupLeaks: leakage.leaks.length,
        benchLeaks: bench.leaks.length,
      },
      results: [],
    });
  }

  // —— 方案本身不合法：绑定/schema 漂移，exit 2 ——
  if (readiness.state === 'invalid') {
    return finish(HOLDOUT_EXIT.usage, {
      ...baseReport,
      verdict: 'holdout-invalid-plan',
      blockedBy: { code: 'holdout-plan-invalid', reasons: readiness.reasons },
      results: [],
    });
  }

  // —— 诚实 pending：这是当前仓库的真实结论，不许被读成通过 ——
  if (readiness.verdict !== 'holdout-ready') {
    return finish(HOLDOUT_EXIT.notCollected, {
      ...baseReport,
      verdict: 'holdout-not-collected',
      pendingReasons: readiness.reasons,
      // 明确写出「本报告没有任何分数」：下游读 JSON 时不必去猜字段为什么缺失。
      scoreNote: 'holdout 尚未采集：本报告不含 part F1 / diff score / scale verdict，不得作为盲测证据。',
      results: [],
    });
  }

  // —— 已采集：必须给待评估模型（单对象 --pred / 多对象 --pred-manifest）+ 一次性凭据 ——
  if ((!predPath && !predManifestPath) || !runId) {
    return finish(HOLDOUT_EXIT.usage, {
      ...baseReport,
      verdict: 'holdout-blocked',
      blockedBy: {
        code: 'pred-or-run-id-missing',
        msg: 'collected holdout 需要 --run-id，以及 --pred（单对象）或 --pred-manifest（多对象逐对象绑定）',
      },
      results: [],
    });
  }

  const ledgerFile = resolveFrom(ledgerPath);
  const ledger = loadLedger(ledgerFile);
  if (!ledger.ok) {
    return finish(HOLDOUT_EXIT.usage, {
      ...baseReport,
      verdict: 'holdout-blocked',
      blockedBy: { code: 'ledger-corrupt', errors: ledger.errors },
      results: [],
    });
  }

  const holdoutObjects = (Array.isArray(dataset.objects) ? dataset.objects : [])
    .filter((object) => object && object.split === 'holdout');
  // P54-16：核对 dataset.holdout 对象与 plan.families[] 的 (objectId, familyId) 绑定一致。
  const planFamiliesByObject = new Map();
  for (const fam of (Array.isArray(plan?.families) ? plan.families : [])) {
    const fid = typeof fam?.familyId === 'string' && fam.familyId.trim() !== '' ? fam.familyId.trim() : null;
    if (!fid) continue;
    for (const oid of (Array.isArray(fam.plannedObjectIds) ? fam.plannedObjectIds : [])) {
      if (typeof oid !== 'string' || oid.trim() === '') continue;
      let set = planFamiliesByObject.get(oid.trim());
      if (!set) { set = new Set(); planFamiliesByObject.set(oid.trim(), set); }
      set.add(fid);
    }
  }
  const familyMismatches = holdoutObjects
    .map((object) => {
      const oid = typeof object?.objectId === 'string' ? object.objectId.trim() : '';
      const dsFid = typeof object?.familyId === 'string' ? object.familyId.trim() : null;
      const planFids = planFamiliesByObject.get(oid);
      if (!oid || !planFids || planFids.size === 0) return null;
      if (planFids.size > 1 || !dsFid || !planFids.has(dsFid)) {
        return { objectId: oid, datasetFamilyId: dsFid, planFamilyIds: [...planFids].sort() };
      }
      return null;
    })
    .filter(Boolean);
  if (familyMismatches.length > 0) {
    return finish(HOLDOUT_EXIT.usage, {
      ...baseReport,
      verdict: 'holdout-invalid-plan',
      blockedBy: {
        code: 'holdout-plan-family-object-mismatch',
        msg: 'plan.families[] 与 dataset holdout 对象的 familyId 绑定不一致',
        mismatches: familyMismatches,
      },
      results: [],
    });
  }
  // objectId 直接用作 diff 输出目录名：含路径分隔符/.. 的值会穿越到报告目录之外。
  // 失败关闭：在任何输出写入（报告、ledger、diff 产物）之前以结构化 usage 错误拒绝，不写任何字节。
  const unsafeObjectId = findUnsafeHoldoutObjectId(holdoutObjects);
  if (unsafeObjectId !== null) {
    return {
      exitCode: HOLDOUT_EXIT.usage, report: null, reportFile: null,
      error: {
        code: 'object-id-unsafe',
        msg: `holdout 对象 id 不能安全用作 diff 输出目录名：${JSON.stringify(unsafeObjectId)}`
          + '（只允许字母/数字/点/下划线/连字符，且不得以点结尾）；本次未写入任何文件',
      },
    };
  }
  const familyIds = [...new Set(holdoutObjects.map((o) => o.familyId).filter((x) => typeof x === 'string'))];
  const consumption = checkConsumption(ledger.entries, { runId, familyIds });
  if (!consumption.ok) {
    return finish(HOLDOUT_EXIT.usage, {
      ...baseReport,
      verdict: 'holdout-already-consumed',
      runId,
      blockedBy: { code: 'holdout-already-consumed', reasons: consumption.reasons },
      results: [],
    });
  }

  // —— 预测绑定：缺漏/多余/无效预测在读任何真值之前拒绝，不写 ledger ——
  // （已暴露的 runId/family 已在上面先拦下，所以这步不会变成绕过重放保护的旁路。）
  const binding = resolvePredictionBinding({ holdoutObjects, predPath, predManifestPath });
  if (!binding.ok) {
    return finish(HOLDOUT_EXIT.usage, {
      ...baseReport,
      runId,
      verdict: 'holdout-blocked',
      blockedBy: binding.blockedBy,
      results: [],
    });
  }

  const cat = loadCatalog();
  const results = [];

  for (const object of holdoutObjects) {
    const bound = binding.models.get(object.objectId);
    const pred = bound.model;
    const view = evaluationView(dataset, { objectId: object.objectId, attestation: { oneShot: true, runId } });
    const row = {
      objectId: object.objectId,
      familyId: object.familyId ?? null,
      prediction: { ...bound.prediction },
      ok: false, reasons: [], partF1: null, scale: null, diff: null,
    };
    if (!view.ok) {
      row.reasons.push(...view.reasons);
      results.push(row);
      continue;
    }

    let truth = null;
    if (view.truth?.modelPath) {
      // 真值文件读不到不能崩（系统错误文本含绝对路径，且裸 ENOENT 会把栈溢出到 CLI）：
      // 与「没有真值」同分支处理，是否判不通过仍由 rubric.requireTruthModel 决定，另留 truth-unreadable 备注。
      try {
        truth = readJsonFile(resolveFrom(view.truth.modelPath));
      } catch {
        truth = null;
        row.notes = [...(row.notes || []), 'truth-unreadable'];
      }
    }
    if (!truth) {
      // 没有真值模型就不能报件级 F1；留出集至少要能报外观 + 尺度，否则这条对象无法评估。
      // 是否因此判不通过由 rubric.requireTruthModel 决定（默认 true，理由见 DEFAULT_HOLDOUT_RUBRIC）。
      if (rubric.requireTruthModel) row.reasons.push('truth-model-required');
      else row.notes = [...(row.notes || []), 'truth-model-unavailable'];
    } else {
      const gt = evaluateAgainstGroundTruth(pred, truth, cat);
      row.partF1 = gt?.partIdentity?.strict?.f1 ?? null;
      row.poseExact = gt?.poseAlignment?.exactPoseAccuracy ?? null;
      row.graphF1 = gt?.connectionGraph?.overall?.f1 ?? null;
      if (typeof row.partF1 === 'number' && (!Number.isFinite(row.partF1) || row.partF1 < rubric.minPartF1)) {
        row.reasons.push(`partF1 ${row.partF1} < ${rubric.minPartF1}`);
      }
    }

    if (!view.expectedDims) {
      // 没有尺度锚 → 不许给 scale 结论；标 skipped 并明确这条对象「尺度未核验」。
      // 是否因此判不通过由 rubric.requireScaleAnchor 决定（默认 true：一次性机会不赌在「没量过」上）。
      row.scale = { ok: false, skipped: 'expected-dims-missing' };
      if (rubric.requireScaleAnchor) row.reasons.push('expected-dims-required');
      else row.notes = [...(row.notes || []), 'expected-dims-missing'];
    } else {
      let built = null;
      try {
        const span = computeModelSpan(pred, cat);
        built = { xStuds: span.xStuds, zStuds: span.zStuds, yPlates: span.yPlates };
      } catch (err) {
        row.reasons.push(`model-span-failed:${String(err.message || err)}`);
      }
      row.scale = evaluateScaleGate({
        reconstructed: built,
        expected: view.expectedDims,
        tolerance: rubric.scaleTolerance,
        minVolumeRatio: rubric.minVolumeRatio,
        label: object.objectId,
      });
      if (!row.scale.ok) row.reasons.push('scale-gate-failed');
    }

    const photoFiles = (view.photos || []).map((p) => (typeof p.file === 'string' ? p.file : null)).filter(Boolean);
    const missingFiles = photoFiles.filter((f) => !fs.existsSync(path.isAbsolute(f) ? f : path.join(ROOT, f)));
    if (photoFiles.length === 0) {
      row.reasons.push('holdout-photos-empty');
    } else if (missingFiles.length > 0) {
      // 文件不在盘上：宁可不打分，也不拿 0 分冒充分数。
      row.reasons.push(`holdout-photos-missing:${missingFiles.join(',')}`);
    } else if (diff) {
      const report = await runDiff(pred, cat, { photos: view.photos }, ROOT, {
        outDir: path.join(path.dirname(reportFile), `${object.objectId}-diff`),
        mode: 'joint',
      });
      const score = report?.overall?.score ?? null;
      const structuralGate = isPlainObject(report?.structuralGate) ? report.structuralGate : null;
      row.diff = { score, structuralGate };
      if (typeof score !== 'number' || !Number.isFinite(score) || score < rubric.minDiffScore) {
        row.reasons.push(`diffScore ${score} < ${rubric.minDiffScore}`);
      }
      if (rubric.requireStructuralGate && (!structuralGate || structuralGate.passed !== true)) {
        row.reasons.push('structuralGate.passed !== true');
      }
    } else {
      // 跳过轮廓对账：显式留痕，不让下游把缺失的 diff 字段读成「已经过了」。
      row.diff = { score: null, skipped: 'no-diff' };
    }

    row.ok = row.reasons.length === 0;
    results.push(row);
  }

  // —— 三档结论，互不冒充：失败 > 部分 > 正式通过 ——
  // `--no-diff` 跳过了轮廓对账，所以永远到不了 blind-test-passed（旧实现就是在这里假绿）：
  // 全部门可判条件达标也只能是 partial-evaluation + exit 3；有任一条件未达标时失败原因照旧保留。
  const allOk = results.length > 0 && results.every((r) => r.ok);
  const evaluation = {
    diffEnabled: diff,
    scope: diff ? 'full' : 'partial',
    missingGates: diff ? [] : ['diff'],
  };
  const verdict = !allOk ? 'blind-test-failed' : (diff ? 'blind-test-passed' : 'partial-evaluation');
  const exitCode = !allOk ? HOLDOUT_EXIT.failed : (diff ? HOLDOUT_EXIT.passed : HOLDOUT_EXIT.partial);
  const verdictNote = !allOk
    ? (diff ? null : PARTIAL_FAILED_NOTE)
    : (diff ? null : PARTIAL_VERDICT_NOTE);
  const entry = {
    schema: HOLDOUT_LEDGER_SCHEMA,
    runId,
    at: new Date().toISOString(),
    verdict,
    evaluation,
    datasetId: baseReport.dataset.id,
    planId: baseReport.plan.id,
    datasetDigest: baseReport.dataset.digest,
    datasetBlob: dataset,
    planDigest: baseReport.plan.digest,
    planBlob: plan,
    rubricDigest: baseReport.rubricDigest,
    rubric,
    // 单 --pred 时 model/modelDigest/modelPath 是同一条记录；清单模式时为 null，逐对象绑定看 predictions。
    model: binding.model,
    predManifest: binding.manifest,
    predictions: binding.predictions,
    modelDigest: binding.model ? binding.model.digest : null,
    modelPath: binding.model ? binding.model.path : null,
    familyIds,
    objectIds: results.map((r) => r.objectId),
    results,
  };
  fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
  fs.appendFileSync(ledgerFile, `${JSON.stringify(entry)}\n`, 'utf8');

  return finish(exitCode, {
    ...baseReport,
    runId,
    evaluation,
    model: binding.model,
    predManifest: binding.manifest,
    predictions: binding.predictions,
    verdict,
    ...(verdictNote ? { verdictNote } : {}),
    ledger: { file: path.relative(ROOT, ledgerFile).split(path.sep).join('/'), appended: true },
    results,
  });
}

// ------------------------------------------------------------------ CLI

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(USAGE);
    process.exit(0);
  }
  if (opts.unknown.length > 0 || !opts.dataset || !opts.plan) {
    for (const item of opts.unknown) console.error(`无法识别的参数：${item}`);
    if (!opts.dataset) console.error('缺少 --dataset');
    if (!opts.plan) console.error('缺少 --plan');
    console.error(USAGE);
    process.exit(HOLDOUT_EXIT.usage);
  }
  // 报告路径：必须先于任何输入读取校验（缺省/指向仓库 out//已存在/父目录缺失 → exit 2，不读不写）。
  const reportTarget = resolveExplicitReportFile(opts.report);
  if (!reportTarget.ok) {
    console.error(`${reportTarget.code}：${reportTarget.msg}`);
    console.error(USAGE);
    process.exit(HOLDOUT_EXIT.usage);
  }
  // 互斥：用法错误，不入报告、不碰 ledger（runHoldout 内部也守同一条）。
  if (opts.pred && opts.predManifest) {
    console.error('--pred 与 --pred-manifest 互斥：单对象用 --pred，多对象必须用 --pred-manifest 逐对象绑定');
    console.error(USAGE);
    process.exit(HOLDOUT_EXIT.usage);
  }
  let rubricOverrides = null;
  if (opts.rubric) {
    try {
      rubricOverrides = readJsonFile(resolveFrom(opts.rubric));
    } catch (err) {
      console.error(`--rubric 读取失败（${readErrorReason(err)}）：系统错误详情已省略`);
      process.exit(HOLDOUT_EXIT.usage);
    }
  }
  const out = await runHoldout({
    datasetPath: opts.dataset,
    planPath: opts.plan,
    predPath: opts.pred,
    predManifestPath: opts.predManifest,
    runId: opts.runId,
    rubricOverrides,
    reportPath: opts.report,
    ledgerPath: opts.ledger,
    benchDir: opts.benchDir,
    diff: opts.diff,
  });
  if (opts.json) {
    console.log(JSON.stringify(out.report, null, 2));
  } else if (out.error) {
    console.error(`${out.error.code}：${out.error.msg}`);
    console.error(USAGE);
  } else {
    const r = out.report;
    console.log(`holdout 结论：${r.verdict}（exit ${out.exitCode}，报告 ${path.relative(ROOT, out.reportFile)}）`);
    console.log(`dataset=${r.dataset?.id ?? '-'} · plan.status=${r.plan?.status ?? '-'} · readiness=${r.readiness?.state ?? '-'}`);
    if (!opts.diff) console.log('注意：--no-diff 已跳过轮廓对账，本次结论最高只能是 partial-evaluation（exit 3），不是 blind-test-passed。');
    if (r.verdictNote) console.log(`结论说明：${r.verdictNote}`);
    if (r.pendingReasons?.length) {
      console.log('pending 原因：');
      for (const reason of r.pendingReasons) console.log(`  - ${reason}`);
    }
    if (r.blockedBy) console.log(`阻断：${JSON.stringify(r.blockedBy)}`);
    if (r.predictions?.length) {
      console.log('预测绑定：');
      for (const p of r.predictions) console.log(`  ${p.objectId} → ${p.path}（${p.digest.slice(0, 12)}…，${p.source}）`);
    }
    if (r.results?.length) {
      // --no-diff 下不得逐行孤立地写「通过」：那会被读成这条已经过了。
      const diffSkipped = r.evaluation?.diffEnabled === false;
      if (diffSkipped) console.log('逐对象（--no-diff：轮廓对账未执行，「条件达标」≠ 通过）：');
      for (const row of r.results) {
        const okText = diffSkipped ? '条件达标（轮廓未评）' : '通过';
        console.log(`  ${row.objectId}：${row.ok ? okText : `未通过（${row.reasons.join('；')}）`}`);
      }
    }
  }
  process.exit(out.exitCode);
}
