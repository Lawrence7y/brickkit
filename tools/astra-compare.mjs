#!/usr/bin/env node
/**
 * @fileoverview 四翼机甲 Astra —— A/B/C 对照评测与额度记录工具（默认只读）。
 *
 * 存在理由（缺陷背景）：
 *   `out/astra-ab` 下的 A/B 两组实验是「同一批 17 张实拍 → 两套独立还原 → 同一份六面 diff」，
 *   但结果分散在 `raw/six/report.json`、`kit/six/report.json`、`raw/check-kit.json`、
 *   `kit/check.json`、两份 `six.photos.json` 里，靠人眼看数字对照会犯三个错：
 *     1. **把视觉分说成「更像/更能拼」**：A 组视觉总分更高（0.8696 > 0.8475），但 A 组物理校验
 *        不通过（4 处穿模 + 1 批 8 件悬空 + 8 段竖直通缝）。只报一个总分就是把可拼性藏起来。
 *     2. **拿两份不一样的样本比分数**：只要某一组的照片或掩膜被换过，分数就不可比，却仍能
 *        算出一个「差 0.02」的漂亮结论。
 *     3. **把缺失的消耗当 0**：没记录的 token/额度被当成「没花钱」，于是对照结论带上虚假成本。
 *
 * 因此本文件只做四件事，且每一件都坚持「缺失即未知，不填 0」：
 *   1. **样本一致性闸门**（`consistency`）：逐照片 ID 校验各组是否真的在看同一批照片——
 *      photo ID 集合、照片字节 sha256、掩膜字节 sha256、掩膜与照片的绑定（`photoSha256`）、
 *      报告与清单的行交集、diff 模式 / 锁定滚转 / 权重指纹、报告零件数 vs 校验零件数。
 *      任一条不一致 → `ok:false` + 退出码 1，**不给出对照结论**（不一致的样本上没有结论）。
 *   2. **按照片 ID 配对**（`visual.photos`）：以 photo ID 为唯一键，逐张给出各组分数与 Δ；
 *      缺一侧或缺某一项指标时为 `null`（未知），绝不补 0、不拿均值顶替。
 *   3. **物理与视觉单列**（`physical` / `visual`）：物理只来自 `validate` 输出（errors/warnings/
 *      连通块），视觉只来自 `diff` 报告（轮廓/位置/结构/颜色）；两者不合并成一个分数。
 *      另附 `summarizeAudit`：把「零警告」区分为「审计开着且干净」与「没人证明审计开过」，
 *      避免把没开 `--seam-audit` 的运行读成「结构没问题」。
 *   4. **额度台账**（`consumption`）：只搬运显式记录（`<组>/usage.json`、`--usage A=…`、
 *      `--team-usage …`）；没有记录就是 `status:'unknown'`，`null` 而不是 0，也不做估算。
 *
 * 复用的既有能力（本文件不重新实现评分与门禁）：
 *   · `src/core/diff/attribution.js` 的 `evaluateStructuralGate`：与 `brickkit diff` 同一份结构
 *     一票否决实现（`src/core/diff.js` 只是把它再导出），这里用它按逐照片行**重算**门禁，
 *     再与报告里存下的 `structuralGate` 交叉核对。
 *   · `bench/lib/blob-hash.mjs` 的 `hashFile`：bench 口径的内容指纹（`sha1-git-blob-lf-v1`），
 *     让报告里的掩膜文件也能用 bench manifest 的复核方式再验一次。
 *
 * ── 用法 ────────────────────────────────────────────────────────────────────
 *   node tools/astra-compare.mjs                                        # 默认 out/astra-ab 的 A=raw / B=kit
 *   node tools/astra-compare.mjs --groups A=raw,B=kit,C=third            # 可选第三组
 *   node tools/astra-compare.mjs --json                                 # 只吐 JSON（给其它脚本消费）
 *   node tools/astra-compare.mjs --out out/astra-ab/compare.json        # 另存 JSON（拒绝覆盖任何输入）
 *   node tools/astra-compare.mjs --revalidate                           # 现场重跑 validate（seam+motion 全开）
 *   node tools/astra-compare.mjs --no-verify-bytes                      # 省掉逐照片字节复核（约 50MB 读）
 *
 * 退出码：0 = 样本一致、对照已生成（结论可以是「A 视觉更高但物理不过」，那仍是成功产出）；
 *         1 = 样本不一致（不同掩膜 / 不同照片 / 不同 diff 口径 / 报告与校验不是同一版模型），
 *             对照被拒绝，`consistency.issues` 给出每一条证据；
 *         2 = 用法或输入错误（参数不合法、目录读不出、必需的报告或清单不存在）。
 *
 * 只读承诺：不给 `--out` 就绝不写盘；`--out` 拒绝指向任何输入文件。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

// 复用 bench 口径的内容指纹；复用 diff 的结构一票否决门禁与锁定权重（与 CLI / bench 同一份常量）
import { hashFile } from '../bench/lib/blob-hash.mjs';
import { evaluateStructuralGate } from '../src/core/diff/attribution.js';
import { JOINT_W } from '../src/core/diff/metrics.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '..');

export const SCHEMA = 'astra-compare/1';
export const EXIT = { OK: 0, INCONSISTENT: 1, USAGE: 2 };
export const DEFAULT_ROOT = 'out/astra-ab';
export const MAX_GROUPS = 3;
export const GROUP_IDS = ['A', 'B', 'C'];

/** 每组输入文件的候选相对路径（第一个存在且形态合法的胜出）。 */
export const REPORT_CANDIDATES = ['six/report.json', 'report.json'];
export const PHOTOS_CANDIDATES = ['six.photos.json', 'photos.json'];
export const CHECK_CANDIDATES = [
  'six/check.json', 'check.json', 'check-kit.json',
  'raw/check-kit.json', 'raw/check.json', 'raw/validation.json', 'validate.json', 'validation.json',
];
export const MODEL_CANDIDATES = ['model.brick.json', 'six/model.brick.json'];
export const USAGE_CANDIDATES = ['usage.json', 'cost.json'];

/** AGENTS.md 结构审计的 6 个 code（4 个 seam 类 + 2 个 error）。 */
export const AUDIT_CODES = [
  'seam-disconnected', 'vertical-through-seam', 'cantilever-single-stud', 'stud-intrusion',
  'hinge-overconstrained', 'mech-collision',
];
/** `--seam-audit` 控制的那 4 个 code：只要出现任意一条，就能证明那次 validate 确实开了闸门。 */
export const SEAM_CODES = AUDIT_CODES.slice(0, 4);

/** 逐照片对比的视觉指标。`headline` 才进文字表格；`internalEdgeSim` 只是旁挂诊断。 */
export const VISUAL_METRICS = [
  { key: 'score', label: '总分', headline: true },
  { key: 'silhouetteIoU', label: '轮廓IoU', headline: true },
  { key: 'positionSim', label: '位置相似', headline: false },
  { key: 'peripheralIoU', label: '外围重合', headline: true },
  { key: 'structureSim', label: '结构相似', headline: true },
  { key: 'colorSim', label: '颜色相似', headline: true },
  { key: 'internalEdgeSim', label: '砖缝纹理', headline: false, diagnostic: true },
];

export const USAGE_TEXT = `四翼机甲 Astra · A/B/C 对照评测与额度记录（只读）

用法:
  node tools/astra-compare.mjs [选项]

选项:
  --root <dir>            实验根目录（默认 ${DEFAULT_ROOT}）
  --groups <spec>         分组，逗号分隔 2~3 项；每项 <id>=<组目录>，省略 id 时按 A,B,C 顺延
                          （默认 A=raw,B=kit；可选第三组写作 A=raw,B=kit,C=third）
  --photo-dir <dir>       照片与掩膜所在目录（相对 root；默认 photos）
  --report <id>=<path>    覆盖某组的 diff 报告路径（相对该组目录）
  --photos <id>=<path>    覆盖某组的照片清单路径（相对该组目录）
  --check <id>=<path>     覆盖某组的 validate 输出路径（相对该组目录）
  --model <id>=<path>     覆盖某组的模型路径（只有 --revalidate 用）
  --usage <id>=<path>     某组的额度记录（缺省时找 <组>/usage.json、<组>/cost.json）
  --team-usage <path>     Team 级额度记录（缺省时找 <root>/usage.json）
  --revalidate            现场重跑 validate（seamAudit + motionAudit 全开）并与存档交叉核对
  --no-verify-bytes       跳过逐照片/掩膜字节 sha256 复核（默认开启）
  --out <file>            另存 JSON 报告（拒绝覆盖任何输入文件）
  --json                  只输出 JSON
  --pretty                输出缩进 JSON（配合 --json / --out 更有用）
  --help                  显示本帮助

退出码: 0 = 样本一致且对照已生成；1 = 样本不一致（对照被拒绝）；2 = 用法/输入错误。
说明: 缺失的指标与缺失的消耗一律记为 null（未知），不填 0、不做估算。
`;

/* ────────────────────────────── 参数 ────────────────────────────── */

function splitPair(raw, flagName) {
  const s = String(raw ?? '');
  const eq = s.indexOf('=');
  if (eq <= 0 || eq === s.length - 1) {
    throw new Error(`--${flagName} 需要 <分组id>=<值> 形式，收到 ${JSON.stringify(raw)}`);
  }
  return [s.slice(0, eq).trim(), s.slice(eq + 1).trim()];
}

/** 解析 `--groups`：允许 `A=raw,B=kit`，也允许省略 id 的 `raw,kit`（按 A/B/C 顺延）。 */
export function parseGroups(raw) {
  const spec = raw == null ? 'A=raw,B=kit' : String(raw);
  const items = spec.split(',').map((s) => s.trim()).filter(Boolean);
  if (items.length < 2) throw new Error(`至少要两组才能对照，收到 ${items.length} 组（--groups ${spec}）`);
  if (items.length > MAX_GROUPS) throw new Error(`最多 ${MAX_GROUPS} 组（A/B + 可选第三组 C），收到 ${items.length} 组`);
  const groups = items.map((item, i) => {
    const eq = item.indexOf('=');
    const id = eq < 0 ? GROUP_IDS[i] : item.slice(0, eq).trim();
    const dir = eq < 0 ? item : item.slice(eq + 1).trim();
    if (!id || !dir) throw new Error(`--groups 里有空项：${JSON.stringify(item)}`);
    return { id, dir };
  });
  const seen = new Set();
  for (const g of groups) {
    if (seen.has(g.id)) throw new Error(`--groups 里分组 id 重复：${g.id}`);
    seen.add(g.id);
  }
  return groups;
}

export function parseArgs(argv = []) {
  const opts = {
    root: DEFAULT_ROOT,
    groupsRaw: null,
    groups: null,
    photoDir: null,
    overrides: { report: {}, photos: {}, check: {}, model: {}, usage: {} },
    teamUsage: null,
    revalidate: false,
    verifyBytes: true,
    out: null,
    json: false,
    pretty: false,
    help: false,
  };
  const need = (i, name) => {
    const v = argv[i];
    if (v === undefined || String(v).startsWith('--')) throw new Error(`--${name} 缺少取值`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const raw = String(argv[i]);
    if (!raw.startsWith('--')) throw new Error(`无法解析参数 ${JSON.stringify(raw)}（只接受 --name value 或 --name=value）`);
    const body = raw.slice(2);
    const eq = body.indexOf('=');
    const name = eq < 0 ? body : body.slice(0, eq);
    const inline = eq < 0 ? undefined : body.slice(eq + 1);
    const take = () => (inline !== undefined ? inline : need(++i, name));
    switch (name) {
      case 'root': opts.root = take(); break;
      case 'groups': opts.groupsRaw = take(); break;
      case 'photo-dir': opts.photoDir = take(); break;
      case 'report': { const [id, p] = splitPair(take(), 'report'); opts.overrides.report[id] = p; break; }
      case 'photos': { const [id, p] = splitPair(take(), 'photos'); opts.overrides.photos[id] = p; break; }
      case 'check': { const [id, p] = splitPair(take(), 'check'); opts.overrides.check[id] = p; break; }
      case 'model': { const [id, p] = splitPair(take(), 'model'); opts.overrides.model[id] = p; break; }
      case 'usage': { const [id, p] = splitPair(take(), 'usage'); opts.overrides.usage[id] = p; break; }
      case 'team-usage': opts.teamUsage = take(); break;
      case 'revalidate': opts.revalidate = true; break;
      case 'no-revalidate': opts.revalidate = false; break;
      case 'verify-bytes': opts.verifyBytes = true; break;
      case 'no-verify-bytes': opts.verifyBytes = false; break;
      case 'out': opts.out = take(); break;
      case 'json': opts.json = true; break;
      case 'pretty': opts.pretty = true; break;
      case 'help': case 'h': opts.help = true; break;
      default: throw new Error(`未知参数 --${name}（--help 查看用法）`);
    }
  }
  opts.groups = parseGroups(opts.groupsRaw);
  const ids = new Set(opts.groups.map((g) => g.id));
  for (const [kind, map] of Object.entries(opts.overrides)) {
    for (const id of Object.keys(map)) {
      if (!ids.has(id)) throw new Error(`--${kind} 指定的分组 ${id} 不在 --groups（${[...ids].join(',')}）里`);
    }
  }
  return opts;
}

/* ────────────────────────── 读盘与形态判定 ────────────────────────── */

const toPosix = (p) => String(p).split(path.sep).join('/');
const relOf = (root, abs) => {
  const rel = path.relative(root, abs);
  return rel === '' ? '.' : toPosix(rel.startsWith('..') ? path.basename(abs) : rel);
};

/** 读 JSON；失败返回 null，由调用方决定「缺失」还是「坏文件」。 */
export function readJSON(abs) {
  try { return JSON.parse(fs.readFileSync(abs, 'utf8')); } catch { return null; }
}

/**
 * 形态判定：是不是一份 `brickkit validate` 输出。
 * 这条判断很重要——`out/astra-ab/raw/check.json` 是任务方自写的 python 检查结果
 * （键是 start/end/count/overlap/…），它看起来「像校验」，但既没有 `ok` 也没有 errors/warnings，
 * 混进来就会把「python 自检通过」冒充成「brickkit validate 通过」。
 */
export function isValidateResult(value) {
  return Boolean(value) && typeof value === 'object' && typeof value.ok === 'boolean' && Array.isArray(value.errors);
}

/** 形态判定：是不是一份 `brickkit diff` 报告（至少要有 photos[] 与 overall）。 */
export function isDiffReport(value) {
  return Boolean(value) && typeof value === 'object' && Array.isArray(value.photos) && Boolean(value.overall) && typeof value.overall === 'object';
}

/** 形态判定：是不是一份照片清单（带 photos[]，每项有 id）。 */
export function isPhotosManifest(value) {
  return Boolean(value) && typeof value === 'object' && Array.isArray(value.photos) && value.photos.every((p) => p && typeof p.id === 'string');
}

/**
 * 在组目录里挑文件。`strict`：显式指定的路径必须命中（拼错路径却静默回退到别的文件会得到错结论）。
 */
export function pickFile(groupDir, explicitRel, candidates, predicate = null, { strict = false } = {}) {
  const tried = [];
  const list = explicitRel ? [explicitRel] : candidates;
  for (const rel of list) {
    const abs = path.resolve(groupDir, rel);
    if (!fs.existsSync(abs)) { tried.push({ path: rel, status: 'missing' }); continue; }
    const value = readJSON(abs);
    if (value === null) { tried.push({ path: rel, status: 'unparsable' }); continue; }
    if (predicate && !predicate(value)) { tried.push({ path: rel, status: 'wrong-shape' }); continue; }
    return { path: abs, rel: toPosix(rel), value, tried, explicit: Boolean(explicitRel) };
  }
  return { path: null, rel: null, value: null, tried, explicit: Boolean(explicitRel), explicitMiss: Boolean(strict && explicitRel) };
}

/* ────────────────────────────── 加载 ────────────────────────────── */

/**
 * 载入一组实验。缺失的输入只记入 `loadIssues`，不抛错——由 `run` / `compareRuns` 统一判定
 * 「缺这个文件还能不能比」：缺报告或清单不能比（退出码 2），缺校验只能把物理列写成未知。
 */
export function loadGroup({ root, id, dir, overrides = {} }) {
  const groupDir = path.resolve(root, dir);
  if (!fs.existsSync(groupDir)) {
    return { id, dir, groupDir, absPaths: {}, paths: {}, loadIssues: [{ code: 'group-dir-missing', severity: 'error', msg: `分组目录不存在：${dir}` }] };
  }
  // 覆盖项按分组 id 取：`--report A=raw/six/report.json` 只影响 A 组
  const override = (kind) => overrides?.[kind]?.[id] ?? null;
  const report = pickFile(groupDir, override('report'), REPORT_CANDIDATES, isDiffReport);
  const photos = pickFile(groupDir, override('photos'), PHOTOS_CANDIDATES, isPhotosManifest);
  const check = pickFile(groupDir, override('check'), CHECK_CANDIDATES, isValidateResult, { strict: true });
  const model = pickFile(groupDir, override('model'), MODEL_CANDIDATES);
  const loadIssues = [];
  if (!report.value) loadIssues.push({ code: 'report-missing', severity: 'error', msg: `找不到可用的 diff 报告（试过 ${report.tried.map((t) => `${t.path}:${t.status}`).join('、')}）` });
  if (!photos.value) loadIssues.push({ code: 'photos-missing', severity: 'error', msg: `找不到可用的照片清单（试过 ${photos.tried.map((t) => `${t.path}:${t.status}`).join('、')}）` });
  if (!check.value) loadIssues.push({ code: 'check-missing', severity: 'warning', msg: `找不到 brickkit validate 输出（试过 ${check.tried.map((t) => `${t.path}:${t.status}`).join('、')}）：物理列只能是未知` });
  if (check.explicitMiss) loadIssues.push({ code: 'check-override-miss', severity: 'error', msg: `--check ${id}=… 指定的文件不是合法的 validate 输出` });
  const skippedChecks = check.tried.filter((t) => t.status === 'wrong-shape').map((t) => t.path);
  return {
    id,
    dir,
    groupDir,
    absPaths: {
      report: report.value ? report.path : null,
      photos: photos.value ? photos.path : null,
      check: check.value ? check.path : null,
      model: model.value ? model.path : null,
    },
    paths: {
      report: report.value ? relOf(root, report.path) : null,
      photos: photos.value ? relOf(root, photos.path) : null,
      check: check.value ? relOf(root, check.path) : null,
      model: model.value ? relOf(root, model.path) : null,
    },
    report: report.value,
    manifest: photos.value,
    check: check.value,
    model: model.value,
    front: typeof model.value?.meta?.front === 'string' ? model.value.meta.front : null,
    modelSummary: report.value?.provenance?.model?.summary ?? null,
    skippedChecks,
    loadIssues,
  };
}

/* ──────────────────────── 物理：validate 摘要 ──────────────────────── */

export function countCodes(list) {
  const out = {};
  for (const item of Array.isArray(list) ? list : []) {
    const code = item && typeof item.code === 'string' ? item.code : 'unknown';
    out[code] = (out[code] || 0) + 1;
  }
  return out;
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** 把一份 validate 输出压成可对照的摘要；`stats` 缺失时为 null（未知），不补 0。 */
export function summarizeValidate(value) {
  const errors = Array.isArray(value?.errors) ? value.errors : [];
  const warnings = Array.isArray(value?.warnings) ? value.warnings : [];
  const s = value?.stats && typeof value.stats === 'object' ? value.stats : null;
  const numOf = (k) => (s && typeof s[k] === 'number' ? s[k] : null);
  return {
    ok: value?.ok === true,
    errors: { count: errors.length, byCode: countCodes(errors), items: errors },
    warnings: { count: warnings.length, byCode: countCodes(warnings), items: warnings },
    stats: s ? {
      parts: numOf('parts'),
      steps: numOf('steps'),
      mechanisms: numOf('mechanisms'),
      confirmed: numOf('confirmed'),
      inferred: numOf('inferred'),
      uncertain: numOf('uncertain'),
      connectedComponents: numOf('connectedComponents'),
      largestComponentRatio: numOf('largestComponentRatio'),
    } : null,
  };
}

/**
 * 审计证据分级（本工具最容易被误读的一处，所以单列函数并逐条写清语义）：
 *   · `revalidated`：本次现场 `--revalidate` 用 `seamAudit + motionAudit` 全开重跑过，0 就是真 0。
 *   · `recorded`   ：存档里出现过该类 code（≥1 条）→ 证明那次运行确实开了闸门，
 *                    此时「同类其它 code 为 0」才算「查过且干净」。
 *   · `unobserved` ：既没重跑、存档里也没出现过该类 code → **不知道查没查**，计为 null（未知）。
 *                    这就是为什么 B 组存档 `warnings: []` 不能被直接读成「结构没问题」。
 *   · `not-applicable`：铰链审计只对写了 `mechanisms[]` 的模型有意义（A 组 mechanisms=0）。
 *
 * `hinge-overconstrained` 是 error 且不受旗标控制（只要写了 mechanisms 就判定），
 * 所以「有铰链且没有该 error」本身就是一条已验证的结论（`recorded-clean`），可以记 0。
 * `mech-collision` 只在 `--motion-audit` 下产生，存档没报只能算未知。
 */
export function summarizeAudit({ recorded, fresh = null, mechanisms = null }) {
  const recErrors = recorded?.errors?.byCode ?? {};
  const recWarnings = recorded?.warnings?.byCode ?? {};
  const rec = (code) => (recErrors[code] || 0) + (recWarnings[code] || 0);
  const freshCodes = fresh ? countCodes([...(fresh.errors?.items ?? []), ...(fresh.warnings?.items ?? [])]) : null;
  const mechs = typeof mechanisms === 'number' ? mechanisms : null;

  const seamObserved = SEAM_CODES.some((code) => rec(code) > 0);
  const seamAudit = fresh ? 'revalidated' : (seamObserved ? 'recorded' : 'unobserved');
  const motionAudit = fresh ? 'revalidated' : (rec('mech-collision') > 0 ? 'recorded' : 'unobserved');

  const codes = {};
  for (const code of AUDIT_CODES) {
    if (fresh) { codes[code] = { count: freshCodes[code] || 0, evidence: 'revalidated' }; continue; }
    if (SEAM_CODES.includes(code)) {
      const n = rec(code);
      codes[code] = n > 0
        ? { count: n, evidence: 'recorded' }
        : (seamObserved ? { count: 0, evidence: 'recorded' } : { count: null, evidence: 'unobserved' });
      continue;
    }
    if (code === 'hinge-overconstrained') {
      if (mechs === 0) { codes[code] = { count: null, evidence: 'not-applicable' }; continue; }
      const n = rec(code);
      if (mechs === null) { codes[code] = n > 0 ? { count: n, evidence: 'recorded' } : { count: null, evidence: 'unobserved' }; continue; }
      codes[code] = { count: n, evidence: n > 0 ? 'recorded' : 'recorded-clean' };
      continue;
    }
    const n = rec(code);
    codes[code] = n > 0 ? { count: n, evidence: 'recorded' } : { count: null, evidence: 'unobserved' };
  }
  const unknown = AUDIT_CODES.filter((c) => codes[c].count === null);
  return {
    seamAudit,
    motionAudit,
    hingeAudit: fresh ? 'revalidated'
      : mechs === 0 ? 'not-applicable'
        : mechs === null ? 'unobserved'
          : (rec('hinge-overconstrained') > 0 ? 'recorded' : 'recorded-clean'),
    codes,
    unknownCodes: unknown,
    note: unknown.length
      ? `以下审计项本次没有证据（既未 --revalidate，存档里也没出现过该类 code）：${unknown.join('、')}；按未知处理，不得读成 0。`
      : '全部 6 个审计 code 都有证据（现场重跑，或存档中已出现同类 code 证明闸门打开）。',
  };
}

/* ──────────────────────── 视觉：报告摘要 ──────────────────────── */

/** 一组 diff 报告的可对照摘要；门禁用 `evaluateStructuralGate` 按逐照片行重算并交叉核对。 */
export function summarizeVisual(group) {
  const report = group.report ?? {};
  const rows = Array.isArray(report.photos) ? report.photos : [];
  const gate = evaluateStructuralGate(rows);
  const stored = report.structuralGate && typeof report.structuralGate === 'object' ? report.structuralGate : null;
  const overall = report.overall && typeof report.overall === 'object' ? report.overall : {};
  const scored = rows.filter((r) => num(r.score) !== null);
  const meanScore = scored.length ? scored.reduce((a, r) => a + r.score, 0) / scored.length : null;
  const degraded = rows.filter((r) => r.degraded === true).map((r) => String(r.id));
  const prov = report.provenance ?? {};
  return {
    source: group.paths?.report ?? null,
    mode: report.mode ?? null,
    lockedRoll: report.lockedRoll ?? null,
    weightsHash: prov.weights?.hash ?? null,
    weights: prov.weights ?? null,
    manifestHash: prov.photosManifest?.hash ?? null,
    modelHash: prov.model?.hash ?? null,
    partCount: num(prov.model?.summary?.partCount),
    distinctPartNos: num(prov.model?.summary?.distinctPartNos),
    distinctColors: num(prov.model?.summary?.distinctColors),
    distinctSteps: num(prov.model?.summary?.distinctSteps),
    modelName: prov.model?.summary?.name ?? null,
    overall: {
      score: num(overall.score),
      meanIoU: num(overall.meanIoU),
      meanPositionSim: num(overall.meanPositionSim),
      meanPeripheralIoU: num(overall.meanPeripheralIoU),
      meanStructureSim: num(overall.meanStructureSim),
      meanColorSim: num(overall.meanColorSim),
      meanInternalEdgeSim: num(overall.meanInternalEdgeSim),
      minPhotoScore: num(overall.minPhotoScore),
      structuralGatePassed: typeof overall.structuralGatePassed === 'boolean' ? overall.structuralGatePassed : null,
    },
    gate: {
      passed: gate.passed === true,
      minPhotoScore: num(gate.minPhotoScore),
      failedViews: gate.failedViews ?? [],
      noWholeModelView: gate.noWholeModelView === true,
    },
    storedGate: stored ? { passed: stored.passed === true, minPhotoScore: num(stored.minPhotoScore) } : null,
    gateAgree: stored
      ? (stored.passed === gate.passed
        && (num(stored.minPhotoScore) === null || num(stored.minPhotoScore) === num(gate.minPhotoScore)))
      : null,
    meanScore,
    // 只有「没有降级行」时，逐照片算术平均才应等于报告 overall.score（降级行按 0.3 权重入均值）
    overallMeanAgree: (scored.length && meanScore !== null && num(overall.score) !== null && degraded.length === 0)
      ? Math.abs(meanScore - overall.score) <= 1e-6
      : null,
    degraded,
    skipped: Array.isArray(report.skipped)
      ? report.skipped.map((s) => (typeof s === 'string' ? s : s?.id ?? null)).filter((v) => v !== null)
      : null,
    photos: rows.map((r) => ({
      id: String(r.id),
      kind: r.kind ?? null,
      azimuth: num(r.azimuth),
      elevation: num(r.elevation),
      roll: num(r.roll),
      maskPath: r.maskPath ?? null,
      degraded: r.degraded === true,
      metrics: Object.fromEntries(VISUAL_METRICS.map((m) => [m.key, num(r[m.key])])),
    })),
  };
}

/* ──────────────────────── 额度（缺失即未知） ──────────────────────── */

const USAGE_NUMERIC = ['tokens', 'inputTokens', 'outputTokens', 'cost', 'wallMinutes', 'teamSharePct'];

export function normalizeUsage(record) {
  const out = {};
  for (const key of USAGE_NUMERIC) out[key] = num(record?.[key]);
  out.currency = typeof record?.currency === 'string' ? record.currency : null;
  out.note = typeof record?.note === 'string' ? record.note : null;
  out.missingFields = USAGE_NUMERIC.filter((k) => out[k] === null);
  return out;
}

/** 读一组额度记录。没有文件 → `status:'unknown'`；有文件但缺字段 → 该字段 null。 */
export function loadUsage(baseDir, explicitRel, candidates = USAGE_CANDIDATES) {
  const tried = [];
  const list = explicitRel ? [explicitRel] : candidates;
  for (const rel of list) {
    const abs = path.resolve(baseDir, rel);
    if (!fs.existsSync(abs)) { tried.push({ path: rel, status: 'missing' }); continue; }
    const value = readJSON(abs);
    if (!value || typeof value !== 'object') { tried.push({ path: rel, status: 'unparsable' }); continue; }
    return { status: 'recorded', source: toPosix(rel), record: normalizeUsage(value), raw: value, tried };
  }
  return {
    status: 'unknown',
    source: null,
    record: null,
    reason: '没有找到额度记录文件；未知不按 0 计，也不做估算',
    tried,
  };
}

/** Team 级记录：允许 `{team:{totalPct,amortizedPct}}`，也允许直接给 `{totalPct,amortizedPct}`。 */
export function loadTeamUsage(root, explicitRel = null) {
  const base = loadUsage(root, explicitRel, ['usage.json', 'team-usage.json']);
  if (base.status !== 'recorded') return base;
  const src = base.raw.team && typeof base.raw.team === 'object' ? base.raw.team : base.raw;
  const record = {
    teamTotalPct: num(src.teamTotalPct ?? src.totalPct),
    amortizedPct: num(src.amortizedPct),
    source: typeof src.source === 'string' ? src.source : null,
    note: typeof src.note === 'string' ? src.note : null,
    sharedOverhead: src.sharedOverhead !== false,
    independentMeasurement: src.independentMeasurement === true,
  };
  if (record.teamTotalPct === null && record.amortizedPct === null) {
    return { status: 'unknown', source: null, record: null, reason: `${base.source} 里没有 Team 级额度字段（totalPct / amortizedPct）`, tried: base.tried };
  }
  return { status: 'recorded', source: base.source, record, tried: base.tried };
}

/* ────────────────────────── 一致性闸门 ────────────────────────── */

const sha256OfFile = (abs) => crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');

/**
 * 逐照片比对各组对「同一张照片」的声明与文件字节。
 * 这里的每一条 error code 都对应一种「分数不可比」的具体情形，命中即拒绝出结论。
 */
export function checkSampleConsistency(groups, { photoDirAbs, verifyBytes = true, root = process.cwd() } = {}) {
  const issues = [];
  const add = (code, severity, msg, extra = {}) => issues.push({ code, severity, msg, ...extra });
  const usable = groups.filter((g) => g.manifest && Array.isArray(g.manifest.photos));

  // 0) 载入阶段的问题一并进闸门（缺报告/清单已是 error；缺校验只是 warning）
  for (const g of groups) {
    for (const issue of g.loadIssues ?? []) add(issue.code, issue.severity ?? 'error', `${g.id}: ${issue.msg}`, { group: g.id });
  }

  const idsByGroup = new Map(usable.map((g) => [g.id, new Set(g.manifest.photos.map((p) => String(p.id)))]));
  const allIds = [...new Set([...idsByGroup.values()].flatMap((s) => [...s]))].sort();

  // 1) photo ID 集合必须完全一致
  for (const g of usable) {
    const mine = idsByGroup.get(g.id);
    const missing = allIds.filter((id) => !mine.has(id));
    if (missing.length) add('photo-set-mismatch', 'error', `分组 ${g.id} 的照片 ID 集合与其它组不一致：缺 ${missing.join('、')}`, { group: g.id, photoIds: missing });
  }

  // 2) 逐照片：照片字节指纹 / 掩膜指纹 / 掩膜-照片绑定 / 掩膜是否已复核 / 磁盘字节复核
  const photos = [];
  for (const id of allIds) {
    const entry = { id, kind: null, file: null, photoSha256: null, maskSha256: null, maskFile: null, perGroup: {}, files: {} };
    const photoShas = new Map();
    const maskShas = new Map();
    for (const g of usable) {
      const p = g.manifest.photos.find((x) => String(x.id) === id);
      if (!p) continue;
      const mask = p.foregroundMask && typeof p.foregroundMask === 'object' ? p.foregroundMask : {};
      const photoSha = typeof p.sha256 === 'string' ? p.sha256 : null;
      const maskSha = typeof mask.sha256 === 'string' ? mask.sha256 : null;
      entry.kind = entry.kind ?? p.kind ?? null;
      entry.file = entry.file ?? p.file ?? null;
      entry.photoSha256 = entry.photoSha256 ?? photoSha;
      entry.maskSha256 = entry.maskSha256 ?? maskSha;
      entry.maskFile = entry.maskFile ?? mask.file ?? null;
      entry.perGroup[g.id] = {
        kind: p.kind ?? null,
        azimuth: num(p.azimuth),
        elevation: num(p.elevation),
        maskMethod: mask.method ?? null,
        maskReviewed: mask.reviewed === true,
        maskFile: mask.file ?? null,
        photoSha256: photoSha,
        maskSha256: maskSha,
      };
      if (photoSha) photoShas.set(g.id, photoSha);
      if (maskSha) maskShas.set(g.id, maskSha);

      if (!maskSha) {
        add('mask-missing', 'error', `照片 ${id} 在分组 ${g.id} 里没有声明掩膜 sha256：没有掩膜的分数不可比`, { group: g.id, photoIds: [id] });
      } else if (photoSha && mask.photoSha256 !== photoSha) {
        add('mask-photo-binding', 'error', `照片 ${id} 在分组 ${g.id} 里掩膜声明的 photoSha256 与照片 sha256 不一致（掩膜可能来自另一张照片）`, { group: g.id, photoIds: [id] });
      }
      if (mask.reviewed !== true) {
        add('mask-unreviewed', 'warning', `照片 ${id} 在分组 ${g.id} 里的掩膜未标记 reviewed:true（手绘描边未经复核）`, { group: g.id, photoIds: [id] });
      }

      // 文件字节复核：清单没变但磁盘上的照片/掩膜被换过，正是「样本不一致」最难发现的一种
      if (verifyBytes && photoDirAbs) {
        const fp = { photo: null, mask: null };
        const photoAbs = p.file ? path.resolve(photoDirAbs, p.file) : null;
        const maskAbs = mask.file ? path.resolve(photoDirAbs, mask.file) : null;
        if (photoAbs && fs.existsSync(photoAbs)) {
          const actual = sha256OfFile(photoAbs);
          fp.photo = { path: relOf(root, photoAbs), actual, matches: photoSha ? actual === photoSha : null };
          if (photoSha && actual !== photoSha) {
            add('photo-bytes-drift', 'error', `照片 ${id} 的磁盘字节与清单声明的 sha256 不符（磁盘上更可能是被换过的那张）`, { group: g.id, photoIds: [id], path: fp.photo.path });
          }
        } else if (photoAbs) {
          add('photo-file-missing', 'error', `照片 ${id} 的文件不存在：${relOf(root, photoAbs)}`, { group: g.id, photoIds: [id] });
        }
        if (maskAbs && fs.existsSync(maskAbs)) {
          const actual = sha256OfFile(maskAbs);
          fp.mask = { path: relOf(root, maskAbs), actual, verificationBlob: null, matches: maskSha ? actual === maskSha : null };
          if (maskSha && actual !== maskSha) {
            add('mask-bytes-drift', 'error', `照片 ${id} 的掩膜文件字节与清单声明的 sha256 不符：两组即使声明一致，实际量到的也不是同一份掩膜`, { group: g.id, photoIds: [id], path: fp.mask.path });
          }
          // 复用 bench 的 git-blob 口径，便于用 bench manifest 的复核方式再验一次
          try { fp.mask.verificationBlob = hashFile(root, relOf(root, maskAbs)).blob; } catch { fp.mask.verificationBlob = null; }
        } else if (maskAbs) {
          add('mask-file-missing', 'error', `照片 ${id} 的掩膜文件不存在：${relOf(root, maskAbs)}`, { group: g.id, photoIds: [id] });
        }
        entry.files[g.id] = fp;
      }
    }
    if (new Set([...photoShas.values()]).size > 1) {
      add('photo-bytes-mismatch', 'error', `照片 ${id} 在各组清单里的 sha256 不同：这不是同一份样本`, { photoIds: [id], observed: [...new Set(photoShas.values())] });
    }
    if (new Set([...maskShas.values()]).size > 1) {
      add('mask-mismatch', 'error', `照片 ${id} 在各组清单里的掩膜 sha256 不同：掩膜不同则分数不可比`, { photoIds: [id], observed: [...new Set(maskShas.values())] });
    }
    photos.push(entry);
  }

  // 3) 报告里的照片行必须与清单一致（多出来的行 / 漏掉的行都会让「逐照片配对」失真）
  for (const g of groups) {
    const rows = Array.isArray(g.report?.photos) ? g.report.photos : null;
    if (!rows) continue;
    const rowIds = new Set(rows.map((r) => String(r.id)));
    const manIds = new Set((g.manifest?.photos ?? []).map((p) => String(p.id)));
    const extra = [...rowIds].filter((id) => !manIds.has(id));
    const missing = [...manIds].filter((id) => !rowIds.has(id));
    if (extra.length) add('report-row-not-declared', 'error', `分组 ${g.id} 的报告里有清单未声明的照片行：${extra.join('、')}`, { group: g.id, photoIds: extra });
    if (missing.length) add('report-row-missing', 'error', `分组 ${g.id} 的报告漏掉了清单里的照片：${missing.join('、')}`, { group: g.id, photoIds: missing });
  }

  // 4) diff 口径必须一致（模式 / 锁定滚转 / 权重指纹 / 清单照片数），否则「同一把尺子」不成立
  const cmpField = (code, label, pick) => {
    const seen = new Map();
    for (const g of groups) {
      const v = pick(g);
      if (v === null || v === undefined) continue;
      const k = String(v);
      if (!seen.has(k)) seen.set(k, []);
      seen.get(k).push(g.id);
    }
    if (seen.size > 1) {
      add(code, 'error', `各组 diff ${label}不一致：${[...seen.entries()].map(([v, ids]) => `${ids.join('/')}=${v}`).join('，')}；口径不同时分数不可比`, { groups: [...seen.values()].flat() });
    }
  };
  cmpField('report-mode-mismatch', '模式(mode)', (g) => g.report?.mode ?? null);
  cmpField('roll-mismatch', '锁定滚转(lockedRoll)', (g) => g.report?.lockedRoll ?? null);
  cmpField('weights-mismatch', '权重指纹', (g) => g.report?.provenance?.weights?.hash ?? null);
  cmpField('photos-manifest-count-mismatch', '清单照片数', (g) => g.report?.provenance?.photosManifest?.photoCount ?? null);

  // 4b) 权重是否就是被锁定的 JOINT_W（与 bench 的 config.jointW 同一口径）：不是 error，但必须留痕
  for (const g of groups) {
    const w = g.report?.provenance?.weights;
    if (!w || typeof w !== 'object') continue;
    const known = Object.keys(JOINT_W).filter((k) => typeof w[k] === 'number' && Number.isFinite(w[k]));
    if (!known.length) continue;   // 报告里没写数值权重 → 无法判定，不当作「已对齐」也不当作「不一致」
    const diff = known.filter((k) => Math.abs(w[k] - JOINT_W[k]) > 1e-12);
    if (diff.length) {
      add('weights-not-joint', 'warning',
        `分组 ${g.id} 的 diff 权重与锁定的 JOINT_W 不同（${diff.map((k) => `${k}: ${w[k]} ≠ ${JOINT_W[k]}`).join('，')}）：组间仍可能可比，但不能与其它基线直接比分数`,
        { group: g.id });
    }
  }

  // 5) 报告与校验必须是同一个模型（否则「视觉分」和「物理结论」描述的不是同一件东西）
  for (const g of groups) {
    const reportParts = num(g.report?.provenance?.model?.summary?.partCount);
    const checkParts = num(g.check?.stats?.parts);
    if (reportParts !== null && checkParts !== null && reportParts !== checkParts) {
      add('model-version-mismatch', 'error', `分组 ${g.id} 的 diff 报告（${reportParts} 件）与 validate 输出（${checkParts} 件）不是同一版模型，物理与视觉不能并列`, { group: g.id });
    }
  }

  // 6) 方位角在组间不一致：不是错误（各组「正面」定义不同），但必须写进结论脚注
  for (let i = 0; i < usable.length; i++) {
    for (let j = i + 1; j < usable.length; j++) {
      const a = usable[i].id;
      const b = usable[j].id;
      const shifted = [];
      const ds = new Set();
      for (const entry of photos) {
        const va = entry.perGroup[a]?.azimuth;
        const vb = entry.perGroup[b]?.azimuth;
        if (va === null || va === undefined || vb === null || vb === undefined) continue;
        if (va !== vb) { shifted.push(entry.id); ds.add(((vb - va) % 360 + 360) % 360); }
      }
      if (shifted.length) {
        const shiftText = [...ds].map((d) => `${a}→${b} 相差 ${d}°`).join('，');
        const fa = usable[i].front;
        const fb = usable[j].front;
        const frontText = fa && fb ? `（${a} front=${fa}，${b} front=${fb}：坐标系朝向不同）` : '';
        add('pose-azimuth-differs', 'warning',
          `${shifted.length} 张照片的声明方位角在 ${a} 与 ${b} 间整体不一致（${shiftText}）${frontText}：逐照片分数仍可比，但姿态标注不共享`,
          { groups: [a, b], photoIds: shifted });
      }
    }
  }

  const errors = issues.filter((i) => i.severity === 'error');
  const warnings = issues.filter((i) => i.severity === 'warning');
  return {
    ok: errors.length === 0,
    photoCount: allIds.length,
    photoIds: allIds,
    verifiedBytes: verifyBytes,
    photoDir: photoDirAbs ? relOf(root, photoDirAbs) : null,
    checked: [
      'photo-id-set', 'photo-bytes-sha256', 'mask-bytes-sha256', 'mask-photo-binding',
      'report-row-set', 'diff-mode', 'locked-roll', 'weights-hash', 'weights-joint', 'model-partcount',
    ],
    photos,
    issues,
    errorCount: errors.length,
    warningCount: warnings.length,
  };
}

/* ────────────────────────── 对照汇总 ────────────────────────── */

const round = (v, n = 6) => (v === null || v === undefined || !Number.isFinite(v) ? null : +v.toFixed(n));
const deltaOf = (hi, lo) => (hi === null || lo === null ? null : round(hi - lo));

/** 逐指标算所有两两 Δ，键名 `<高id>_minus_<低id>`；任一侧缺值即 null。 */
function pairwiseMetrics(valuesById, ids, pick) {
  const out = {};
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) {
      out[`${ids[j]}_minus_${ids[i]}`] = deltaOf(pick(valuesById[ids[j]]), pick(valuesById[ids[i]]));
    }
  }
  return out;
}

/**
 * 两张两张地统计「逐照片胜/负/平 + 单张最大幅值 + 均值」。
 * 存在的理由：均值差 0.0008 可能全部来自一张照片，也可能来自六张一致的小幅领先——
 * 只看均值分不出这两种情况，而它们的可信度完全不同。这里只给分布，不给优劣结论。
 */
function pairwiseScoreSpread(pairedPhotos, ids) {
  const out = {};
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) {
      const lo = ids[i], hi = ids[j];
      let wins = 0, losses = 0, ties = 0, maxAbs = null, sum = 0, counted = 0;
      for (const row of pairedPhotos) {
        const a = row.perGroup[lo]?.metrics?.score ?? null;
        const b = row.perGroup[hi]?.metrics?.score ?? null;
        if (a === null || b === null) continue;
        counted += 1;
        const d = b - a;
        sum += d;
        if (Math.abs(d) <= 1e-9) ties += 1;
        else if (d > 0) wins += 1;
        else losses += 1;
        if (maxAbs === null || Math.abs(d) > Math.abs(maxAbs)) maxAbs = d;
      }
      out[`${hi}_minus_${lo}`] = {
        comparedPhotos: counted,
        higherGroup: hi,
        lowerGroup: lo,
        higherWinsPhotos: wins,
        lowerWinsPhotos: losses,
        ties,
        netPhotos: wins - losses,
        maxAbsPhotoDelta: round(maxAbs),
        meanPhotoDelta: counted ? round(sum / counted) : null,
        // 均值优势落在一张照片上的情形：单张最大幅值远大于均值差时不能读作稳定优势
        concentration: (counted && maxAbs !== null && Math.abs(sum / counted) > 0)
          ? round(Math.abs(maxAbs / (sum / counted)), 2)
          : null,
      };
    }
  }
  return out;
}

/**
 * 生成完整对照报告。`groups` 为 `loadGroup` 的产物（可带 `freshCheck`）。
 * 一致性不过 → `visual` / `physical` 仍给出各自原始摘要，但 `verdict.ok=false` 且
 * `verdict.statement` 明说「已拒绝」：**不在不一致的样本上下结论**。
 */
export function compareRuns(groups, opts = {}) {
  const root = path.resolve(opts.root ?? DEFAULT_ROOT);
  const photoDirAbs = opts.photoDirAbs ?? path.resolve(root, opts.photoDir ?? 'photos');
  const consistency = checkSampleConsistency(groups, { photoDirAbs, verifyBytes: opts.verifyBytes !== false, root });

  const ids = groups.map((g) => g.id);
  const visual = {};
  const physical = {};
  for (const g of groups) {
    const recorded = g.check ? summarizeValidate(g.check) : null;
    const fresh = g.freshCheck ? summarizeValidate(g.freshCheck) : null;
    visual[g.id] = summarizeVisual(g);
    physical[g.id] = {
      source: g.paths?.check ?? null,
      revalidated: Boolean(g.freshCheck),
      recorded,
      fresh,
      agreement: recorded && fresh
        ? ((recorded.ok === fresh.ok
          && recorded.errors.count === fresh.errors.count
          && recorded.warnings.count === fresh.warnings.count) ? 'match' : 'mismatch')
        : 'not-run',
      audit: summarizeAudit({
        recorded: recorded ?? { errors: { byCode: {} }, warnings: { byCode: {} } },
        fresh,
        mechanisms: recorded?.stats?.mechanisms ?? fresh?.stats?.mechanisms ?? null,
      }),
      modelSummary: g.modelSummary,
      skippedCheckFiles: g.skippedChecks ?? [],
    };
  }

  // 视觉：逐照片按 ID 配对（缺一侧即 null）
  const byId = new Map();
  for (const g of groups) {
    for (const row of visual[g.id].photos) {
      if (!byId.has(row.id)) byId.set(row.id, { id: row.id, kind: row.kind, perGroup: {} });
      const entry = byId.get(row.id);
      entry.kind = entry.kind ?? row.kind;
      entry.perGroup[g.id] = row;
    }
  }
  const pairedPhotos = [...byId.values()]
    .sort((a, b) => String(a.id).localeCompare(String(b.id)))
    .map((entry) => ({
      id: entry.id,
      kind: entry.kind,
      perGroup: entry.perGroup,
      delta: Object.fromEntries(VISUAL_METRICS.map((m) => [
        m.key,
        pairwiseMetrics(entry.perGroup, ids, (row) => (row ? row.metrics?.[m.key] ?? null : null)),
      ])),
    }));

  const ranking = ids
    .map((id) => ({ id, score: visual[id].overall.score, meanScore: visual[id].meanScore }))
    .filter((r) => r.score !== null)
    .sort((a, b) => b.score - a.score);
  const visualLeader = ranking.length ? ranking[0].id : null;

  const physicalOk = Object.fromEntries(ids.map((id) => [id, physical[id].recorded?.ok ?? physical[id].fresh?.ok ?? null]));
  const physicalFailIds = ids.filter((id) => physicalOk[id] === false);
  const physicalPassIds = ids.filter((id) => physicalOk[id] === true);

  const report = {
    schema: SCHEMA,
    tool: 'tools/astra-compare.mjs',
    generatedAt: opts.now ?? new Date().toISOString(),
    root: opts.rootLabel ?? (toPosix(path.relative(process.cwd(), root)) || '.'),
    photosDir: consistency.photoDir,
    options: {
      verifyBytes: consistency.verifiedBytes,
      revalidate: groups.some((g) => Boolean(g.freshCheck)),
      groupSpec: groups.map((g) => `${g.id}=${g.dir}`).join(','),
    },
    groups: groups.map((g) => ({
      id: g.id,
      dir: g.dir,
      name: visual[g.id].modelName ?? g.modelSummary?.name ?? null,
      front: g.front ?? null,
      partCount: visual[g.id].partCount ?? physical[g.id].recorded?.stats?.parts ?? null,
      steps: visual[g.id].distinctSteps ?? physical[g.id].recorded?.stats?.steps ?? null,
      sources: g.paths ?? {},
      loadIssues: g.loadIssues ?? [],
    })),
    consistency,
    physical,
    visual: {
      metrics: VISUAL_METRICS.map((m) => ({ key: m.key, label: m.label, headline: m.headline === true, diagnostic: m.diagnostic === true })),
      groups: visual,
      overallDelta: {
        score: pairwiseMetrics(visual, ids, (v) => v.overall.score),
        meanIoU: pairwiseMetrics(visual, ids, (v) => v.overall.meanIoU),
        meanPositionSim: pairwiseMetrics(visual, ids, (v) => v.overall.meanPositionSim),
        meanPeripheralIoU: pairwiseMetrics(visual, ids, (v) => v.overall.meanPeripheralIoU),
        meanStructureSim: pairwiseMetrics(visual, ids, (v) => v.overall.meanStructureSim),
        meanColorSim: pairwiseMetrics(visual, ids, (v) => v.overall.meanColorSim),
      },
      // 均值高低不等于优势：逐照片列出胜/负/平与单张最大幅值，避免拿一个 0.0008 的均值差当结论
      scorePairwise: pairwiseScoreSpread(pairedPhotos, ids),
      photos: pairedPhotos,
      ranking,
      visualLeader,
    },
    consumption: buildConsumption(groups, { ...opts, root }),
    verdict: {
      ok: consistency.ok,
      visualLeader,
      physicalOk,
      statement: buildStatement({ ids, visual, physical, consistency, visualLeader, physicalFailIds, physicalPassIds }),
      // 铁律：物理与视觉不合并为一个分数，也不互相替代
      rule: '物理（validate）与视觉（diff）单列：视觉分更高推不出更接近可拼，物理通过也推不出更像实拍。',
    },
    caveats: [
      '六张掩膜是手绘粗多边形（coarse-polygon），边界吸收误差会同时影响各组同一张照片的分数。',
      'diff 权重里颜色仅占 0.05：总分对配色对错几乎不敏感，配色问题必须另看 colorSim 与 color-shift 处方。',
      '17 张实拍里只有 6 张进入对照（4 侧 + 顶 + 底），其余 11 张拆解照未参与打分。',
      '未做实物试拼：validate 通过只证明静态姿态下几何/扣合/连通成立，不证明夹持力、拼装顺序与手感。',
    ],
    reproduce: buildReproduce(groups, opts),
  };
  return report;
}

function buildStatement({ ids, visual, physical, consistency, visualLeader, physicalFailIds, physicalPassIds }) {
  if (!consistency.ok) {
    return `样本不一致（${consistency.errorCount} 条 error），已拒绝给出对照结论：先让各组看到同一批照片与同一份掩膜，再谈分数差。`;
  }
  const parts = [];
  if (visualLeader) parts.push(`视觉总分最高的是 ${visualLeader}（${visual[visualLeader].overall.score.toFixed(4)}）`);
  if (physicalFailIds.length) {
    const detail = physicalFailIds.map((id) => {
      const rec = physical[id].recorded;
      if (!rec) return `${id}=物理未知`;
      const codes = Object.entries(rec.errors.byCode).map(([c, n]) => `${c}×${n}`).join('＋') || '无 error';
      return `${id} 校验不通过（${rec.errors.count} error：${codes}；${rec.warnings.count} warning）`;
    }).join('；');
    parts.push(detail);
  }
  if (physicalPassIds.length) {
    // 通过不等于干净：warnings 必须跟着一起说，否则「ok:true + 8 条通缝」会被读成「没问题」
    const detail = physicalPassIds.map((id) => {
      const rec = physical[id].recorded ?? physical[id].fresh;
      if (!rec) return `${id}=物理未知`;
      if (!rec.warnings.count) return `${id} 校验通过（0 error / 0 warning）`;
      const codes = Object.entries(rec.warnings.byCode).map(([c, n]) => `${c}×${n}`).join('＋');
      return `${id} 校验通过但留 ${rec.warnings.count} warning（${codes}）`;
    }).join('；');
    parts.push(detail);
  }
  if (visualLeader && physicalFailIds.includes(visualLeader) && physicalPassIds.length) {
    parts.push('所以「视觉分更高」与「更能拼」在这次对照里是分裂的：不得用前者代替后者');
  } else if (visualLeader && physicalPassIds.includes(visualLeader)) {
    const leadWarn = physical[visualLeader].recorded?.warnings?.count ?? null;
    if (leadWarn) {
      parts.push(`${visualLeader} 视觉最高且 0 error，但仍留 ${leadWarn} warning，不足以称为「视觉与物理结论一致」`);
    } else {
      parts.push('视觉与物理结论同向，但未进入对照的维度（未试拼、配色、手性）仍需人工确认');
    }
  }
  if (ids.length > 2) parts.push('第三组与 A/B 并列展示，未做多重比较校正');
  return `${parts.join('；')}。`;
}

function buildConsumption(groups, opts) {
  const root = path.resolve(opts.root ?? DEFAULT_ROOT);
  const team = opts.teamUsageResult ?? loadTeamUsage(root, opts.teamUsageRel ?? null);
  const perGroup = {};
  for (const g of groups) {
    const explicit = opts.overrides?.usage?.[g.id] ?? null;
    perGroup[g.id] = opts.usageResults?.[g.id] ?? loadUsage(g.groupDir ?? path.resolve(root, g.dir), explicit);
  }
  return {
    policy: '缺失即未知：没有记录就写 null / status:"unknown"，不填 0、不做估算、不把 Team 均摊当独立测量',
    team: team.status === 'recorded'
      ? { status: 'recorded', source: team.source, ...team.record }
      : { status: 'unknown', source: null, reason: team.reason ?? '没有找到 Team 级额度记录' },
    groups: perGroup,
    recordedGroups: Object.entries(perGroup).filter(([, v]) => v.status === 'recorded').map(([id]) => id),
    unknownGroups: Object.entries(perGroup).filter(([, v]) => v.status !== 'recorded').map(([id]) => id),
  };
}

function buildReproduce(groups, opts) {
  const root = opts.rootLabel ?? (toPosix(path.relative(process.cwd(), path.resolve(opts.root ?? DEFAULT_ROOT))) || '.');
  const lines = [];
  for (const g of groups) {
    const model = g.paths?.model ?? `${g.dir}/model.brick.json`;
    const photos = g.paths?.photos ?? `${g.dir}/six.photos.json`;
    const outDir = g.paths?.report ? path.posix.dirname(g.paths.report) : `${g.dir}/six`;
    lines.push(`node cli/brickkit.mjs validate ${root}/${model} --photos ${root}/${photos} --seam-audit --motion-audit --pretty`);
    lines.push(`node cli/brickkit.mjs diff ${root}/${model} --photos ${root}/${photos} --dir ${root}/photos --mode fixed --roll 0 --out-dir ${root}/${outDir}`);
  }
  // 特例组（例如共享别人清单的 C）必须把覆盖项写进命令，否则复现命令跑不起来
  const overrides = [];
  for (const g of groups) {
    const photoAbs = g.absPaths?.photos;
    const photoRel = photoAbs ? toPosix(path.relative(g.groupDir, photoAbs)) : null;
    if (photoRel && photoRel !== PHOTOS_CANDIDATES[0]) overrides.push(`--photos ${g.id}=${photoRel}`);
    const checkAbs = g.absPaths?.check;
    const checkRel = checkAbs ? toPosix(path.relative(g.groupDir, checkAbs)) : null;
    if (checkRel && !CHECK_CANDIDATES.includes(checkRel)) overrides.push(`--check ${g.id}=${checkRel}`);
  }
  lines.push(`node tools/astra-compare.mjs --root ${root} --groups ${groups.map((g) => `${g.id}=${g.dir}`).join(',')}${overrides.length ? ' ' + overrides.join(' ') : ''} --revalidate`);
  return lines;
}

/* ────────────────────────── 文字输出 ────────────────────────── */

const fmt = (v, n = 4) => (v === null || v === undefined || !Number.isFinite(v) ? '未知' : v.toFixed(n));
const signed = (v, n = 4) => (v === null || v === undefined || !Number.isFinite(v) ? '未知' : `${v >= 0 ? '+' : ''}${v.toFixed(n)}`);
const pctText = (v) => (v === null || v === undefined || !Number.isFinite(v) ? '未知' : `${+(v * 100).toFixed(2)}%`);
const pad = (s, w) => {
  const str = String(s);
  let width = 0;
  for (const ch of str) width += ch.codePointAt(0) > 0x2e80 ? 2 : 1;
  return str + ' '.repeat(Math.max(0, w - width));
};

export function renderText(report) {
  const out = [];
  const ids = report.groups.map((g) => g.id);
  out.push('四翼机甲 · Astra —— A/B/C 对照评测与额度台账');
  out.push(`根目录: ${report.root}    照片目录: ${report.photosDir ?? '未知'}    生成: ${report.generatedAt}`);
  out.push('');
  out.push(`【样本一致性】${report.consistency.ok ? `通过（${report.consistency.photoCount} 张照片，逐字节复核${report.consistency.verifiedBytes ? '已执行' : '已跳过'}）` : `拒绝（${report.consistency.errorCount} error）`}`);
  for (const g of report.groups) {
    const v = report.visual.groups[g.id];
    out.push(`  ${g.id} = ${g.dir}  ${pad(g.name ?? '未命名', 30)} ${String(g.partCount ?? '?').padStart(3)} 件 / ${String(g.steps ?? '?').padStart(2)} 步  front=${g.front ?? '未知'}`);
    out.push(`       报告 ${g.sources.report ?? '缺失'}   校验 ${g.sources.check ?? '缺失'}   模型 ${g.sources.model ?? '缺失'}`);
    if (v.storedGate && v.gateAgree === false) out.push(`       ⚠ 存档门禁与重算结果不一致（存档 passed=${v.storedGate.passed} / 重算 passed=${v.gate.passed}）`);
    if (v.overallMeanAgree === false) out.push('       ⚠ 报告 overall.score 与逐照片均值不一致（无降级行时两者应相等）');
  }
  for (const i of report.consistency.issues.filter((x) => x.severity === 'error')) out.push(`  ✗ [${i.code}] ${i.msg}`);
  for (const i of report.consistency.issues.filter((x) => x.severity === 'warning')) out.push(`  ! [${i.code}] ${i.msg}`);
  if (report.consistency.ok) out.push('  逐照片照片字节/掩膜字节一致，diff 口径（mode/roll/权重）一致，报告与校验同一版模型。');
  out.push('');

  out.push('【视觉】逐照片配对（按 photo ID）');
  if (!report.consistency.ok) out.push('  ⚠ 样本不一致：下面的分数仅作证据陈列，不构成对照结论（verdict.ok=false）。');
  const head = ['照片ID', '视角', ...ids.map((id) => `${id}分`), ...(ids.length === 2 ? ['Δ(B-A)'] : []), ...ids.map((id) => `${id}轮廓`), ...ids.map((id) => `${id}结构`), ...ids.map((id) => `${id}颜色`)];
  out.push('  ' + head.map((h, i) => pad(h, i < 2 ? (i === 0 ? 16 : 10) : 10)).join(''));
  for (const row of report.visual.photos) {
    const cells = [pad(row.id, 16), pad(row.kind ?? '?', 10)];
    for (const id of ids) cells.push(pad(fmt(row.perGroup[id]?.metrics?.score), 10));
    if (ids.length === 2) cells.push(pad(signed(row.delta.score?.[`${ids[1]}_minus_${ids[0]}`]), 10));
    for (const id of ids) cells.push(pad(fmt(row.perGroup[id]?.metrics?.silhouetteIoU), 10));
    for (const id of ids) cells.push(pad(fmt(row.perGroup[id]?.metrics?.structureSim), 10));
    for (const id of ids) cells.push(pad(fmt(row.perGroup[id]?.metrics?.colorSim), 10));
    out.push('  ' + cells.join(''));
  }
  out.push('');
  for (const id of ids) {
    const v = report.visual.groups[id];
    out.push(`  ${id} 总均分 ${fmt(v.overall.score)}  轮廓 ${fmt(v.overall.meanIoU)}  位置 ${fmt(v.overall.meanPositionSim)}  外围 ${fmt(v.overall.meanPeripheralIoU)}  结构 ${fmt(v.overall.meanStructureSim)}  颜色 ${fmt(v.overall.meanColorSim)}  min ${fmt(v.overall.minPhotoScore)}  门禁 ${v.overall.structuralGatePassed === true ? 'PASS' : v.overall.structuralGatePassed === false ? 'FAIL' : '未知'}  降级 ${v.degraded.length} 张  砖缝纹理(diagnostic) ${fmt(v.overall.meanInternalEdgeSim)}`);
  }
  const scorePairs = Object.entries(report.visual.overallDelta.score);
  if (scorePairs.length) out.push('  Δ 总分（后者减前者）: ' + scorePairs.map(([k, v]) => `${k}=${signed(v)}`).join('  '));
  for (const [key, sp] of Object.entries(report.visual.scorePairwise ?? {})) {
    out.push(`  ${key} 逐照片: ${sp.higherGroup} 胜 ${sp.higherWinsPhotos} / ${sp.lowerGroup} 胜 ${sp.lowerWinsPhotos} / 平 ${sp.ties}`
      + `，单张最大幅值 ${signed(sp.maxAbsPhotoDelta)}，均值 ${signed(sp.meanPhotoDelta)}`
      + (sp.concentration !== null && sp.concentration > 1 ? `（单张幅值是均值差的 ${sp.concentration} 倍）` : ''));
  }
  out.push('  提醒：颜色仅占 diff 权重 0.05，总分不能用来判断配色对错。');
  out.push('');

  out.push('【物理】validate 单列（不并入视觉分）');
  for (const id of ids) {
    const p = report.physical[id];
    const rec = p.recorded;
    if (!rec) { out.push(`  ${id}: 未知（没有可用的 validate 输出）`); continue; }
    const codeStr = (obj) => (Object.keys(obj).length ? Object.entries(obj).map(([c, n]) => `${c}×${n}`).join(' ') : '无');
    out.push(`  ${id}: ok=${rec.ok}  errors=${rec.errors.count} [${codeStr(rec.errors.byCode)}]  warnings=${rec.warnings.count} [${codeStr(rec.warnings.byCode)}]`);
    out.push(`      连通块=${rec.stats?.connectedComponents ?? '未知'}  最大块占比=${pctText(rec.stats?.largestComponentRatio)}  件数=${rec.stats?.parts ?? '未知'}  机关数=${rec.stats?.mechanisms ?? '未知'}  版本=${p.source ?? '未知'}`);
    out.push(`      审计证据: seam=${p.audit.seamAudit}  motion=${p.audit.motionAudit}  hinge=${p.audit.hingeAudit}`);
    const unknown = AUDIT_CODES.filter((c) => p.audit.codes[c].count === null);
    if (unknown.length) out.push(`      未知审计项: ${unknown.map((c) => `${c}(${p.audit.codes[c].evidence})`).join('、')}`);
    if (p.revalidated) out.push(`      现场重跑: ok=${p.fresh.ok} errors=${p.fresh.errors.count} warnings=${p.fresh.warnings.count}；与存档 ${p.agreement}`);
  }
  out.push('');

  out.push('【额度】');
  const team = report.consumption.team;
  if (team.status === 'recorded') {
    out.push(`  Team: 总消耗 ${team.teamTotalPct ?? '未知'}%  均摊 ${team.amortizedPct ?? '未知'}%  来源 ${team.source ?? '未知'}${team.sharedOverhead ? '（含共享开销）' : ''}${team.independentMeasurement ? '' : '（非独立测量）'}`);
  } else {
    out.push(`  Team: 未知（${team.reason ?? '没有记录'}）`);
  }
  for (const id of ids) {
    const c = report.consumption.groups[id];
    if (c.status === 'recorded') {
      out.push(`  ${id}: tokens=${c.record.tokens ?? '未知'}  cost=${c.record.cost ?? '未知'}${c.record.currency ? ' ' + c.record.currency : ''}  来源 ${c.source}`);
    } else {
      out.push(`  ${id}: 未知（${c.reason}）`);
    }
  }
  out.push('');

  out.push(`【结论】${report.verdict.statement}`);
  out.push(`  ${report.verdict.rule}`);
  for (const c of report.caveats) out.push(`  · ${c}`);
  out.push('');
  out.push('【复现】');
  for (const line of report.reproduce) out.push(`  ${line}`);
  return out.join('\n');
}

/* ────────────────────────── 入口 ────────────────────────── */

/** 仓库目录里的合并目录（与 CLI 的 catForModel 同口径：ldraw 优先合并 parts.json）。 */
export async function loadRepoCatalog(root = REPO_ROOT) {
  const { mergeCatalogParts } = await import('../src/core/core.js');
  const partsBase = readJSON(path.join(root, 'catalog/parts.json'))?.parts ?? [];
  const partsLdraw = readJSON(path.join(root, 'catalog/parts-ldraw.json'))?.parts ?? [];
  const colors = readJSON(path.join(root, 'catalog/colors.json'))?.colors ?? [];
  return { parts: mergeCatalogParts(partsLdraw, partsBase), colors };
}

/** 现场重跑 validate（seamAudit + motionAudit 全开），把「零警告」变成「查过且干净」。 */
export async function revalidateGroup(group, catalog = null) {
  const modelAbs = group.absPaths?.model ?? (group.paths?.model ? path.resolve(group.groupDir, group.paths.model) : null);
  if (!modelAbs || !fs.existsSync(modelAbs)) throw new Error(`分组 ${group.id} 没有模型文件，无法 --revalidate`);
  const { validate } = await import('../src/core/core.js');
  const cat = catalog ?? await loadRepoCatalog();
  const model = readJSON(modelAbs);
  if (!model) throw new Error(`分组 ${group.id} 的模型文件解析失败：${group.paths?.model ?? modelAbs}`);
  return validate(model, cat, { seamAudit: true, motionAudit: true, upgradeHint: true });
}

/** `--out` 拒绝覆盖任何输入文件（含 realpath 相同的情况）。 */
export function assertSafeOutPath(outPath, groups) {
  const target = path.resolve(outPath);
  const inputs = groups.flatMap((g) => Object.values(g.absPaths ?? {}).filter(Boolean).map((p) => path.resolve(p)));
  for (const input of inputs) {
    if (input === target) throw new Error(`--out 不能指向输入文件：${outPath}`);
    if (fs.existsSync(input) && fs.existsSync(target) && fs.realpathSync(input) === fs.realpathSync(target)) {
      throw new Error(`--out 不能指向输入文件：${outPath}`);
    }
  }
  return target;
}

/**
 * 主流程。返回 `{ code, report }` / `{ code, error }`，不在这里 process.exit，
 * 测试才能直接拿到退出码与报告。
 */
export async function run({ argv = [], cwd = process.cwd(), catalog = null, now = null } = {}) {
  const opts = parseArgs(argv);
  if (opts.help) return { code: EXIT.OK, help: USAGE_TEXT, report: null };
  const root = path.resolve(cwd, opts.root);
  const photoDirAbs = path.resolve(root, opts.photoDir ?? 'photos');
  const groups = opts.groups.map((spec) => loadGroup({ root, id: spec.id, dir: spec.dir, overrides: opts.overrides }));

  const fatal = groups.flatMap((g) => (g.loadIssues ?? [])
    .filter((i) => ['report-missing', 'photos-missing', 'group-dir-missing', 'check-override-miss'].includes(i.code))
    .map((i) => `${g.id}: ${i.msg}`));
  if (fatal.length) return { code: EXIT.USAGE, report: null, error: `无法对照：\n  ${fatal.join('\n  ')}` };

  if (opts.revalidate) {
    for (const g of groups) {
      try { g.freshCheck = await revalidateGroup(g, catalog); } catch (err) {
        g.loadIssues.push({ code: 'revalidate-failed', severity: 'warning', msg: `重跑 validate 失败：${err && err.message ? err.message : err}` });
      }
    }
  }

  const report = compareRuns(groups, {
    root,
    photoDirAbs,
    rootLabel: opts.root,
    verifyBytes: opts.verifyBytes,
    teamUsageRel: opts.teamUsage,
    overrides: opts.overrides,
    now: now ?? new Date().toISOString(),
  });
  if (opts.out) {
    const target = assertSafeOutPath(path.resolve(cwd, opts.out), groups);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify(report, null, 2) + '\n');
  }
  return { code: report.verdict.ok ? EXIT.OK : EXIT.INCONSISTENT, report, opts };
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  const argv = process.argv.slice(2);
  try {
    const result = await run({ argv, cwd: process.cwd() });
    if (result.help) {
      process.stdout.write(result.help + '\n');
    } else if (result.error) {
      process.stderr.write(result.error + '\n');
    } else {
      const { json, pretty } = parseArgs(argv);
      if (json) process.stdout.write(JSON.stringify(result.report, null, pretty ? 2 : 0) + '\n');
      else process.stdout.write(renderText(result.report) + '\n');
    }
    process.exit(result.code);
  } catch (err) {
    process.stderr.write(`astra-compare: ${err && err.message ? err.message : err}\n`);
    process.exit(EXIT.USAGE);
  }
}
