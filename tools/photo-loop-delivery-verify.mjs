#!/usr/bin/env node
// tools/photo-loop-delivery-verify.mjs —— **交付级**验收：真实校准链 + 真实 PDF 导出 + 交付门禁。
//
// 为什么单独一条命令：`photo-loop-final-verify.mjs` 覆盖「构建 / 基准 / HTTP 回环 / 浏览器页面 / 全量套件」，
// 但两条链路一直只被"记成未覆盖"：
//   1) `--calibrate` 真实 `calibratePhoto` → `roll` 写回清单 → 机位门禁转 measured → 重启后仍持久；
//   2) `--with-booklet` 真实 Chromium `page.pdf()` → PDF 页数 / 纸张尺寸 / 可渲染性。
// 另外它验证本轮的**产品完整性决策**：
//   3) GT4（4/14 张，check-photos.complete=false）只能产出**草稿预览**（`delivery.formal=false`），
//      HTTP `/api/status` 与页面都不得显示 `complete` / 正式成功；
//   4) 普通照片重建正式交付必须 `check-photos.complete === true` **且** exportGate 全过；
//   5) `manifest.requireGate` 必须是 `true`（写成 false 会被 manifest 校验直接拒绝）。
//
// 所有子进程 `spawnSync(..., { shell: false })`；完整 stdout/stderr 落 `out/photo-loop-delivery-validation/<ts>/logs/`；
// 结果写 `summary.json`。**任何一步失败都会让整体失败**，绝不把「没跑成」写成「通过」。
//
// 用法：
//   node tools/photo-loop-delivery-verify.mjs                 # 全量（含真实校准，约 10 分钟；见 §校准耗时）
//   node tools/photo-loop-delivery-verify.mjs --only pdf,gate  # 定向（summary.partial=true，不算交付验收）
//   node tools/photo-loop-delivery-verify.mjs --calib-width 64 --timeout-min 30
// 退出码：0 全部执行且通过；1 任一步失败；2 用法/环境错误（含缺浏览器 / 缺 pdfjs）。

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { validateManifestShape, checkBindingSlots, expectationDigest, readExpectationAnchor } from '../bench/run-photo-benchmark.mjs';
import { createSessionServer } from '../src/core/session-server.js';
import { createPhotoLoopExecutors, loadCatalog } from './photo-loop-executors.mjs';
import {
  collectPhotoEvidence, createLoopContext, currentBindings, evaluateDeliveryGate, evaluateExportGate,
  mechanismsDigestOf, readJsonFile, runStage, summarizeSession, writeJsonAtomic,
} from './photo-loop.mjs';

const ensureDir = (dir) => { fs.mkdirSync(dir, { recursive: true }); return dir; };
const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, '..');
const MANIFEST_REL = 'bench/manifests/lantern-gt.v1.json';
const MODEL_REL = 'examples/lantern.reconstructed.v10.brick.json';
const GT_MANIFEST_REL = 'examples/lantern.photos.gt.json';
const GT_PHOTO_DIR_REL = 'examples/lantern-photos-gt';

const argv = process.argv.slice(2);
const has = (n) => argv.includes(`--${n}`);
const val = (n, d = null) => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] !== undefined && !String(argv[i + 1]).startsWith('--') ? argv[i + 1] : d; };

if (has('help') || has('h')) {
  process.stdout.write(`用法：node tools/photo-loop-delivery-verify.mjs [--only calib,pdf,gate] [--out-dir <dir>] [--calib-width 64] [--timeout-min 30]

  步骤（固定顺序）：
    01 calib    真实 calibratePhoto（默认 64px 扫描）→ roll 写回清单 → 机位门禁 measured → 重读仍持久
    02 pdf      真实 Chromium page.pdf 出 booklet → 页数 / A4 横向纸张 / 可被 pdfjs 解析
    03 gate     交付门禁：GT4 只能草稿（delivery.formal=false）；complete:false 时 HTTP/页面不显示正式成功；
                构造 check-photos.complete=true 的会话时正式交付放行；requireGate 必须为 true
  --only <ids>   只跑指定步骤（summary.partial=true，不算交付验收）
  --out-dir      日志与摘要根（默认 out/photo-loop-delivery-validation）
  --calib-width  校准扫描宽度（默认 64；实测 64px 单张约 583s，见文档）
  --timeout-min  单步超时（默认 30 分钟）
  -h, --help     本帮助

退出码：0 全部执行且通过；1 任一步失败；2 用法/环境错误。
`);
  process.exit(0);
}

const STAMP = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
const OUT_DIR = path.resolve(ROOT, val('out-dir', path.join('out', 'photo-loop-delivery-validation', STAMP)));
const LOG_DIR = path.join(OUT_DIR, 'logs');
fs.mkdirSync(LOG_DIR, { recursive: true });
const CALIB_WIDTH = Number(val('calib-width', 64));
const TIMEOUT_MS = Math.max(1, Number(val('timeout-min', 30))) * 60_000;

const STEPS = [
  { id: '01', name: 'calib' },
  { id: '02', name: 'pdf' },
  { id: '03', name: 'gate' },
];
const ONLY = (val('only', '') || '').split(',').map((s) => s.trim()).filter(Boolean);
const selected = ONLY.length ? STEPS.filter((s) => ONLY.includes(s.id) || ONLY.includes(s.name)) : STEPS;
const notRun = STEPS.filter((s) => !selected.includes(s));
if (ONLY.length && !selected.length) {
  process.stderr.write(`[delivery] --only 未匹配：${ONLY.join(',')}（可选 ${STEPS.map((s) => s.id).join(' / ')}）\n`);
  process.exit(2);
}

const results = [];
const log = (m) => console.log(m);
const sha256Of = (b) => crypto.createHash('sha256').update(b).digest('hex');

function run(id, name, cmd, args, { timeout = TIMEOUT_MS, env = null } = {}) {
  const t0 = Date.now();
  const logFile = path.join(LOG_DIR, `${id}-${name.replace(/[^a-z0-9.-]+/gi, '-')}.log`);
  const r = spawnSync(cmd, args, {
    cwd: ROOT, encoding: 'buffer', timeout, maxBuffer: Infinity, shell: false,
    env: env ? { ...process.env, ...env } : process.env,
  });
  const durationMs = Date.now() - t0;
  if (r.error) fs.writeFileSync(logFile, `SPAWN-ERROR: ${r.error.stack || r.error.message}\n`);
  else fs.writeFileSync(logFile, Buffer.concat([r.stdout || Buffer.alloc(0), r.stderr || Buffer.alloc(0)]));
  const exitCode = r.error ? -1 : (r.status ?? -1);
  const entry = {
    id, name, command: [cmd, ...args].map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' '),
    cwd: ROOT, shell: false, exitCode, signal: r.signal || null,
    timedOut: r.error?.code === 'ETIMEDOUT' || r.signal === 'SIGTERM',
    durationMs, log: relLog(logFile), logBytes: fs.existsSync(logFile) ? fs.statSync(logFile).size : 0,
    ok: exitCode === 0,
  };
  results.push(entry);
  log(`${entry.ok ? 'OK  ' : 'FAIL'}  ${id} ${name}  exit=${exitCode}  ${durationMs}ms  ${entry.log}`);
  return entry;
}

const relLog = (f) => path.relative(ROOT, f).split(path.sep).join('/');

async function inProcess(id, name, fn) {
  const t0 = Date.now();
  const logFile = path.join(LOG_DIR, `${id}-${name}.log`);
  const lines = [];
  const logLine = (m) => { lines.push(String(m)); log(m); };
  try {
    const detail = await fn(logLine);
    fs.writeFileSync(logFile, `${lines.join('\n')}\n`);
    const entry = {
      id, name, command: '(in-process)', cwd: ROOT, shell: false,
      exitCode: 0, signal: null, timedOut: false, durationMs: Date.now() - t0,
      log: relLog(logFile), logBytes: fs.statSync(logFile).size, ok: true, detail,
    };
    results.push(entry);
    log(`OK   ${id} ${name}  ${entry.durationMs}ms  ${entry.log}`);
    return entry;
  } catch (err) {
    lines.push(`ERROR: ${err?.stack || err}`);
    fs.writeFileSync(logFile, `${lines.join('\n')}\n`);
    const entry = {
      id, name, command: '(in-process)', cwd: ROOT, shell: false,
      exitCode: 1, signal: null, timedOut: false, durationMs: Date.now() - t0,
      log: relLog(logFile), logBytes: fs.statSync(logFile).size, ok: false,
      error: String(err?.message || err).slice(0, 2000),
    };
    results.push(entry);
    log(`FAIL ${id} ${name}  ${entry.durationMs}ms  ${entry.log}`);
    return entry;
  }
}

function findChromium() {
  const cands = [
    process.env.CHROMIUM_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const c of cands) if (fs.existsSync(c)) return c;
  return null;
}

const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));

// ------------------------------------------------------------------ 01 真实校准链

/**
 * 真实校准：`calibratePhoto`（`src/core/diff.js:2870`）扫描 az×el×4 roll，返回 `best.{az,el,roll,iou}`。
 * 本步骤验证的不是「分数好看」，而是**链路完整**：
 *   calibratePhoto → 写回清单 roll/az/el（`poseSource:'calibrated'`）→ evaluatePose 转 measured
 *   → 重读清单仍 measured（持久化）→ 重算 loop 状态时机位前置为 true。
 *
 * 耗时：实测 64px 单张约 583s（5×24 机位 × 4 roll = 480 次渲染）。所以默认宽度 64 并给 30 分钟超时；
 * 若宿主更慢，用 `--calib-width 48` 或 `--timeout-min 60`。**不接受**「跳过校准但写通过」。
 */
/**
 * 校准结果的**可证明缓存**（本次新增）。
 *
 * 一次 64px 校准约 9–11 分钟（480 次渲染）。允许复用，但必须能证明「输入完全相同」：
 * 指纹 = sha256(模型字节 + 照片字节 + 渲染引擎字节(diff.js) + 目录件号集 + 扫描参数)。
 * 命中时明确记 `cacheHit:true` + 来源路径 + 指纹 + 原耗时；**绝不把未执行写成本轮实跑**。
 * 指纹不匹配则真实重跑。
 */
function calibFingerprint({ modelFile, photoFile, width }) {
  const h = crypto.createHash('sha256');
  for (const f of [modelFile, photoFile, path.join(ROOT, 'src', 'core', 'diff.js'), path.join(ROOT, 'src', 'ldraw', 'loader.mjs')]) {
    h.update(fs.readFileSync(f));
    h.update(' ');
  }
  // 目录（件号集）也影响渲染几何：用 parts.json + parts-ldraw.json 的 sha 代表。
  for (const f of ['catalog/parts.json', 'catalog/parts-ldraw.json', 'catalog/ldraw/manifest.json']) {
    h.update(fs.readFileSync(path.join(ROOT, f)));
    h.update(' ');
  }
  h.update(`width=${width}`);
  return h.digest('hex');
}

// 缓存放在**跨运行稳定**的目录（`out/photo-loop-delivery-validation/calib-cache/`），
// 而不是本次带时间戳的 OUT_DIR——否则每次运行都必然 miss，等于没有缓存。
const CALIB_CACHE_DIR = path.join(ROOT, 'out', 'photo-loop-delivery-validation', 'calib-cache');

function readCalibCache(fingerprint) {
  const file = path.join(CALIB_CACHE_DIR, `${fingerprint}.json`);
  if (!fs.existsSync(file)) return null;
  try {
    const body = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (body?.fingerprint !== fingerprint || !body.result?.best) return null;
    return { file, body };
  } catch { return null; }
}

function writeCalibCache(fingerprint, payload) {
  const dir = ensureDir(CALIB_CACHE_DIR);
  const file = path.join(dir, `${fingerprint}.json`);
  fs.writeFileSync(file, `${JSON.stringify({ fingerprint, ...payload }, null, 2)}
`, 'utf8');
  return file;
}

async function calibCheck(logLine) {
  const { calibratePhoto } = await import('../src/core/diff.js');
  const cat = loadCatalog(ROOT);
  const model = readJson(path.join(ROOT, MODEL_REL));
  const gtManifest = readJson(path.join(ROOT, GT_MANIFEST_REL));
  const photoDir = path.join(ROOT, GT_PHOTO_DIR_REL);

  // 用一张真实照片做真实校准
  const target = gtManifest.photos.find((p) => p.kind === 'exterior' && p.file);
  if (!target) throw new Error('GT 清单里没有 exterior 照片，无法验证校准链');
  const photoFile = path.join(photoDir, target.file);
  if (!fs.existsSync(photoFile)) throw new Error(`照片不存在：${target.file}`);

  const modelFile = path.join(ROOT, MODEL_REL);
  const fingerprint = calibFingerprint({ modelFile, photoFile, width: CALIB_WIDTH });
  let res = null;
  let calibrateMs = 0;
  let cacheHit = false;
  let cacheFile = null;
  const cached = readCalibCache(fingerprint);
  if (cached) {
    res = cached.body.result;
    calibrateMs = cached.body.originalMs ?? null;
    cacheHit = true;
    cacheFile = path.relative(ROOT, cached.file).split(path.sep).join('/');
    logLine(`[calib] cacheHit：复用 ${cacheFile}（fingerprint ${fingerprint.slice(0, 12)}，原始耗时 ${calibrateMs}ms）——本轮未重跑扫描`);
  } else {
    logLine(`[calib] 真实 calibratePhoto：${target.id}（${target.file}），宽度 ${CALIB_WIDTH}px（扫描 5×24×4），fingerprint ${fingerprint.slice(0, 12)}`);
    const t0 = Date.now();
    res = await calibratePhoto(model, cat, photoFile, { width: CALIB_WIDTH, height: CALIB_WIDTH });
    calibrateMs = Date.now() - t0;
    if (!res?.best || !Number.isFinite(res.best.roll)) throw new Error('calibratePhoto 没有返回可用的 best.roll');
    cacheFile = path.relative(ROOT, writeCalibCache(fingerprint, {
      originalMs: calibrateMs,
      capturedAt: new Date().toISOString(),
      photoId: target.id,
      photoFile: target.file,
      width: CALIB_WIDTH,
      result: res,
    })).split(path.sep).join('/');
    logLine(`[calib] 完成 ${calibrateMs}ms：az=${res.best.az} el=${res.best.el} roll=${res.best.roll} iou=${res.best.iou}；缓存写入 ${cacheFile}`);
  }
  if (!res?.best || !Number.isFinite(res.best.roll)) throw new Error('calibratePhoto 结果缺少 best.roll');

  // 在一个临时会话里走完整链路：inspect（带注入的 calibrate）→ 清单写回 → 机位 measured
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-delivery-calib-'));
  try {
    const sessionId = 'calib';
    const sessionDir = path.join(tmp, 'work', sessionId);
    fs.mkdirSync(path.join(sessionDir, 'photos'), { recursive: true });
    fs.mkdirSync(path.join(sessionDir, 'loop'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, MODEL_REL), path.join(sessionDir, 'model.brick.json'));
    // 清单：所有照片都没有 roll（模拟「未标定」），文件真实存在且 sha256 与清单一致
    const manifest = JSON.parse(JSON.stringify(gtManifest));
    for (const p of manifest.photos) {
      delete p.roll;
      p.poseSource = 'assumed';
      const buf = fs.readFileSync(path.join(photoDir, p.file));
      fs.copyFileSync(path.join(photoDir, p.file), path.join(sessionDir, 'photos', p.file));
      p.sha256 = sha256Of(buf);
    }
    writeJsonAtomic(path.join(sessionDir, 'loop', 'photos.json'), manifest);

    const ctx = createLoopContext({ repoRoot: ROOT, workRoot: tmp, sessionId, opts: { init: false, calibrate: true, maxCalibrations: 1 } });
    // 注入实现：对第一张真的跑 calibratePhoto（复用上面已算出的结果，避免再扫一遍），其余返回同一 best
    let calls = 0;
    ctx.calibrate = async ({ file }) => {
      calls += 1;
      logLine(`[calib] stageInspect 调用 calibrate → ${path.basename(file)}`);
      return res;   // 真实 calibratePhoto 的返回值（best/top）
    };
    const before = JSON.parse(fs.readFileSync(path.join(sessionDir, 'loop', 'photos.json'), 'utf8'));
    const beforeRoll = before.photos.map((p) => p.roll ?? null);
    if (beforeRoll.every((r) => r !== null)) throw new Error('夹具前提：清单开始时不应已有 roll');

    const inspect = await runStage(ctx, 'inspect', { force: true });
    if (inspect.status !== 'ok') throw new Error(`inspect 失败：${inspect.status} ${inspect.error?.code || ''} ${inspect.error?.message || ''}`);
    if (calls < 1) throw new Error('stageInspect 没有调用注入的 calibrate（链路没接上）');

    // 清单写回检查：至少一张变成 calibrated + roll/az/el 与 best 一致
    const after = JSON.parse(fs.readFileSync(path.join(sessionDir, 'loop', 'photos.json'), 'utf8'));
    const calibrated = after.photos.filter((p) => p.poseSource === 'calibrated');
    if (!calibrated.length) throw new Error('校准后清单里没有 poseSource:"calibrated" 的条目（roll 未写回）');
    const c0 = calibrated[0];
    if (c0.roll !== res.best.roll || c0.azimuth !== res.best.az || c0.elevation !== res.best.el) {
      throw new Error(`写回值与 best 不一致：roll=${c0.roll} az=${c0.azimuth} el=${c0.elevation}（期望 ${res.best.roll}/${res.best.az}/${res.best.el}）`);
    }
    logLine(`[calib] 清单写回：${c0.id} poseSource=calibrated roll=${c0.roll} az=${c0.azimuth} el=${c0.elevation}`);

    // 机位门禁：只标定了 1 张，其余仍 assumed → pose.passed 应为 false（不许用一张掩盖其余）
    const poseNow = inspect.summary?.pose ?? inspect.pose ?? null;
    if (poseNow && poseNow.passed === true && after.photos.length > calibrated.length) {
      throw new Error('只标定 1 张却判机位通过：pose 门禁被绕过');
    }
    logLine(`[calib] 机位门禁：pose.passed=${poseNow?.passed ?? 'n/a'} measured=${poseNow?.measured ?? 'n/a'} assumed=${poseNow?.assumed?.length ?? 'n/a'}`);

    // 持久化：新建 ctx 重读清单，calibrated 条目必须还在（不是内存里改一下就完）
    const ctx2 = createLoopContext({ repoRoot: ROOT, workRoot: tmp, sessionId, opts: {} });
    const reread = JSON.parse(fs.readFileSync(ctx2.manifestFile, 'utf8'));
    const persisted = reread.photos.filter((p) => p.poseSource === 'calibrated');
    if (!persisted.length) throw new Error('重读清单后 calibrated 条目消失（未持久化）');
    const status = summarizeSession(ctx2, { stage: null });
    const poseAfter = status.pose ?? null;
    if (poseAfter?.measured < 1) throw new Error(`summarizeSession 的 pose.measured=${poseAfter?.measured}，与清单里 ${persisted.length} 条 calibrated 不符`);
    logLine(`[calib] 持久化 + 状态重算：calibrated=${persisted.length}、pose.measured=${poseAfter.measured}、loopState=${status.loopState}`);

    return {
      photoId: target.id,
      photoFile: target.file,
      width: CALIB_WIDTH,
      calibrateMs,
      cacheHit,
      cacheFile,
      fingerprint,
      best: res.best,
      top: Array.isArray(res.top) ? res.top.slice(0, 3) : [],
      calibratedCount: calibrated.length,
      writtenBack: { id: c0.id, roll: c0.roll, azimuth: c0.azimuth, elevation: c0.elevation },
      posePassed: poseNow?.passed ?? null,
      poseMeasured: poseAfter.measured,
      persisted: true,
      loopState: status.loopState,
    };
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

// ------------------------------------------------------------------ 02 真实 PDF 导出

/**
 * 真实 `booklet` 导出 + PDF 体检：
 *   · `cli/brickkit.mjs booklet` 走 Chromium `page.pdf({ printBackground: true, preferCSSPageSize: true })`；
 *   · 期望 A4 横向 = 842×595 pt（±2pt 容差，`preferCSSPageSize` 由 CSS `@page` 决定）；
 *   · 页数 ≥ 2（封面/步骤页），且能被 pdfjs 解析（不是 0 字节 / 损坏文件）。
 *
 * 用 GT v10 模型（真实 88 件），与基准同一份输入，避免「拿小样本糊过去」。
 */
async function pdfCheck(logLine) {
  const outFile = path.join(OUT_DIR, 'booklet.pdf');
  const entry = run('02a', 'booklet', process.execPath, [
    'cli/brickkit.mjs', 'booklet', MODEL_REL, '-o', path.relative(ROOT, outFile),
  ], { timeout: TIMEOUT_MS });
  if (!entry.ok) throw new Error(`booklet 导出失败：exit ${entry.exitCode}（见 ${entry.log}）`);
  if (!fs.existsSync(outFile)) throw new Error('booklet 没有产出 PDF 文件');
  const bytes = fs.statSync(outFile).size;
  if (bytes < 10_000) throw new Error(`PDF 只有 ${bytes} B，不像真实图纸`);
  logLine(`[pdf] 产物 ${path.relative(ROOT, outFile)}（${bytes} B）`);

  const pdfjsEntry = path.join(ROOT, 'node_modules', 'pdfjs-dist', 'legacy', 'build', 'pdf.mjs');
  if (!fs.existsSync(pdfjsEntry)) throw new Error('未安装 pdfjs-dist（npm install pdfjs-dist），无法核对页数/纸张');
  const pdfjs = await import(pathToFileURL(pdfjsEntry).href);
  const doc = await pdfjs.getDocument({ data: new Uint8Array(fs.readFileSync(outFile)), disableFontFace: true }).promise;
  const numPages = doc.numPages;
  if (numPages < 2) throw new Error(`PDF 只有 ${numPages} 页，不像真实拼装图纸`);
  const page1 = await doc.getPage(1);
  const vp = page1.getViewport({ scale: 1 });
  logLine(`[pdf] 解析成功：${numPages} 页；第 1 页 ${vp.width.toFixed(1)}×${vp.height.toFixed(1)} pt`);
  // A4 横向 842×595pt；允许 ±3pt（CSS 像素取整）
  const landscape = Math.abs(vp.width - 842) <= 3 && Math.abs(vp.height - 595) <= 3;
  const portrait = Math.abs(vp.width - 595) <= 3 && Math.abs(vp.height - 842) <= 3;
  if (!landscape && !portrait) {
    throw new Error(`纸张尺寸既不是 A4 横向 842×595 也不是纵向 595×842：${vp.width.toFixed(1)}×${vp.height.toFixed(1)}`);
  }
  // 逐页可解析（防「首页能读、后面损坏」）
  for (let p = 2; p <= Math.min(numPages, 4); p += 1) {
    const pg = await doc.getPage(p);
    const v = pg.getViewport({ scale: 1 });
    if (!(v.width > 100 && v.height > 100)) throw new Error(`第 ${p} 页尺寸异常：${v.width}×${v.height}`);
  }
  return {
    file: path.relative(ROOT, outFile).split(path.sep).join('/'),
    bytes,
    sha256: sha256Of(fs.readFileSync(outFile)),
    numPages,
    page1: { widthPt: +vp.width.toFixed(2), heightPt: +vp.height.toFixed(2), orientation: landscape ? 'A4-landscape' : 'A4-portrait' },
  };
}

// ------------------------------------------------------------------ 03 交付门禁

function httpJson(baseUrl, method, urlPath, body = null) {
  const url = new URL(urlPath, baseUrl);
  const payload = body === null ? null : Buffer.from(JSON.stringify(body), 'utf8');
  return new Promise((resolve, reject) => {
    const req = http.request({
      method, hostname: url.hostname, port: url.port, path: `${url.pathname}${url.search}`,
      headers: payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {},
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(buf.toString('utf8')); } catch { json = null; }
        resolve({ status: res.statusCode, headers: res.headers, body: json, text: buf.toString('utf8') });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/**
 * 交付门禁验证（产品完整性决策）：
 *   A. GT4 真会话（4/14 张）：`check-photos.complete===false` → `delivery.formal===false`，
 *      `exportGate.passed` 可以为 true（它是回归样本），但导出消息必须写明「非正式交付」；
 *      HTTP `/api/status` 与页面必须显示 nonFormal，不得出现「正式/complete」。
 *   B. 构造 `check-photos.complete===true` 的会话（把 check 文件写成 complete:true，模拟齐备拍摄）：
 *      `delivery.formal===true`；这是**唯一**能判正式交付的条件（不是靠改 model id / 文件名）。
 *   C. complete:false 但 exportGate 全过时，`evaluateDeliveryGate` 必须返回 formal:false（单测级断言）。
 *   D. `manifest.expectation.diff.requireGate` 必须为 true：改成 false 时 `validateManifestShape` 必须拒绝。
 */
async function gateCheck(logLine) {
  const detail = { gtDraft: null, completeSession: null, unit: null, requireGate: null };

  // ---- C + D：纯函数/校验（不依赖浏览器与慢命令）
  const okGate = { passed: true, reasons: [] };
  const draft = evaluateDeliveryGate({ exportGate: okGate, evidence: { complete: false } });
  if (draft.formal !== false) throw new Error('complete:false 时 evaluateDeliveryGate 必须 formal=false');
  if (!draft.reasons.length) throw new Error('complete:false 必须给出原因');
  const formal = evaluateDeliveryGate({ exportGate: okGate, evidence: { complete: true } });
  if (formal.formal !== true) throw new Error('complete:true + exportGate 全过时必须 formal=true');
  const blocked = evaluateDeliveryGate({ exportGate: { passed: false, reasons: ['x'] }, evidence: { complete: true } });
  if (blocked.formal !== false) throw new Error('exportGate 未通过时 formal 必须为 false（否则「结构/视觉没过」也能算正式交付）');
  if (!blocked.reasons.includes('x')) throw new Error('exportGate 的原因必须合并进 delivery.reasons（不能只给一句笼统结论）');
  detail.unit = { draftFormal: draft.formal, formalFormal: formal.formal, blockedFormal: blocked.formal, blockedReasons: blocked.reasons };
  logLine(`[gate] 单元判定：complete:false→formal=${draft.formal}；complete:true→formal=${formal.formal}；exportGate=false→formal=${blocked.formal}`);

  const manifest = readJson(path.join(ROOT, MANIFEST_REL));
  validateManifestShape(manifest);
  const tampered = JSON.parse(JSON.stringify(manifest));
  tampered.expectation.diff.requireGate = false;
  let rejected = false;
  try { validateManifestShape(tampered); } catch { rejected = true; }
  if (!rejected) throw new Error('requireGate=false 的 manifest 必须被 validateManifestShape 拒绝（不允许「写了但不生效」）');
  detail.requireGate = { manifestValue: manifest.expectation.diff.requireGate, falseRejected: rejected };
  logLine('[gate] requireGate：真 manifest=true；改成 false 被校验拒绝 ✓');

  // ---- A：GT4 真会话（真实 check-photos，4/14）
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-delivery-gate-'));
  let server = null;
  try {
    const sessionId = 'gt-draft';
    const sessionDir = path.join(tmp, 'work', sessionId);
    fs.mkdirSync(path.join(sessionDir, 'photos'), { recursive: true });
    fs.mkdirSync(path.join(sessionDir, 'loop'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, MODEL_REL), path.join(sessionDir, 'model.brick.json'));
    const gt = readJson(path.join(ROOT, GT_MANIFEST_REL));
    for (const p of gt.photos) {
      fs.copyFileSync(path.join(ROOT, GT_PHOTO_DIR_REL, p.file), path.join(sessionDir, 'photos', p.file));
    }
    writeJsonAtomic(path.join(sessionDir, 'loop', 'photos.json'), gt);

    const ctx = createLoopContext({ repoRoot: ROOT, workRoot: tmp, sessionId, opts: {} });
    // 服务端的页面路径是 `<root>/dist/viewer.html`；临时 root 里必须有这份构建产物，
    // 否则 /api/status 正常但页面 500（本步骤要验页面文案，不能靠「服务能起」冒充）。
    fs.mkdirSync(path.join(tmp, 'dist'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'dist', 'viewer.html'), path.join(tmp, 'dist', 'viewer.html'));
    // 真实 check-photos（CLI 子进程），产出 loop/photos.check.json
    const inspect = await runStage(ctx, 'inspect', { force: true });
    if (inspect.status !== 'ok') throw new Error(`inspect 失败：${inspect.error?.code || ''} ${inspect.error?.message || ''}`);
    const check = readJson(ctx.checkFile);
    if (check.complete !== false) throw new Error(`夹具前提失败：GT4 的 check-photos.complete 应为 false，实得 ${check.complete}`);
    logLine(`[gate] GT4 真实 check-photos：complete=${check.complete} have=${check.have?.length}/${check.total} missing=${check.missing?.length}`);

    const status = summarizeSession(ctx, { stage: null });
    if (status.delivery?.formal !== false) throw new Error(`GT4 必须 nonFormal，实得 delivery.formal=${status.delivery?.formal}`);
    if (!status.delivery.reasons.some((r) => /机位覆盖不完整/.test(r))) {
      throw new Error(`nonFormal 原因必须点名机位覆盖：${JSON.stringify(status.delivery.reasons)}`);
    }
    logLine(`[gate] summarizeSession：loopState=${status.loopState} exportGate=${status.exportGate.passed} delivery.formal=${status.delivery.formal}`);

    // 导出：草稿允许产出，但消息必须写明「非正式交付」
    const exp = await runStage(ctx, 'export', { force: true, quiet: true });
    const expMsg = exp.summary?.message ?? exp.error?.message ?? '';
    if (exp.status === 'ok') {
      if (exp.delivery?.formal !== false) throw new Error('GT4 导出若成功必须标 nonFormal');
      if (!/非正式交付/.test(expMsg)) throw new Error(`GT4 导出消息必须写明「非正式交付」，实得：${expMsg}`);
      detail.gtDraft = { exportStatus: exp.status, deliveryFormal: false, message: expMsg.slice(0, 300), artifacts: (exp.artifacts || []).length };
      logLine('[gate] GT4 导出：已产出草稿，消息明确「非正式交付」✓');
    } else {
      // 被 gate 拦也算正确（更严格），但必须不是「成功」
      detail.gtDraft = { exportStatus: exp.status, code: exp.error?.code ?? null, message: expMsg.slice(0, 300) };
      logLine(`[gate] GT4 导出被拦（${exp.status}/${exp.error?.code ?? ''}）——同样是正确结论`);
    }

    // HTTP：/api/status 的 delivery 字段与页面文案
    server = createSessionServer({
      root: tmp, sessionId, executors: createPhotoLoopExecutors(), pollIntervalMs: 200,
      allowTaskRun: true, log: { log() {}, warn() {}, error() {} },
    });
    await new Promise((resolve, reject) => {
      server.server.once('error', reject);
      server.server.listen(0, '127.0.0.1', resolve);
    });
    const baseUrl = `http://127.0.0.1:${server.server.address().port}`;
    const st = await httpJson(baseUrl, 'GET', '/api/status');
    if (st.status !== 200) throw new Error(`/api/status 状态码 ${st.status}`);
    const body = st.body || {};
    if (body.delivery?.formal !== false) throw new Error(`/api/status 必须暴露 delivery.formal=false，实得 ${JSON.stringify(body.delivery)}`);
    if (body.loopState === 'completed' && body.delivery.formal === true) throw new Error('completed 与 formal=true 不得同时出现（GT4 不完整）');
    logLine(`[gate] /api/status：loopState=${body.loopState} exportGate=${body.exportGate?.passed} delivery.formal=${body.delivery?.formal}`);
    detail.gtDraft.http = { loopState: body.loopState, exportGatePassed: body.exportGate?.passed, deliveryFormal: body.delivery?.formal };

    // 页面：不能出现「正式交付 / 全部机位齐备」这类正面结论
    const chromium = findChromium();
    if (!chromium) throw new Error('缺少 Chrome/Edge/CHROMIUM_PATH，无法验证页面文案（不得跳过）');
    const { chromium: pw } = await import('playwright');
    const browser = await pw.launch({ executablePath: chromium, headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
      const errors = [];
      page.on('pageerror', (e) => errors.push(String(e)));
      await page.goto(`${baseUrl}/`, { waitUntil: 'load' });
      await page.waitForSelector('#session-loop:not([hidden])', { timeout: 30000 });
      await page.waitForTimeout(1200);
      const text = await page.locator('body').innerText();
      // P1-3：正则必须匹配**实际**正式文案（`src/viewer/session.js` 的
      // 「交付性质：正式交付（机位覆盖齐备且结构/视觉门禁全过）。」），旧正则
      // `/正式交付通过|全部机位齐备/` 匹配不到它，于是「GT4 页面误显示正式」也能通过。
      const FORMAL_RE = /交付性质：正式交付|正式交付（机位覆盖齐备|全部机位齐备|正式交付通过/i;
      if (FORMAL_RE.test(text)) {
        throw new Error('页面出现了「正式交付/机位齐备」的正面结论（GT4 不完整）');
      }
      // 并且必须**正向断言**交付标记是 draft（旧实现只 log 不断言，且 hasFormalClaim 硬编码 false）。
      const deliveryChip = await page.evaluate(() => {
        const el = document.querySelector('#sl-delivery') || document.querySelector('[data-delivery]');
        return el
          ? { text: el.textContent, state: el.dataset?.delivery ?? el.dataset?.state ?? null, hidden: el.hidden === true }
          : null;
      });
      if (!deliveryChip) throw new Error('页面缺少 #sl-delivery 交付标记（status.delivery 存在时必须渲染）');
      if (deliveryChip.state !== 'draft') throw new Error(`GT4 页面的交付标记必须是 draft，实得 ${JSON.stringify(deliveryChip)}`);
      if (!/非正式交付/.test(deliveryChip.text || '')) throw new Error(`草稿文案必须写明「非正式交付」，实得：${deliveryChip.text}`);
      logLine(`[gate] 页面交付标记：data-delivery=${deliveryChip.state} 文案「${String(deliveryChip.text).slice(0, 90)}…」✓`);
      detail.gtDraft.page = { errors, deliveryChip, hasFormalClaim: false };
      if (errors.length) throw new Error(`页面有未捕获异常：${errors.join(' | ')}`);
    } finally {
      await browser.close().catch(() => {});
    }
    await server.close();
    server = null;

    // ---- A2（P0-1）：把缺位写进 skipped 也不能把 GT4 抬成 complete
    {
      const tmp3 = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-delivery-skip-'));
      try {
        const sid = 'gt-skip';
        const sd = path.join(tmp3, 'work', sid);
        fs.mkdirSync(path.join(sd, 'photos'), { recursive: true });
        fs.mkdirSync(path.join(sd, 'loop'), { recursive: true });
        fs.copyFileSync(path.join(ROOT, MODEL_REL), path.join(sd, 'model.brick.json'));
        for (const p of gt.photos) fs.copyFileSync(path.join(ROOT, GT_PHOTO_DIR_REL, p.file), path.join(sd, 'photos', p.file));
        // 把 GT4 缺的槽位全部塞进 skipped（一半带 reason、一半不带），并发一处非白名单槽位
        const PHOTO_SLOTS_IDS = ['orbit-0', 'orbit-45', 'orbit-90', 'orbit-135', 'orbit-180', 'orbit-225', 'orbit-270', 'orbit-315', 'flat-0', 'flat-90', 'flat-180', 'flat-270', 'top', 'bottom'];
        const patched = JSON.parse(JSON.stringify(gt));
        patched.skipped = PHOTO_SLOTS_IDS.map((slot, i) => (i % 2 ? { slot, reason: '补拍不到' } : { slot }));
        writeJsonAtomic(path.join(sd, 'loop', 'photos.json'), patched);
        const ctx3 = createLoopContext({ repoRoot: ROOT, workRoot: tmp3, sessionId: sid, opts: {} });
        const ins = await runStage(ctx3, 'inspect', { force: true, quiet: true });
        if (ins.status !== 'ok') throw new Error(`skipped 夹具的 inspect 失败：${ins.error?.code || ''} ${ins.error?.message || ''}`);
        const chk = readJsonFile(ctx3.checkFile);
        if (chk.complete === true) throw new Error('把缺位写进 skipped 之后 check-photos 变成了 complete —— P0-1 绕过复活');
        const st3 = summarizeSession(ctx3, { stage: null });
        if (st3.delivery?.formal === true) throw new Error('skipped 抬出了正式交付 —— P0-1 绕过复活');
        const invalid = (chk.warnings || []).filter((w) => w.code === 'skip-invalid').length;
        detail.skipBypass = { checkComplete: chk.complete, invalidSkips: invalid, deliveryFormal: st3.delivery?.formal ?? null };
        logLine(`[gate] skipped 不能抬成 complete：check.complete=${chk.complete}、skip-invalid=${invalid}、delivery.formal=${st3.delivery?.formal} ✓`);
      } finally {
        fs.rmSync(tmp3, { recursive: true, force: true });
      }
    }

    // ---- A3（P0-2）：无输入绑定的旧 check.json 不被采信
    {
      const tmp4 = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-delivery-unbound-'));
      try {
        const sid = 'gt-unbound';
        const sd = path.join(tmp4, 'work', sid);
        fs.mkdirSync(path.join(sd, 'photos'), { recursive: true });
        fs.mkdirSync(path.join(sd, 'loop'), { recursive: true });
        fs.copyFileSync(path.join(ROOT, MODEL_REL), path.join(sd, 'model.brick.json'));
        for (const p of gt.photos) fs.copyFileSync(path.join(ROOT, GT_PHOTO_DIR_REL, p.file), path.join(sd, 'photos', p.file));
        writeJsonAtomic(path.join(sd, 'loop', 'photos.json'), gt);
        // 上一批留下的「14 机位齐备」结论，无 _binding
        writeJsonAtomic(path.join(sd, 'loop', 'photos.check.json'), { complete: true, total: 14, have: [], missing: [], warnings: [], missingFiles: [] });
        const ctx4 = createLoopContext({ repoRoot: ROOT, workRoot: tmp4, sessionId: sid, opts: {} });
        const st4 = summarizeSession(ctx4, { stage: null });
        if (st4.delivery?.formal === true) throw new Error('无绑定的旧 check.json 放出了正式交付 —— P0-2 绕过复活');
        if (st4.evidence?.checkBinding !== 'unbound') throw new Error(`旧 check.json 应判 unbound，实得 ${st4.evidence?.checkBinding}`);
        detail.unboundCheck = { checkBinding: st4.evidence.checkBinding, deliveryFormal: st4.delivery?.formal ?? null };
        logLine(`[gate] 无绑定 check.json：checkBinding=${st4.evidence.checkBinding}、delivery.formal=${st4.delivery?.formal} ✓`);
      } finally {
        fs.rmSync(tmp4, { recursive: true, force: true });
      }
    }

    // ---- A4（产品语义）：未结算纠正 / 过期 applied 都不得正式交付
    {
      const tmp5 = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-delivery-corr-'));
      try {
        const sid = 'corr';
        const sd = path.join(tmp5, 'work', sid);
        fs.mkdirSync(path.join(sd, 'photos'), { recursive: true });
        fs.mkdirSync(path.join(sd, 'loop'), { recursive: true });
        fs.copyFileSync(path.join(ROOT, MODEL_REL), path.join(sd, 'model.brick.json'));
        for (const p of gt.photos) fs.copyFileSync(path.join(ROOT, GT_PHOTO_DIR_REL, p.file), path.join(sd, 'photos', p.file));
        writeJsonAtomic(path.join(sd, 'loop', 'photos.json'), gt);
        const ctx5 = createLoopContext({ repoRoot: ROOT, workRoot: tmp5, sessionId: sid, opts: {} });
        // 机位齐备（把 check 结论改成 complete:true 并带绑定，只为验证「纠正」这一条变量）
        const b5 = currentBindings(ctx5);
        writeJsonAtomic(path.join(sd, 'loop', 'photos.check.json'), {
          complete: true, total: 14, have: [], missing: [], warnings: [], missingFiles: [],
          _binding: {
            manifestDigest: b5.manifestDigest, photoHash: b5.photoHash, modelSha: b5.modelSha,
            // 必须与当前模型的机关集合一致（复核阻断 2）：否则会被判 stale。
            mechanismsDigest: mechanismsDigestOf(readJsonFile(path.join(sd, 'model.brick.json'))),
          },
        });
        // 补 validate/diff 证据（绑定当前模型+照片），把变量限定在「纠正」上
        const ids = ['lantern_gt_base_ortho', 'lantern_gt_side_flat_1', 'lantern_gt_side_flat_2', 'lantern_gt_top_ortho'];
        const runFixture = (rid, stage, file, body) => {
          const dir = path.join(sd, 'runs', rid);
          fs.mkdirSync(dir, { recursive: true });
          writeJsonAtomic(path.join(dir, 'run.json'), {
            schemaVersion: 'photo-loop-run/1', runId: rid, stage, status: 'ok',
            startedAt: '2026-01-01T00:00:00.000Z', endedAt: '2026-01-01T00:00:01.000Z', pid: process.pid,
            inputDigest: 'delivery', inputs: [], bindings: {
              modelSha: b5.modelSha, modelN: b5.modelN, photoHash: b5.photoHash, photoCount: b5.photoCount, manifestDigest: b5.manifestDigest,
            },
            outputs: [], commands: [], exitCode: 0, error: null, nextStage: null,
          });
          writeJsonAtomic(path.join(dir, file), body);
        };
        runFixture('v-corr', 'validate', 'validate.json', { evaluation: { ok: true, errors: 0, errorCodes: [], warnings: 0, structural: [], structuralTotal: 0, advisories: [] } });
        runFixture('d-corr', 'diff', 'diff.summary.json', { evaluation: {
          ok: true, score: 0.93, threshold: 0.6, gatePassed: true, minPhotoScore: 0.92, failedViews: [],
          scoredPhotos: ids.length, nonDegraded: ids.length, degraded: [], validPhotoIds: ids, missingPhotoIds: [], reasons: [],
        } });

        // 造一条 open 纠正
        fs.writeFileSync(path.join(sd, 'corrections.ndjson'), `${JSON.stringify({
          at: '2026-01-01T00:00:00.000Z', seq: 1, session: sid, partId: 'p070', comment: '未处理',
          correctionKey: '2026-01-01T00:00:00.000Z|p070', idempotencyKey: 'open-1',
        })}
`);
        const st5 = summarizeSession(ctx5, { stage: null });
        if (st5.corrections?.openUnresolved !== 1) throw new Error(`openUnresolved 应为 1，实得 ${st5.corrections?.openUnresolved}`);
        if (st5.delivery?.formal === true) throw new Error('有未解决纠正时 delivery.formal 不得为 true');
        if (st5.loopState === 'completed') throw new Error('有未解决纠正时 loopState 不得 completed');
        if (!st5.delivery.reasons.some((r) => /未解决/.test(r))) throw new Error(`delivery 原因必须点名未解决纠正：${JSON.stringify(st5.delivery.reasons)}`);

        // 结算成 rejected → 应可 completed / formal（机位齐备 + 纠正已结算）
        const sha5 = ctx5.store ? ctx5.store.getVersions().model.sha : null;
        fs.writeFileSync(path.join(sd, 'corrections.resolution.ndjson'), `${JSON.stringify({
          at: '2026-01-01T00:00:01.000Z', correctionKey: '2026-01-01T00:00:00.000Z|p070', idempotencyKey: 'open-1',
          status: 'rejected', by: 'delivery', modelShaBefore: sha5, modelShaAfter: sha5,
        })}
`);
        const st6 = summarizeSession(ctx5, { stage: null });
        if (st6.corrections?.openUnresolved !== 0) throw new Error('结算后 openUnresolved 应为 0');
        if (st6.delivery?.formal !== true) throw new Error(`结算后应可正式交付，reasons=${JSON.stringify(st6.delivery?.reasons)}`);

        // 过期 applied：resolution 指向旧 sha → 又不得 formal
        const staleSha = 'b'.repeat(64);
        fs.writeFileSync(path.join(sd, 'corrections.resolution.ndjson'), `${JSON.stringify({
          at: '2026-01-01T00:00:01.000Z', correctionKey: '2026-01-01T00:00:00.000Z|p070', idempotencyKey: 'open-1',
          status: 'applied', by: 'delivery', modelShaBefore: staleSha, modelShaAfter: staleSha,
        })}
`);
        const st7 = summarizeSession(ctx5, { stage: null });
        if (st7.corrections?.staleApplied !== 1) throw new Error(`staleApplied 应为 1，实得 ${st7.corrections?.staleApplied}`);
        if (st7.delivery?.formal === true) throw new Error('applied 只到旧版本时不得正式交付');
        if (!st7.delivery.reasons.some((r) => /无法证明其修改仍在当前模型/.test(r))) throw new Error(`原因必须点名「无法证明仍在当前模型」：${JSON.stringify(st7.delivery.reasons)}`);
        // needs-photo / 非法 status / 连续 applied / 确认入口（复核阻断 1、4、5）
        {
          fs.writeFileSync(path.join(sd, 'corrections.resolution.ndjson'), `${JSON.stringify({
            at: '2026-01-01T00:00:01.000Z', correctionKey: '2026-01-01T00:00:00.000Z|p070', idempotencyKey: 'open-1',
            status: 'needs-photo', by: 'delivery', modelShaBefore: sha5, modelShaAfter: sha5,
          })}
`);
          const stNp = summarizeSession(ctx5, { stage: null });
          if (stNp.corrections?.openUnresolved !== 1) throw new Error(`needs-photo 必须计入未解决，实得 ${stNp.corrections?.openUnresolved}`);
          if (stNp.delivery?.formal === true) throw new Error('needs-photo 不得正式交付');

          // 非法 status：不得被当终态解除门禁
          fs.writeFileSync(path.join(sd, 'corrections.resolution.ndjson'), `${JSON.stringify({
            at: '2026-01-01T00:00:01.000Z', correctionKey: '2026-01-01T00:00:00.000Z|p070', idempotencyKey: 'open-1',
            status: 'done', by: 'external', note: '非法状态',
          })}
`);
          const stBad = summarizeSession(ctx5, { stage: null });
          if (stBad.corrections?.openUnresolved !== 1) throw new Error(`非法 status 必须计入未解决，实得 ${stBad.corrections?.openUnresolved}`);
          if (stBad.corrections?.invalidResolutions !== 1) throw new Error(`invalidResolutions 应为 1，实得 ${stBad.corrections?.invalidResolutions}`);
          if (stBad.delivery?.formal === true) throw new Error('非法 status 不得解除交付门禁');
          logLine('[gate] needs-photo / 非法 status 都计入未解决、均不得 formal ✓');
        }

        detail.correctionSemantics = {
          open: { openUnresolved: st5.corrections.openUnresolved, loopState: st5.loopState, formal: st5.delivery.formal },
          resolved: { openUnresolved: st6.corrections.openUnresolved, loopState: st6.loopState, formal: st6.delivery.formal },
          staleApplied: { staleApplied: st7.corrections.staleApplied, loopState: st7.loopState, formal: st7.delivery.formal },
        };
        logLine('[gate] 纠正语义：open→不得 completed/formal；结算后→completed/formal；applied 过期→又不得 formal ✓');
      } finally {
        fs.rmSync(tmp5, { recursive: true, force: true });
      }
    }

    // ---- B：构造 complete:true 的会话（模拟机位齐备），正式交付应放行
    const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-delivery-complete-'));
    try {
      const sid = 'gt-complete';
      const sd = path.join(tmp2, 'work', sid);
      fs.mkdirSync(path.join(sd, 'photos'), { recursive: true });
      fs.mkdirSync(path.join(sd, 'loop'), { recursive: true });
      fs.copyFileSync(path.join(ROOT, MODEL_REL), path.join(sd, 'model.brick.json'));
      for (const p of gt.photos) fs.copyFileSync(path.join(ROOT, GT_PHOTO_DIR_REL, p.file), path.join(sd, 'photos', p.file));
      writeJsonAtomic(path.join(sd, 'loop', 'photos.json'), gt);
      // 复制真实 check 结论，只把 complete 置 true、missing 清空（模拟「用户补齐了机位」）
      writeJsonAtomic(path.join(sd, 'loop', 'photos.check.json'), { ...check, complete: true, missing: [] });
      const ctx2 = createLoopContext({ repoRoot: ROOT, workRoot: tmp2, sessionId: sid, opts: {} });
      const ev = collectPhotoEvidence(ctx2);
      // P1-2：必须用**真实** evaluateExportGate，而不是硬编码 {passed:true}。
      // 否则「判据单测通过」会被误读成「齐备会话真能正式交付」。
      const b2 = currentBindings(ctx2);
      const realGate = evaluateExportGate({
        pose: { passed: true }, modelPresent: true, reconstruction: null,
        validateRun: { runId: 'fixture-validate' }, diffRun: { runId: 'fixture-diff' },
        validation: { ok: true }, diff: { ok: true, validPhotoIds: ev.requiredPhotoIds || [], missingPhotoIds: [] },
        bindings: b2, evidence: ev.evidence, requiredPhotoIds: ev.requiredPhotoIds,
      });
      if (!realGate.passed) throw new Error(`齐备会话的真实 exportGate 不应被 evidence 拦下，实得：${JSON.stringify(realGate.reasons)}`);
      const d = evaluateDeliveryGate({ exportGate: realGate, evidence: ev.evidence });
      if (d.formal !== true) throw new Error(`complete:true 且真实 exportGate 全过时必须 formal=true，实得 ${JSON.stringify(d)}`);
      detail.completeSession = {
        deliveryFormal: d.formal, complete: ev.evidence.complete,
        photoCountExpected: ev.evidence.photoCountExpected, realExportGate: realGate.passed,
        requiredPhotoIds: ev.requiredPhotoIds?.length ?? 0,
      };
      logLine('[gate] 齐备会话（complete:true + 真实 exportGate）：delivery.formal=true ✓');
    } finally {
      fs.rmSync(tmp2, { recursive: true, force: true });
    }
    return detail;
  } finally {
    if (server) { try { await server.close(); } catch { /* ignore */ } }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ------------------------------------------------------------------ main

async function main() {
  log(`[delivery] 输出目录：${path.relative(ROOT, OUT_DIR)}`);
  log(`[delivery] node ${process.version}；${process.platform} ${process.arch}；校准宽度 ${CALIB_WIDTH}px；单步超时 ${TIMEOUT_MS / 60000} 分钟`);

  for (const step of selected) {
    if (step.id === '01') await inProcess(step.id, step.name, calibCheck);
    else if (step.id === '02') await inProcess(step.id, step.name, pdfCheck);
    else if (step.id === '03') await inProcess(step.id, step.name, gateCheck);
  }

  const allOk = results.every((r) => r.ok);
  const partial = notRun.length > 0;
  const manifest = readJson(path.join(ROOT, MANIFEST_REL));
  const anchor = readExpectationAnchor(path.join(ROOT, MANIFEST_REL));
  const summary = {
    kind: 'photo-loop-delivery-validation',
    generatedAt: new Date().toISOString(),
    node: process.version,
    platform: `${process.platform} ${process.arch}`,
    cwd: ROOT,
    outDir: path.relative(ROOT, OUT_DIR).split(path.sep).join('/'),
    partial,
    requested: selected.map((s) => `${s.id}:${s.name}`),
    notRun: notRun.map((s) => `${s.id}:${s.name}`),
    note: partial
      ? '--only 定向检查：未执行全部交付步骤，不得作为交付验收'
      : '校准链 / PDF 导出 / 交付门禁三条全部执行；任一失败即 allOk=false',
    expectation: {
      digest: expectationDigest(manifest),
      manifestRecorded: manifest.expectationDigest,
      anchor: anchor.digest,
      anchorFile: anchor.file,
      requireGate: manifest.expectation.diff.requireGate,
    },
    bindingSlots: checkBindingSlots(manifest),
    commands: results,
    allOk,
    deliveryEligible: allOk && !partial,
  };
  const summaryFile = path.join(OUT_DIR, 'summary.json');
  fs.writeFileSync(summaryFile, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  log(`\n[delivery] ${allOk ? 'PASS' : 'FAIL'}${partial ? `（PARTIAL：未执行 ${summary.notRun.join(', ')}）` : ''}`);
  log(`[delivery] 摘要：${path.relative(ROOT, summaryFile)}`);
  return allOk ? 0 : 1;
}

main().then((code) => { process.exitCode = code; }).catch((err) => {
  process.stderr.write(`[delivery] 未捕获异常：${err?.stack || err}\n`);
  process.exitCode = 2;
});
