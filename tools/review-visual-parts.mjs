#!/usr/bin/env node
// Phase 50 C：可视化零件对照清单 CLI（只读，离线比较用）。
//
// 用法：
//   node tools/review-visual-parts.mjs --model M --photos P --dir DIR [--mask-dir DIR] [--max-trials 24] [--pretty]
//
// 读取与 review-structure 一致的新鲜证据，调用 A（recognizePartShapes，件号）、
// B（trackPartColors，色号）与既有结构复核（reviewStructure），在 stdout 输出单份 JSON：
//   {ok, identityAccepted:false, applied:0, shapes, colors, structure, baseline, proposed, …}
// baseline/proposed 一件一行（多重集，可重复），仅供离线比较（tools/score-visual-parts.mjs），
// 不修改模型，也不宣称候选物理通过。
//
// 退出码：0 = 完成且 ok:true（含全部弃权、无建议 proposed==baseline 也如实成功）
//         1 = 阶段/组件/协议失败（A/B 缺失待联调、新鲜现场失败、A/B 封套违规等，ok:false）
//         2 = 用法或输入无效（参数、路径、JSON、模型/清单形状）
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { mergeCatalogParts } from '../src/core/core.js';

const RESULT_FORMAT = 'brickkit-review-visual-parts/1';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJSON = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

// 目录口径与 cli/brickkit.mjs 一致：合并 LDraw 扩展目录与精选目录。
const extFile = path.join(ROOT, 'catalog/parts-ldraw.json');
const ext = fs.existsSync(extFile) ? readJSON(extFile).parts : {};
const curated = readJSON(path.join(ROOT, 'catalog/parts.json')).parts;
const cat = {
  parts: mergeCatalogParts(ext, curated),
  colors: readJSON(path.join(ROOT, 'catalog/colors.json')).colors,
  curated,
  ext,
};

let pretty = false;
const out = (o) => process.stdout.write(JSON.stringify(o, null, pretty ? 2 : 0) + '\n');
const fail = (msg) => { out({ format: RESULT_FORMAT, ok: false, error: msg }); process.exit(2); };
const inputError = (code, msg) => { out({ format: RESULT_FORMAT, ok: false, errors: [{ code, msg }] }); process.exit(2); };

// 结果 JSON 必须完整写入 stdout（大管道下 write 可能只排入队列），写完再退出。
async function writeJsonAndExit(payload, code) {
  const text = JSON.stringify(payload, null, pretty ? 2 : 0) + '\n';
  await new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      process.stdout.off('error', finish);
      resolve();
    };
    process.stdout.once('error', finish);
    process.stdout.write(text, 'utf8', finish);
  });
  process.exit(code);
}

// ── 参数解析：只认旗标；未知/重复/缺值一律退出 2，不静默丢弃。 ──
const ALLOWED_FLAGS = new Set(['model', 'photos', 'dir', 'mask-dir', 'max-trials', 'pretty', 'help']);
const VALUE_FLAGS = new Set(['model', 'photos', 'dir', 'mask-dir', 'max-trials']);
const BOOL_FLAGS = new Set(['pretty', 'help']);

const argv = process.argv.slice(2);
const values = new Map();
const bools = new Set();
for (let i = 0; i < argv.length; i += 1) {
  const tok = argv[i];
  if (!tok.startsWith('--')) fail(`不接受的未知参数：${tok}（本命令只接受 --旗标，见 --help）`);
  const eq = tok.indexOf('=');
  const name = eq >= 0 ? tok.slice(2, eq) : tok.slice(2);
  if (!ALLOWED_FLAGS.has(name)) fail(`--${name} 不是 review-visual-parts 的受支持参数`);
  if (values.has(name) || bools.has(name)) fail(`--${name} 只能提供一次`);
  if (BOOL_FLAGS.has(name)) {
    if (eq >= 0) fail(`--${name} 是布尔开关，不接受值（不能写成 --${name}=...）`);
    bools.add(name);
  } else {
    let value;
    if (eq >= 0) value = tok.slice(eq + 1);
    else { value = argv[i + 1]; i += 1; }
    if (value === undefined || value === '') fail(`--${name} 缺少参数或值为空`);
    values.set(name, value);
  }
}
pretty = bools.has('pretty');

if (bools.has('help')) {
  await writeJsonAndExit({
    format: RESULT_FORMAT,
    ok: true,
    command: 'review-visual-parts',
    usage: 'node tools/review-visual-parts.mjs --model <model.brick.json> --photos <photos.json> --dir <照片根目录> [--mask-dir <掩膜根目录>] [--max-trials 24] [--pretty]',
    args: {
      '--model': '必需：待复核的 brickbuild 模型文件（.brick.json）',
      '--photos': '必需：照片清单 JSON；整机 exterior/top/bottom 条目用于新鲜现场登记',
      '--dir': '必需：本地原图根目录；相对路径只在此根内解析，并做防逃逸与 SHA-256 字节校验',
      '--mask-dir': '可选：外部掩膜根目录；仅用于 A/B 新鲜证据加载（结构复核按其自身语义不加掩膜）',
      '--max-trials': '可选：A/B 与结构复核共用的正整数全局预算，1..100，默认 24',
      '--pretty': '可选：美化 JSON 输出',
      '--help': '可选：显示本帮助',
    },
    exitCodes: {
      0: '流程完成且 ok:true：弃权、无建议（proposed 与 baseline 相同）也如实返回成功',
      1: '阶段/组件/协议失败（ok:false）：A/B 组件缺失待联调、新鲜现场失败、A/B 封套违规、合并协议错误',
      2: '用法或输入无效：未知/重复/缺值参数、路径不存在、JSON 不可读、模型或照片清单形状非法',
    },
    output: {
      format: RESULT_FORMAT,
      fields: ['format', 'ok', 'modelSha256', 'errors', 'warnings', 'stats', 'identityAccepted', 'applied', 'shapes', 'colors', 'structure', 'baseline', 'proposed', 'undecided', 'limitations'],
      baselineProposed: '一件一行 {partNo:string, color:integer} 的多重集（可重复），仅用于离线比较，不写回模型',
    },
    limitations: [
      '只读：不修改模型、照片、锁或任何文件，没有 --apply；identityAccepted 恒 false、applied 恒 0。',
      '只有 A/B 与结构三方的唯一可靠建议才进入对照清单；冲突不双算，未决项保留基线，弃权在 undecided 中披露。',
      '锁定实例（effectiveLocked / 模型显式锁标记）的替换建议一律弃权。',
      'A/B 组件未就绪时显式报 module-unavailable（待联调），不伪造结果，也不跳过生产接线。',
      '报告不含原始帧、绝对路径、二进制缓冲或真值。',
    ],
    docs: 'docs/phase50-visual-parts.md',
  }, 0);
}

// ── 必需参数与取值校验（全部退出 2） ──
const modelFile = values.get('model');
if (!modelFile) fail('缺少 --model <model.brick.json>');
const photosFile = values.get('photos');
if (!photosFile) fail('缺少 --photos <photos.json>');
const dirRaw = values.get('dir');
if (!dirRaw) fail('缺少 --dir <照片根目录>');
const maskDirRaw = values.get('mask-dir');
const maxTrialsRaw = values.has('max-trials') ? values.get('max-trials') : '24';
const maxTrials = Number(maxTrialsRaw);
if (String(maxTrialsRaw).trim() === '' || !Number.isInteger(maxTrials) || maxTrials < 1 || maxTrials > 100) {
  fail('--max-trials 必须是 1..100 的整数（默认 24；A 组件要求正整数全局预算）');
}

// ── 路径校验（无效输入退出 2） ──
const isFile = (p) => fs.existsSync(p) && fs.statSync(p).isFile();
const isDir = (p) => fs.existsSync(p) && fs.statSync(p).isDirectory();
if (!isFile(modelFile)) inputError('input-model-missing', '找不到模型文件或路径不是普通文件');
if (!isFile(photosFile)) inputError('input-photos-missing', '找不到照片清单或路径不是普通文件');
if (!isDir(dirRaw)) inputError('input-dir-invalid', '--dir 指向的目录不存在或不是目录');
if (maskDirRaw !== undefined && !isDir(maskDirRaw)) inputError('input-mask-dir-invalid', '--mask-dir 指向的目录不存在或不是目录');

// ── 读入模型（带 SHA-256 摘要）与照片清单 ──
let modelBuf;
try {
  modelBuf = fs.readFileSync(modelFile);
} catch {
  inputError('input-json-invalid', '模型文件不可读');
}
let model;
try {
  model = JSON.parse(modelBuf.toString('utf8'));
} catch {
  inputError('input-json-invalid', '模型文件不是可读的 UTF-8 JSON');
}
const modelSha256 = createHash('sha256').update(modelBuf).digest('hex');
if (!Array.isArray(model?.parts)) inputError('model-invalid', '模型必须是含 parts 数组的对象');

let photoSet;
try {
  photoSet = JSON.parse(fs.readFileSync(photosFile, 'utf8'));
} catch {
  inputError('input-json-invalid', '照片清单不是可读的 UTF-8 JSON');
}
if (!Array.isArray(photoSet?.photos)) inputError('photos-invalid', '照片清单必须是含 photos 数组的对象');

// ── 加载编排组件并执行（阶段/组件失败退出 1） ──
let orchestrator;
try {
  orchestrator = await import('../src/core/repair/review-visual-parts.js');
} catch {
  out({
    format: RESULT_FORMAT,
    ok: false,
    errors: [{ code: 'module-unavailable', msg: 'review-visual-parts 编排组件不可用（Phase 50 并行任务待联调）' }],
  });
  process.exit(1);
}
if (typeof orchestrator?.reviewVisualParts !== 'function') {
  out({
    format: RESULT_FORMAT,
    ok: false,
    errors: [{ code: 'module-missing-export', msg: 'review-visual-parts.js 未导出 reviewVisualParts' }],
  });
  process.exit(1);
}

let result;
try {
  result = await orchestrator.reviewVisualParts(model, photoSet, cat, {
    dir: path.resolve(dirRaw),
    modelSha256,
    maxTrials,
    ...(maskDirRaw !== undefined ? { maskDir: path.resolve(maskDirRaw) } : {}),
  });
} catch {
  out({
    format: RESULT_FORMAT,
    ok: false,
    errors: [{ code: 'review-visual-parts-failed', msg: '可视化零件复核流程执行失败（内部错误已阻止继续）' }],
  });
  process.exit(1);
}
await writeJsonAndExit(result, result && result.ok === true ? 0 : 1);
