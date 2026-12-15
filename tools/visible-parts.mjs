#!/usr/bin/env node
/**
 * @fileoverview `brickkit` 可见件识别命令行入口：`tools/visible-parts.mjs`。
 *
 * 内核在 `src/core/repair/visibility.js`（纯函数、零 I/O）。本文件只做四件事：
 * **读模型 → 读目录 → 调内核 → 按需写报告/锁定文件**。默认**完全只读**（不写任何文件），
 * 只有显式给了 `--report` / `--lock-out` 才落盘。
 *
 * ── 用法 ────────────────────────────────────────────────────────────────────
 *   node tools/visible-parts.mjs examples/cottage.brick.json                     # 只读识别，stdout 出报告
 *   node tools/visible-parts.mjs m.brick.json --pretty                           # 美化
 *   node tools/visible-parts.mjs m.brick.json --ids-only                         # 只打印锁定件 ID
 *   node tools/visible-parts.mjs m.brick.json --views "0,0;180,0"                # 显式视角
 *   node tools/visible-parts.mjs m.brick.json --resolution 96 --min-pixels 6     # 栅格/阈值
 *   node tools/visible-parts.mjs m.brick.json --lock p12 --lock-file more.json   # 合并手工锁
 *   node tools/visible-parts.mjs m.brick.json --lock-out out/locks.json          # 写锁定文件
 *   node tools/visible-parts.mjs m.brick.json --report out/visibility.json       # 写完整报告
 *
 * 输出（stdout）：一份 JSON 报告，字段见 `docs/general-visibility.md` 第 5 节。
 * 退出码：`0` = 识别完成（`--lock-out` / `--report` 已写盘）；
 *        `2` = 参数/输入/写盘路径被拒（用法错误、模型读不出、路径不安全等）。
 *
 * ── 与 `tools/repair-visible.mjs` 的集成（本工具存在的理由）──────────────────
 * `repair-visible` 的「锁定证据件」只接受**人工指定**（`--lock` / `--lock-file`）。
 * 本工具把「模型几何六面视角里看得见的件 + 判不准的件」自动算成同一格式的锁定集合，
 * 于是两步可以串起来，不需要人肉数零件：
 *
 *   node tools/visible-parts.mjs m.brick.json --lock-out out/locks.json --pretty
 *   node tools/repair-visible.mjs m.brick.json --lock-file out/locks.json --pretty
 *
 * 锁定文件的写法与 `repair-visible` 的 `readLocks` 逐字兼容：顶层 `locked` 数组
 * （也接受 `ids` / `parts` / `evidence`，本工具只写 `locked`）。两侧共用同一份
 * `loadRepoCatalog` / `catalogForModel` / `checkOutputPath`（直接从 repair-visible 导入，
 * 不复制目录合并与写盘护栏），所以「同一个模型在 validate、repair-visible、visible-parts
 * 里是同一套目录」这条不会漂移。
 *
 * ── 本工具不做什么（边界）─────────────────────────────────────────────────
 *   · 不读照片、不做像素分割：结论是**模型几何的正交深度遮挡**，不是实拍可见性证据
 *     （详见 `src/core/repair/visibility.js` 文件头）。
 *   · 不改模型、不写模型：本工具没有 `--out`，它只产出**锁定建议**给修复器用。
 *   · 不替代 `validate`：几何是否合法由 `brickkit validate` 判，本工具只在给定几何上判可见性。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  detectVisibleParts,
  visibilityLocks,
  VISIBILITY_FORMAT,
  VISIBILITY_VERSION,
  REASON_LABELS,
} from '../src/core/repair/visibility.js';
import {
  catalogForModel,
  checkOutputPath,
  loadRepoCatalog,
} from './repair-visible.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 用法说明（`--help` 与参数错误共用一份，避免文档漂移）。 */
export const USAGE = `用法: node tools/visible-parts.mjs <model.brick.json> [选项]

选项:
  --resolution <n>      栅格边长，16..256（默认 128；也可写 128x96）
  --min-pixels <n>      判为 visible 所需的最小「最前且不并列」像素数（默认 4）
  --views <list>        显式视角，分号分隔的 az,el 列表
                        例：--views "0,0;90,0;180,0;270,0;0,89.9;0,-89.9"（默认就是这六个）
  --pad <n>             画面留边比例 0..0.5（默认 0.08，与 cpu-raster 一致）
  --lock <id,id,...>    手工锁定件（可重复给多次；与自动锁定合并去重）
  --lock-file <path>    从 JSON 读手工锁定件：["p1"] 或 { "locked": ["p1"] }
  --lock-out <path>     写出 repair-visible 可直接吃的锁定文件（{ "locked": [...] }）
  --report <path>       把完整报告 JSON 写到该路径
  --force               允许 --lock-out / --report 覆盖已存在的非输入文件
  --ids-only            只把锁定件 ID 按行打印（不输出 JSON）
  --pretty              美化输出 JSON
  --help                打印本说明
`;

/* ─────────────────────────── 参数 ─────────────────────────── */

const BOOL_FLAGS = new Set(['force', 'ids-only', 'pretty', 'help']);
const VALUE_FLAGS = new Set(['resolution', 'min-pixels', 'views', 'pad', 'lock', 'lock-file', 'lock-out', 'report']);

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

/** `--views "0,0;90,0"` → `[{az:0,el:0},{az:90,el:0}]`；任何一段解析不出来都整条报错。 */
export function parseViews(spec) {
  if (spec === undefined) return undefined;
  const views = [];
  const chunks = String(spec).split(';').map((s) => s.trim()).filter(Boolean);
  if (!chunks.length) throw new Error('--views 不能为空（例如 "0,0;180,0"）');
  for (const chunk of chunks) {
    const bits = chunk.split(/[,/ ]+/).map((s) => s.trim()).filter(Boolean);
    if (bits.length !== 2) throw new Error(`--views 每段必须是 "az,el"（收到 "${chunk}"）`);
    const az = Number(bits[0]), el = Number(bits[1]);
    if (!Number.isFinite(az) || !Number.isFinite(el)) throw new Error(`--views 的 az/el 必须是数字（收到 "${chunk}"）`);
    views.push({ az, el });
  }
  return views;
}

/** 拼中文摘要（stderr），stdout 只放 JSON / ID。 */
function summary(report) {
  const c = report.counts;
  const lines = [
    `${report.model.name ?? '(未命名)'}｜零件 ${c.parts}｜可见 ${c.visible}｜隐藏 ${c.hidden}｜不确定 ${c.uncertain}｜锁定 ${report.locked.length}`,
  ];
  const reasons = new Map();
  for (const id of Object.keys(report.perPart)) {
    const r = report.perPart[id].reason;
    reasons.set(r, (reasons.get(r) ?? 0) + 1);
  }
  const parts = [...reasons.entries()]
    .sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))
    .map(([r, n]) => `${REASON_LABELS[r] ?? r} ×${n}`);
  if (parts.length) lines.push(`判定：${parts.join('、')}`);
  if (report.degenerateViews.length) lines.push(`退化视角 ${report.degenerateViews.length} 个（不参与 hidden 判定）`);
  if (report.write?.lockOut) lines.push(`已写锁定文件：${report.write.lockOut}`);
  if (report.write?.report) lines.push(`已写报告：${report.write.report}`);
  return `${lines.join('\n')}\n`;
}

/* ─────────────────────────── 主流程 ─────────────────────────── */

/**
 * 跑一次识别（不做 process.exit，便于测试直接调用）。
 *
 * @param {object} [opts]
 * @param {string[]} [opts.argv] 命令行参数
 * @param {object} [opts.catalog] 显式目录（测试用；优先于仓库目录）
 * @returns {{exitCode:number, report:object|null, ids:string[]|null, message:string|null}}
 */
export function runVisibleParts({ argv = [], catalog = null } = {}) {
  const args = parseArgs(argv);
  if (args.help) return { exitCode: 0, report: null, ids: null, message: USAGE };
  if (args.errors.length) return { exitCode: 2, report: null, ids: null, message: `${args.errors.join('\n')}\n\n${USAGE}` };
  if (args.positionals.length !== 1) {
    return { exitCode: 2, report: null, ids: null, message: `需要且只需要一个模型路径（收到 ${args.positionals.length} 个）\n\n${USAGE}` };
  }

  const modelPath = path.resolve(args.positionals[0]);
  if (!fs.existsSync(modelPath)) return { exitCode: 2, report: null, ids: null, message: `模型文件不存在：${modelPath}` };
  let model;
  try {
    model = JSON.parse(fs.readFileSync(modelPath, 'utf8'));
  } catch (err) {
    return { exitCode: 2, report: null, ids: null, message: `模型 JSON 解析失败：${modelPath}：${err?.message ?? err}` };
  }

  const repoCatalog = catalog ?? loadRepoCatalog(ROOT);
  const cat = catalogForModel(model, repoCatalog);

  // 手工锁定件：--lock / --lock-file（写法与 repair-visible 完全一致）
  const manual = [...args.locks];
  if (args['lock-file']) {
    const file = path.resolve(args['lock-file']);
    if (!fs.existsSync(file)) return { exitCode: 2, report: null, ids: null, message: `锁定文件不存在：${file}` };
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      let list = null;
      if (Array.isArray(data)) list = data;
      else for (const key of ['locked', 'ids', 'parts', 'evidence']) if (Array.isArray(data?.[key])) { list = data[key]; break; }
      if (!list) throw new Error('需要数组，或含 locked / ids / parts / evidence 数组的对象');
      manual.push(...list.map(String));
    } catch (err) {
      return { exitCode: 2, report: null, ids: null, message: `锁定文件读取失败：${file}：${err?.message ?? err}` };
    }
  }

  // 写盘路径先校验（宁可早失败，也不要跑完几分钟再告诉你路径不对）
  const targets = [];
  if (args['lock-out']) {
    const chk = checkOutputPath({ kind: '--lock-out', target: args['lock-out'], input: modelPath, other: args.report, force: args.force });
    if (!chk.ok) return { exitCode: 2, report: null, ids: null, message: chk.error };
    targets.push({ kind: 'lockOut', path: chk.path });
  }
  if (args.report) {
    const chk = checkOutputPath({ kind: '--report', target: args.report, input: modelPath, other: args['lock-out'], force: args.force });
    if (!chk.ok) return { exitCode: 2, report: null, ids: null, message: chk.error };
    targets.push({ kind: 'report', path: chk.path });
  }

  let result;
  try {
    const resolution = args.resolution === undefined ? undefined : parseResolutionArg(args.resolution);
    result = detectVisibleParts(model, cat, {
      views: parseViews(args.views),
      minPixels: args['min-pixels'] === undefined ? undefined : parseIntegerArg('--min-pixels', args['min-pixels'], 1),
      resolution,
      pad: args.pad === undefined ? undefined : Number(args.pad),
    });
  } catch (err) {
    return { exitCode: 2, report: null, ids: null, message: `识别失败：${err?.message ?? err}` };
  }

  const autoLocked = visibilityLocks(result);
  const locked = visibilityLocks(result, { extra: manual });

  const report = {
    format: VISIBILITY_FORMAT,
    version: VISIBILITY_VERSION,
    model: {
      file: modelPath,
      name: model?.meta?.name ?? null,
      parts: result.counts.parts,
      bytes: fs.statSync(modelPath).size,
    },
    settings: result.settings,
    views: result.views,
    counts: result.counts,
    locked,
    autoLocked,
    manualLocks: [...new Set(manual)].sort(),
    visibleIds: result.visibleIds,
    hiddenIds: result.hiddenIds,
    uncertainIds: result.uncertainIds,
    degenerateViews: result.degenerateViews,
    approximations: result.approximations,
    notes: result.notes,
    perPart: result.perPart,
    write: { requested: targets.length > 0, lockOut: null, report: null },
  };

  for (const t of targets) {
    try {
      if (t.kind === 'lockOut') {
        // 与 repair-visible 的 readLocks 逐字兼容：顶层 locked 数组
        const payload = {
          format: 'brickkit-visible-locks',
          version: VISIBILITY_VERSION,
          source: path.basename(modelPath),
          counts: result.counts,
          locked,
        };
        fs.writeFileSync(t.path, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
        report.write.lockOut = t.path;
      } else {
        fs.writeFileSync(t.path, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
        report.write.report = t.path;
      }
    } catch (err) {
      return { exitCode: 2, report, ids: locked, message: `写盘失败（${t.kind} → ${t.path}）：${err?.message ?? err}` };
    }
  }

  return { exitCode: 0, report, ids: locked, message: null };
}

function parseIntegerArg(name, raw, min) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min) throw new Error(`${name} 必须是 ≥${min} 的整数（收到 ${raw}）`);
  return n;
}

/** `--resolution 128` 或 `--resolution 128x96`。 */
function parseResolutionArg(raw) {
  const s = String(raw).trim();
  const m = /^(\d+)\s*[x×*]\s*(\d+)$/i.exec(s);
  if (m) return { w: Number(m[1]), h: Number(m[2]) };
  const n = Number(s);
  if (!Number.isInteger(n)) throw new Error(`--resolution 必须是整数边长或 WxH（收到 ${raw}）`);
  return n;
}

/* ─────────────────────────── 入口 ─────────────────────────── */

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  const args = parseArgs(process.argv.slice(2));
  const out = runVisibleParts({ argv: process.argv.slice(2) });
  if (out.report) {
    if (args['ids-only']) process.stdout.write(`${out.ids.join('\n')}\n`);
    else process.stdout.write(`${JSON.stringify(out.report, null, args.pretty ? 2 : 0)}\n`);
  }
  if (out.message) {
    // --help 走 stdout（和多数 CLI 一致），错误走 stderr
    if (args.help) process.stdout.write(out.message);
    else process.stderr.write(`${out.message}\n`);
  }
  if (out.report) process.stderr.write(summary(out.report));
  process.exitCode = out.exitCode;
}
