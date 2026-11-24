#!/usr/bin/env node
// tools/photo-loop-final-verify.mjs —— 照片闭环**最终一体化验收**（一次性、可复核、无 shell）。
//
// 为什么要有它：照片闭环的验收横跨构建、基准指纹、真实 HTTP 回环、真实浏览器与全量测试。
// 这些步骤此前散落在多个人工命令里，「跑过一部分就当成全过了」是最容易发生的误报。本脚本把它们
// 串成一条命令，逐步记录 **命令 / 退出码 / 耗时 / 完整 stdout+stderr / 实际覆盖**，
// 并把 JSON 摘要落盘；任何一步失败、跳过或未能真正执行都会让整体失败。
//
// ── 步骤（顺序固定，缺一不可）────────────────────────────────────────────
//   01 build            node build.mjs（生成 dist/viewer.html，基准会绑定它）
//   02 hash:pre-freeze  bench --only hash（构建后先看漂移，仅记录，不作判定）
//   03 freeze:bindings  bench --freeze --reason "…"（**只登记合法代码/产物绑定**，绝不改判定标准）
//   04 hash:post-freeze bench --only hash（必须 exit 0：证明 freeze 后零漂移、digest 一致）
//   05 bench:full       bench 完整 V1（9 个测量阶段，含 4 条负样本；约 4–6 分钟）
//   06 acceptance       tools/photo-loop-acceptance.mjs（真实 HTTP 端到端，含真实 diff）
//   07 browser:page     真浏览器打开 **本次构建** 的 dist/viewer.html（HTTP 服务，Playwright）：
//                       上传去重 → 用户纠正 → 任务执行 → 产物下载 → 换版后旧产物被拒 →
//                       刷新/重载恢复。不是静态 HTML 读取，也不是 mock DOM。
//   08 tests:full       node --test --test-concurrency=2 <显式枚举的 test/*.test.mjs>
//
// ── freeze/verify 分离（硬约束）──────────────────────────────────────────
//   · 构建会改变被基准绑定的 dist/viewer.html，所以顺序必须是「先构建 → 再登记绑定 → 再验证」。
//   · freeze **不使用** `--accept-expectation-change`：基准 runner 自带的闸门会在
//     expectationDigest 缺失/变化时直接拒绝冻结，本脚本再把冻结前后的 digest 复算一遍要求相等。
//     任何期望、阈值、负样本期望的变化都会让本脚本失败，而不是被「刷新绑定」顺手接受。
//   · 只有**代码/产物**类绑定允许被重新钉住（dist/、src/、test/、bench/、docs/、cli/、tools/）。
//     模型、照片、负样本模型、目录类绑定一旦变化 → 直接失败（那是输入变了，不是登记）。
//   · manifest 不绑定自身（自指无法收敛），其字节由每轮报告的 manifest.blob 记录。
//
// ── 用法与退出码 ────────────────────────────────────────────────────────
//   node tools/photo-loop-final-verify.mjs                    # 全量（唯一算验收的调用）
//   node tools/photo-loop-final-verify.mjs --only 01,07       # 定向检查（summary 标 partial）
//   node tools/photo-loop-final-verify.mjs --out-dir out/photo-loop-final-validation
//   退出码：0 = 全部执行且全部通过；1 = 任一步失败；2 = 用法/环境错误（含缺浏览器）。
//   `--only` 模式下即使所选步骤全过也返回 0，但 summary.partial=true 且 notRun 列出未执行项 ——
//   不能把它当成全量验收。

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createSessionServer } from '../src/core/session-server.js';
import { createPhotoLoopExecutors } from './photo-loop-executors.mjs';
import { createLoopContext, currentBindings, readJsonFile, summarizeSession } from './photo-loop.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, '..');
const MANIFEST_REL = 'bench/manifests/lantern-gt.v1.json';
const GT_MANIFEST = path.join(ROOT, 'examples', 'lantern.photos.gt.json');
const GT_PHOTO_DIR = path.join(ROOT, 'examples', 'lantern-photos-gt');
const MODEL_FILE = path.join(ROOT, 'examples', 'lantern.reconstructed.v10.brick.json');

const argv = process.argv.slice(2);
// 帮助里同时写了 `-h` 与 `--help`：两者都必须识别（旧实现只匹配 `--h`/`--help`，
// 于是 `-h` 会直接启动全量验收——复核 P2-2 实测踩到）。
const hasFlag = (name) => (name === 'help' ? (argv.includes('--help') || argv.includes('-h')) : argv.includes(`--${name}`));
const flagValue = (name, def = null) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] !== undefined && !String(argv[i + 1]).startsWith('--') ? argv[i + 1] : def;
};

if (hasFlag('help')) {
  process.stdout.write(`用法：node tools/photo-loop-final-verify.mjs [--only 01,02] [--out-dir <dir>]

  步骤：01 build / 02 hash:pre-freeze / 03 freeze:bindings / 04 hash:post-freeze
        / 05 bench:full / 06 acceptance / 07 browser:page / 08 tests:full / 09 delivery
  09 delivery 委托 tools/photo-loop-delivery-verify.mjs：真实校准链（calibratePhoto→roll 写回→持久化）、
             真实 PDF 导出（页数/A4 纸张）、交付门禁（GT4 草稿 vs complete:true 正式）。
             该脚本也可单独跑：node tools/photo-loop-delivery-verify.mjs（约 10 分钟）。
  --only <ids>    只跑指定步骤（summary.partial=true，不算全量验收）
  --out-dir <dir> 日志与摘要根目录（默认 out/photo-loop-final-validation）
  -h, --help      本帮助

退出码：0 全部执行且通过（--only 时只代表所选步骤）；1 任一步失败；2 用法/环境错误。
`);
  process.exit(0);
}

const STAMP = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
const OUT_DIR = path.resolve(ROOT, flagValue('out-dir', path.join('out', 'photo-loop-final-validation', STAMP)));
const LOG_DIR = path.join(OUT_DIR, 'logs');
fs.mkdirSync(LOG_DIR, { recursive: true });

const ONLY = (flagValue('only', '') || '').split(',').map((s) => s.trim()).filter(Boolean);

const STEPS = [
  { id: '01', name: 'build', covers: { realBuild: true } },
  { id: '02', name: 'hash:pre-freeze', covers: { realCli: true } },
  { id: '03', name: 'freeze:bindings', covers: { realCli: true, exactExpectationGate: true } },
  { id: '04', name: 'hash:post-freeze', covers: { realCli: true, exactExpectationGate: true } },
  { id: '05', name: 'bench:full', covers: { realDiff: true, realBrowser: true, realCli: true } },
  { id: '06', name: 'acceptance', covers: { realHttp: true, realDiff: true, realCli: true } },
  { id: '07', name: 'browser:page', covers: { realHttp: true, realBrowser: true, realBuildArtifact: true } },
  { id: '08', name: 'tests:full', covers: { fullSuite: true } },
  // 09 交付级（校准链 / PDF 导出 / 交付门禁）本体在独立脚本里，这里只做**委托调用**：
  // 保持「一条命令跑全部」，同时让那条慢链路（真实 calibrate 约 10 分钟）有独立入口可单跑。
  { id: '09', name: 'delivery', covers: { realCalibrate: true, realPdf: true, deliveryGate: true } },
];
const selected = ONLY.length ? STEPS.filter((s) => ONLY.includes(s.id) || ONLY.includes(s.name)) : STEPS;
const notRun = STEPS.filter((s) => !selected.includes(s));
if (ONLY.length && !selected.length) {
  process.stderr.write(`[final-verify] --only 未匹配任何步骤：${ONLY.join(',')}（可选 ${STEPS.map((s) => s.id).join(' / ')}）\n`);
  process.exit(2);
}

// ------------------------------------------------------------------ 运行与落盘

const results = [];

/** 无 shell 同步运行：stdout+stderr 原始字节完整落盘，返回命令/退出码/耗时/日志。 */
function run(id, name, cmd, cmdArgs, { timeout = 3_600_000, env = null, expectedFailure = false } = {}) {
  const t0 = Date.now();
  const logFile = path.join(LOG_DIR, `${id}-${name.replace(/[^a-z0-9.-]+/gi, '-')}.log`);
  const r = spawnSync(cmd, cmdArgs, {
    cwd: ROOT,
    encoding: 'buffer',
    timeout,
    maxBuffer: Infinity,
    shell: false,                      // 显式：任何参数都不经过 shell
    env: env ? { ...process.env, ...env } : process.env,
  });
  const durationMs = Date.now() - t0;
  if (r.error) {
    fs.writeFileSync(logFile, `SPAWN-ERROR: ${r.error.stack || r.error.message}\n`);
  } else {
    fs.writeFileSync(logFile, Buffer.concat([r.stdout || Buffer.alloc(0), r.stderr || Buffer.alloc(0)]));
  }
  // timeout 时 status 为 null、signal 为 SIGTERM：必须按失败处理，不能当成 0。
  const exitCode = r.error ? -1 : (r.status ?? -1);
  const entry = {
    id, name,
    command: [cmd, ...cmdArgs].map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' '),
    cwd: ROOT,
    shell: false,
    exitCode,
    signal: r.signal || null,
    timedOut: r.error?.code === 'ETIMEDOUT' || r.signal === 'SIGTERM',
    durationMs,
    log: path.relative(ROOT, logFile).split(path.sep).join('/'),
    logBytes: fs.existsSync(logFile) ? fs.statSync(logFile).size : 0,
    ok: exitCode === 0 || (expectedFailure && exitCode !== 0 && exitCode !== -1),
    expectedFailure,
  };
  results.push(entry);
  console.log(`${entry.ok ? 'OK  ' : 'FAIL'}  ${id} ${name}  exit=${exitCode}  ${durationMs}ms  ${entry.log}`);
  return entry;
}

function recordInProcess(id, name, fn) {
  const t0 = Date.now();
  const logFile = path.join(LOG_DIR, `${id}-${name.replace(/[^a-z0-9.-]+/gi, '-')}.log`);
  const lines = [];
  const log = (m) => { const s = String(m); lines.push(s); console.log(s); };
  return Promise.resolve()
    .then(() => fn(log))
    .then((detail) => {
      const durationMs = Date.now() - t0;
      fs.writeFileSync(logFile, `${lines.join('\n')}\n`);
      const entry = {
        id, name, command: '(in-process playwright)', cwd: ROOT, shell: false,
        exitCode: 0, signal: null, timedOut: false, durationMs,
        log: path.relative(ROOT, logFile).split(path.sep).join('/'),
        logBytes: fs.statSync(logFile).size, ok: true, detail,
      };
      results.push(entry);
      console.log(`OK   ${id} ${name}  ${durationMs}ms  ${entry.log}`);
      return entry;
    })
    .catch((err) => {
      const durationMs = Date.now() - t0;
      lines.push(`ERROR: ${err?.stack || err}`);
      fs.writeFileSync(logFile, `${lines.join('\n')}\n`);
      const entry = {
        id, name, command: '(in-process playwright)', cwd: ROOT, shell: false,
        exitCode: 1, signal: null, timedOut: false, durationMs,
        log: path.relative(ROOT, logFile).split(path.sep).join('/'),
        logBytes: fs.statSync(logFile).size, ok: false,
        error: String(err?.message || err).slice(0, 2000),
      };
      results.push(entry);
      console.log(`FAIL ${id} ${name}  ${durationMs}ms  ${entry.log}`);
      return entry;
    });
}

const log = (m) => console.log(m);

// ------------------------------------------------------------------ 基准绑定：读 manifest 与槽位

const benchRunner = path.join(ROOT, 'bench', 'run-photo-benchmark.mjs');
const manifestAbs = path.join(ROOT, MANIFEST_REL);

/**
 * 冻结允许改动的绑定范围：只有**代码与构建产物**。
 * 两道判定同时满足才算「登记」：
 *   · trail 不命中输入类（模型/照片/负样本模型/目录/generator）；
 *   · path 落在允许的代码/产物目录内。
 * 任何一条不满足 → 视为「输入变了」而不是「登记」，整步失败。
 */
const INPUT_TRAIL = /^(model|generator|photos\.|negatives\[\d+\]\.model|catalog\.)/;
const CODE_PATH = /^(dist\/|src\/|cli\/|tools\/|bench\/|test\/|docs\/|schema\/|package\.json$|build\.mjs$)/;
function classifyChangedBindings(changes) {
  const code = [];
  const inputs = [];
  for (const c of changes) {
    const pathOk = CODE_PATH.test(String(c.path || ''));
    (INPUT_TRAIL.test(c.trail) || !pathOk ? inputs : code).push(c);
  }
  return { code, inputs };
}

/** 冻结前后的判定标准摘要（只取判定字段，便于在 summary 里逐字段对比）。 */
function expectationSnapshot(manifest) {
  return {
    expectationDigest: manifest.expectationDigest ?? null,
    config: {
      nodeMin: manifest.config?.nodeMin,
      diffMode: manifest.config?.diffMode,
      width: manifest.config?.width,
      height: manifest.config?.height,
      threshold: manifest.config?.threshold,
      jointW: manifest.config?.jointW,
      thicknessThreshold: manifest.config?.thicknessThreshold,
    },
    expectation: manifest.expectation ?? null,
    negatives: (manifest.negatives || []).map((n) => ({ id: n.id, flags: n.flags || [], expect: n.expect || {} })),
    gateProbes: manifest.config?.gateProbes ?? [],
  };
}

// ------------------------------------------------------------------ 07 浏览器：真实构建页 + 真实 HTTP 服务

function findChromium() {
  const candidates = [
    process.env.CHROMIUM_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return null;
}

async function makePng(size, color) {
  try {
    const sharp = (await import('sharp')).default;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}">
      <rect width="100%" height="100%" fill="#f2f2f4"/><rect x="4" y="4" width="${size - 8}" height="${size - 8}" fill="${color}"/></svg>`;
    return await sharp(Buffer.from(svg)).png().toBuffer();
  } catch {
    // 无 sharp 时的兜底：1×1 不透明 PNG（页面仍能加载，但主体框会退化；日志里会写明）
    return Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    );
  }
}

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
        resolve({ status: res.statusCode, headers: res.headers, body: json, bytes: buf.length });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/**
 * 真实浏览器验收：打开**本次构建**的 dist/viewer.html（由真实会话服务托管），
 * 走用户能看见的路径：上传照片（含同内容去重）→ 提交纠正 → 排队/执行任务 → 下载当前版本产物
 * → 改模型后旧产物被拒（只给 allowStale）→ 刷新会话 / 重新载入模型恢复。
 *
 * 不使用 mock DOM、不直接读静态 HTML：每一步都是真实点击/文件选择 + 服务端 HTTP 状态断言。
 */
async function browserPageCheck(logLine) {
  const distFile = path.join(ROOT, 'dist', 'viewer.html');
  if (!fs.existsSync(distFile)) throw new Error('缺少 dist/viewer.html：步骤 01 build 没产出构建物');
  const chromiumPath = findChromium();
  if (!chromiumPath) {
    throw new Error(
      '缺少 Chrome/Edge/CHROMIUM_PATH，无法做真实浏览器验收。请主代理在装有浏览器的宿主上执行：\n'
      + '  node tools/photo-loop-final-verify.mjs\n'
      + '或设置 CHROMIUM_PATH 指向 chrome/msedge 可执行文件后重跑。本步骤**未通过**，不得记为已验收。',
    );
  }
  const { chromium } = await import('playwright');

  const tmp = fs.mkdtempSync(path.join(ROOT, 'out', 'tmp-final-verify-'));
  const sessionId = 'final-verify';
  fs.mkdirSync(path.join(tmp, 'dist'), { recursive: true });
  fs.copyFileSync(distFile, path.join(tmp, 'dist', 'viewer.html'));
  const sessionDir = path.join(tmp, 'work', sessionId);
  fs.mkdirSync(path.join(sessionDir, 'loop'), { recursive: true });
  fs.mkdirSync(path.join(sessionDir, 'photos'), { recursive: true });
  // 真实模型 + 真实已标定清单（GT 4 张都带 roll），避免「默认相机被当成已标定」。
  fs.copyFileSync(MODEL_FILE, path.join(sessionDir, 'model.brick.json'));
  fs.copyFileSync(GT_MANIFEST, path.join(sessionDir, 'loop', 'photos.json'));

  const app = createSessionServer({
    root: tmp, sessionId, executors: createPhotoLoopExecutors(), pollIntervalMs: 200,
    allowTaskRun: true, log: { log() {}, warn() {}, error() {} },
  });
  await new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(0, '127.0.0.1', resolve);
  });
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  logLine(`[browser] 服务：${baseUrl}（root=${path.relative(ROOT, tmp)}）`);

  const browser = await chromium.launch({ executablePath: chromiumPath, headless: true });
  const evidence = { steps: [], photoCount: null, correctionKey: null, taskId: null, artifact: null, pageErrors: [] };
  const assert = (cond, msg) => { if (!cond) throw new Error(msg); };
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
    page.on('pageerror', (err) => evidence.pageErrors.push(String(err)));
    const text = (sel) => page.locator(sel).innerText();
    const waitText = (sel, re, timeout = 20000) => page.waitForFunction(
      ({ sel, src }) => {
        const el = document.querySelector(sel);
        return el && new RegExp(src).test(el.textContent || '');
      },
      { sel, src: re.source }, { timeout },
    );
    const snapshot = async () => (await httpJson(baseUrl, 'GET', '/api/snapshot')).body;

    await page.goto(`${baseUrl}/`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.brickkit?.state?.model, null, { timeout: 60000 });
    await page.waitForSelector('#session-loop:not([hidden])', { timeout: 20000 });
    evidence.steps.push('open-built-page');
    logLine('[browser] 已打开构建页并进入会话模式');

    // ① 上传 4 张真实 GT 照片（路径与用户点「导入照片」相同）
    const photos = fs.readdirSync(GT_PHOTO_DIR).filter((f) => /\.(jpe?g|png|webp)$/i.test(f)).sort();
    assert(photos.length === 4, `GT 照片应为 4 张，实得 ${photos.length}`);
    const photoPaths = photos.map((f) => path.join(GT_PHOTO_DIR, f));
    await page.setInputFiles('#photo-files', photoPaths);
    await page.waitForFunction(async () => {
      const j = await (await fetch('/api/snapshot', { cache: 'no-store' })).json();
      return j.photoCount === 4;
    }, null, { timeout: 30000 });
    await waitText('#sl-photo-msg', /新上传 4 张/, 30000);
    evidence.photoCount = (await snapshot()).photoCount;
    assert(evidence.photoCount === 4, `上传后 photoCount 应为 4，实得 ${evidence.photoCount}`);
    evidence.steps.push('upload-4-photos');
    logLine('[browser] 上传 4 张照片 → 会话 photoCount=4');

    // ② 同内容再传一次：不新增、不显示「失败」
    const beforeDup = await snapshot();
    await page.setInputFiles('#photo-files', [photoPaths[0]]);
    await waitText('#sl-photo-msg', /已存在相同内容 1 张（未重复创建）/, 30000);
    const afterDup = await snapshot();
    assert(afterDup.photoCount === beforeDup.photoCount, '同内容不得新增照片');
    assert(afterDup.photoVersion === beforeDup.photoVersion, '同内容不得产生新照片版本');
    assert(!/上传失败/.test(await text('body')), '去重不能被写成上传失败');
    evidence.steps.push('dedupe-on-reupload');
    logLine('[browser] 同内容重复上传 → 未新增、文案为「已存在相同内容…未重复创建」');

    // ③ 用户纠正：提交后只能显示「已记录，待处理」
    await page.evaluate(() => window.brickkit.selectPart('p001'));
    await page.waitForSelector('#sb-correction-text', { timeout: 20000 });
    await page.fill('#sb-correction-text', '最终验收：这件应是浅灰');
    await page.click('#sb-correction-send');
    await waitText('#sb-correction-msg', /已记录，待处理/, 20000);
    const corrections = (await httpJson(baseUrl, 'GET', '/api/corrections')).body;
    const corr = corrections.corrections.find((c) => c.comment === '最终验收：这件应是浅灰');
    assert(corr, '纠正必须真实落盘');
    assert(corr.state === 'open' && corr.handled === false, `提交后纠正必须 open，实得 ${corr.state}`);
    evidence.correctionKey = corr.correctionKey;
    evidence.steps.push('submit-correction-open');
    logLine(`[browser] 纠正已落盘：${corr.correctionKey}（open，未处理）`);

    // ④ 任务：入队只到「排队中」，点「执行」后「已执行完成」；validate 不返回回执 → 纠正仍 open
    const enq = await httpJson(baseUrl, 'POST', '/api/tasks', { kind: 'photo-validate', correctionKeys: [corr.correctionKey] });
    assert(enq.status === 201, `入队状态码 ${enq.status}`);
    evidence.taskId = enq.body.task.id;
    await waitText('#sl-tasks', /排队中/, 20000);
    await page.waitForSelector('[data-task-run]', { timeout: 20000 });
    await page.click('[data-task-run]');
    await waitText('#sl-tasks', /已执行完成/, 60000);
    const afterRun = (await httpJson(baseUrl, 'GET', `/api/tasks/${evidence.taskId}`)).body.task;
    assert(afterRun.status === 'ok', `任务应 ok，实得 ${afterRun.status}（${afterRun.error?.code || ''}）`);
    const corrAfter = (await httpJson(baseUrl, 'GET', '/api/corrections')).body.corrections.find((c) => c.correctionKey === corr.correctionKey);
    assert(corrAfter.state === 'open', `validate 不产生纠正回执，纠正必须仍 open，实得 ${corrAfter.state}`);
    evidence.steps.push('task-queued-then-run');
    evidence.taskStatus = afterRun.status;
    logLine('[browser] 任务：排队 → 已执行完成；纠正仍 open（不把任务 ack 当模型改变）');

    // ⑤ 产物：当前版本可下载
    await waitText('#sl-artifacts', /当前版本/, 30000);
    const arts = (await httpJson(baseUrl, 'GET', '/api/artifacts')).body.artifacts;
    const current = arts.find((a) => a.stale === false);
    assert(current, '应存在当前版本产物');
    const dl = await new Promise((resolve, reject) => {
      http.get(`${baseUrl}/api/artifacts/${encodeURIComponent(current.id)}/file`, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, bytes: Buffer.concat(chunks).length }));
      }).on('error', reject);
    });
    assert(dl.status === 200, `当前产物下载状态码 ${dl.status}`);
    assert(dl.headers['x-artifact-stale'] === '0', '当前产物必须 stale=0');
    assert(dl.bytes > 0, '当前产物必须有内容');
    evidence.artifact = { id: current.id, kind: current.kind, bytes: dl.bytes };
    // 页面上的下载链接必须指向该产物
    const href = await page.locator('#sl-artifacts a.sl-link').first().getAttribute('href');
    assert(new RegExp(`/api/artifacts/${current.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/file`).test(href || ''), `页面链接应指向当前产物，实得 ${href}`);
    evidence.steps.push('artifact-current-download');
    logLine(`[browser] 当前版本产物可下载：${current.id}（${dl.bytes} B，stale=0）`);

    // ④b 用户可见的**真实修订**（B6/B7）：换一份可被 R1 采纳的模型 + 渲染诊断，
    //     点「执行」后纠正必须真的变「已应用」，且页面上的模型换成新件号。
    //     这里走的是与服务端相同的默认执行器（不注入 revision 替身）。
    const reviseModel = {
      format: 'brickbuild', version: '0.2', meta: { name: 'final-verify-revise', front: '+z' },
      parts: [
        { id: 'base', part: '3958', color: 15, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 1 },
        { id: 'p070', part: '3001', color: 15, at: [0, 1, 0], rot: 0, up: '+y', snot: 0, step: 2 },
      ],
      steps: [{ index: 1, parts: ['base'] }, { index: 2, parts: ['p070'] }],
    };
    app.store.writeModel(`${JSON.stringify(reviseModel, null, 2)}\n`);
    app.store.refresh();
    const loopCtxRevise = createLoopContext({ repoRoot: ROOT, workRoot: tmp, sessionId, sessionDir });
    const bindingsRevise = currentBindings(loopCtxRevise);
    const diagnoseDir = path.join(sessionDir, 'runs', 'diagnose-final-verify');
    fs.mkdirSync(diagnoseDir, { recursive: true });
    fs.writeFileSync(path.join(diagnoseDir, 'run.json'), `${JSON.stringify({
      schemaVersion: 'photo-loop-run/1', runId: 'diagnose-final-verify', stage: 'diagnose', status: 'ok',
      startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), pid: process.pid, inputDigest: 'final-verify',
      inputs: [], bindings: bindingsRevise, outputs: [], commands: [], exitCode: 0, error: null, nextStage: null,
    }, null, 2)}\n`, 'utf8');
    fs.writeFileSync(path.join(diagnoseDir, 'diagnose.json'), `${JSON.stringify({
      ok: true,
      prescriptions: [{ band: 2, layerRange: [1, 2], thicknessMismatch: -0.26, issue: '层厚过满' }],
      layerProfile: { bands: 5, profile: [{ band: 2, yPlates: [1, 2], modelMeanRelWidth: 0.99, thicknessMismatch: -0.26, photoMeanRelWidth: 0.75 }] },
      orthoHole: { center: { present: false } }, seamDiagnosis: {},
    }, null, 2)}\n`, 'utf8');
    const corr2 = (await httpJson(baseUrl, 'POST', '/api/corrections', { partId: 'p070', comment: '最终验收：层厚过满，砖换板' })).body.correction;
    const reviseTask = await httpJson(baseUrl, 'POST', '/api/tasks', {
      kind: 'photo-revise',
      params: { spare: [{ part: '3020', color: 15, qty: 1 }] },
      correctionKeys: [corr2.correctionKey],
    });
    assert(reviseTask.status === 201, `修订任务入队状态码 ${reviseTask.status}`);
    await page.waitForSelector(`[data-task="${reviseTask.body.task.id}"] [data-task-run]`, { timeout: 20000 });
    await waitText(`[data-task="${reviseTask.body.task.id}"]`, /排队中/, 20000);
    await page.click(`[data-task="${reviseTask.body.task.id}"] [data-task-run]`);
    await waitText(`[data-task="${reviseTask.body.task.id}"]`, /已执行完成/, 90000);
    const reviseDone = (await httpJson(baseUrl, 'GET', `/api/tasks/${reviseTask.body.task.id}`)).body.task;
    assert(reviseDone.status === 'ok', `修订任务应 ok：${reviseDone.error?.code || ''} ${reviseDone.error?.message || ''}`);
    assert(reviseDone.result?.revise?.changed === 1, `真实修订应采纳 1 条：${JSON.stringify(reviseDone.result?.revise)}`);
    assert(reviseDone.result?.correctionsResolved === 1, '纠正必须被真正结算（B6/B7）');
    const corrRow = (await httpJson(baseUrl, 'GET', '/api/corrections')).body.corrections.find((c) => c.correctionKey === corr2.correctionKey);
    assert(corrRow.state === 'applied', `纠正必须显示「已应用」，实得 ${corrRow.state}`);
    // 模型真的换了件号，页面也同步到新模型
    assert(readJsonFile(path.join(sessionDir, 'model.brick.json')).parts.find((p) => p.id === 'p070').part === '3020', '模型里 p070 必须已换成 3020');
    // 诊断：直接读 /api/model 与页面状态，确认是哪一侧没同步
    const apiModelP070 = await (async () => {
      const r = await new Promise((resolve, reject) => {
        http.get(`${baseUrl}/api/model?t=${Date.now()}`, (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
        }).on('error', reject);
      });
      try { return r.text ? JSON.parse(r.text).parts.find((p) => p.id === 'p070')?.part ?? null : null; } catch { return `unparsed(${r.status})`; }
    })();
    logLine(`[browser] 诊断：/api/model 里 p070=${apiModelP070}；页面 sse 状态=${await page.evaluate(() => window.brickkit?.state?.model ? 'has-model' : 'no-model')}`);
    const pageModelAfterRevise = await page.waitForFunction(
      () => {
        const m = window.brickkit?.state?.model;
        const part = m?.parts?.find((p) => p.id === 'p070')?.part ?? null;
        return part === '3020' ? { part, ids: m.parts.map((p) => p.id + ':' + p.part) } : null;
      },
      null, { timeout: 30000 },
    ).then((h) => h.jsonValue()).catch(async (err) => {
      const snap = await page.evaluate(() => ({
        parts: (window.brickkit?.state?.model?.parts || []).map((p) => `${p.id}:${p.part}`),
        hasModel: Boolean(window.brickkit?.state?.model),
        verText: document.querySelector('#sb-ver')?.textContent || null,
        recover: document.querySelector('#sl-refresh-msg')?.textContent || null,
      }));
      throw new Error(`页面模型未同步到修订后版本：${JSON.stringify(snap)}（${err.message}）`);
    });
    evidence.steps.push('real-revise-applied');
    evidence.revise = { taskId: reviseDone.id, changed: reviseDone.result.revise.changed, correctionState: corrRow.state, pageModel: pageModelAfterRevise };
    logLine('[browser] 真实修订：砖→板已被采纳，纠正状态 = 已应用，页面模型同步为新件号');


    // ⑥ 改模型 → 旧产物变「旧版本」：默认 409，allowStale=1 才 200 且带响应头
    const model = JSON.parse(fs.readFileSync(path.join(sessionDir, 'model.brick.json'), 'utf8'));
    model.meta = { ...(model.meta || {}), finalVerifyDrift: STAMP };
    app.store.writeModel(`${JSON.stringify(model, null, 2)}\n`);
    app.store.refresh();
    await page.click('#sl-refresh');
    await waitText('#sl-artifacts', /旧版本/, 30000);
    assert(/下载旧版/.test(await text('#sl-artifacts')), '旧版本产物只能给「下载旧版」入口');
    const blocked = await httpJson(baseUrl, 'GET', `/api/artifacts/${encodeURIComponent(current.id)}/file`);
    assert(blocked.status === 409 && blocked.body?.code === 'artifact-stale', `旧产物默认下载必须 409 artifact-stale，实得 ${blocked.status}`);
    const allowed = await new Promise((resolve, reject) => {
      http.get(`${baseUrl}/api/artifacts/${encodeURIComponent(current.id)}/file?allowStale=1`, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, bytes: Buffer.concat(chunks).length }));
      }).on('error', reject);
    });
    assert(allowed.status === 200 && allowed.headers['x-artifact-stale'] === '1', 'allowStale=1 必须 200 + x-artifact-stale:1');
    evidence.steps.push('artifact-stale-blocked');
    logLine('[browser] 换版后旧产物：默认 409，allowStale=1 → 200 + x-artifact-stale:1');

    // ⑦ 状态恢复：用真实磁盘证据重算状态并写 status.json，页面「刷新会话」后如实显示待确认，
    //    且不得出现「可导出」（缺 diff 证据时 exportGate 必为 false）。
    const loopCtx = createLoopContext({ repoRoot: ROOT, workRoot: tmp, sessionId, sessionDir });
    const realStatus = summarizeSession(loopCtx, { stage: null });
    assert(realStatus.loopState !== 'completed', `缺 diff 证据时不得 completed，实得 ${realStatus.loopState}`);
    assert(realStatus.exportGate.passed === false, '缺 diff 证据时 exportGate 必须为 false');
    await page.click('#sl-refresh');
    await waitText('#sl-state', /待确认|验证未通过|机位未标定|证据不全/, 20000);
    const stateText = await text('#sl-state');
    assert(!/可导出/.test(stateText), `缺证据时页面不得显示可导出，实得「${stateText}」`);
    assert(realStatus.exportGate.reasons.some((r) => /diff 证据/.test(r)), '导出前置理由必须点名缺 diff 证据');
    evidence.steps.push('status-derived-from-disk');
    evidence.loopState = realStatus.loopState;
    logLine(`[browser] 状态恢复：真实重算 loopState=${realStatus.loopState}，导出前置 false（缺 diff 证据）`);

    // ⑧ 状态恢复与「重新载入当前模型」：会话模型换版后页面有两条合法恢复路径——
    //    ① SSE/轮询把新模型拉进页面（版本条前进）；② 未自动拉时给出「重新载入当前模型」按钮。
    //    两条都要求「页面里显示的模型最终等于会话当前版本」，不允许静默停留在旧模型。
    const reloadVisible = await page.locator('#sl-reload-model').isVisible();
    const autoLoaded = await page.evaluate((stamp) => window.brickkit?.state?.model?.meta?.finalVerifyDrift === stamp, STAMP);
    if (!autoLoaded) {
      assert(reloadVisible, '页面模型与会话当前模型不一致时必须显示「重新载入当前模型」（或已自动载入新版本）');
      await page.click('#sl-reload-model');
      await page.waitForFunction((stamp) => window.brickkit?.state?.model?.meta?.finalVerifyDrift === stamp, STAMP, { timeout: 20000 });
    }
    const loadedDrift = await page.evaluate(() => window.brickkit.state.model.meta.finalVerifyDrift);
    assert(loadedDrift === STAMP, '页面模型最终必须是会话当前版本');
    evidence.steps.push(autoLoaded ? 'model-auto-reloaded' : 'reload-current-model');
    evidence.modelVersionChip = await text('#sb-ver');
    evidence.modelSync = autoLoaded ? 'auto-pull' : 'manual-reload';
    logLine(`[browser] 版本恢复：${autoLoaded ? '自动拉取新版本' : '点击「重新载入当前模型」'}，页面模型 meta.finalVerifyDrift=${loadedDrift}`);

    // ⑨ 还原模型（让会话回到验收前的真实模型）。注意**不要**在本进程里调 store.refresh()：
    //    那会把「模型变了」这个变化在本进程消费掉，服务端轮询就看不到差异、也就不会广播给页面，
    //    页面会静默停留在换版后的模型上——这正是「版本恢复」要防的状态。让服务端自己发现变化。
    fs.copyFileSync(MODEL_FILE, path.join(sessionDir, 'model.brick.json'));
    {
      const deadline = Date.now() + 30000;
      let outcome = null;
      while (Date.now() < deadline) {
        outcome = await page.evaluate((stamp) => {
          const drift = window.brickkit?.state?.model?.meta?.finalVerifyDrift;
          const msg = document.querySelector('#sl-refresh-msg');
          return {
            drift: drift ?? null,
            hint: Boolean(msg && !msg.hidden && /不是会话当前版本/.test(msg.textContent || '')),
            msg: msg ? String(msg.textContent || '').slice(0, 300) : null,
          };
        }, STAMP);
        if (outcome.drift !== STAMP || outcome.hint) break;
        await page.waitForTimeout(150);
      }
      evidence.restoreOutcome = outcome;
      logLine(`[browser] 还原后观察：drift=${outcome?.drift} hint=${outcome?.hint} msg=${JSON.stringify(outcome?.msg)}`);
      assert(outcome && (outcome.drift !== STAMP || outcome.hint), '还原模型后页面必须自动同步回当前版本，或如实提示页面模型落后');
      evidence.steps.push('restore-model-recovered');
      logLine(`[browser] 还原模型：${outcome.drift !== STAMP ? '页面自动同步回当前版本' : '恢复区提示页面模型落后并给出重新载入按钮'}`);
    }

    assert(evidence.pageErrors.length === 0, `页面不得有未捕获异常：${evidence.pageErrors.join(' | ')}`);
    return evidence;
  } finally {
    await browser.close().catch(() => {});
    await app.close().catch(() => {});
    // 保留日志；清掉临时会话目录（大文件不入 out/）
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

// ------------------------------------------------------------------ 主流程

async function main() {
  const started = new Date().toISOString();
  log(`[final-verify] 输出目录：${path.relative(ROOT, OUT_DIR)}`);
  log(`[final-verify] 本地时间：${started}；node ${process.version}；${process.platform} ${process.arch}`);

  const blobHash = await import(pathToFileURL(path.join(ROOT, 'bench', 'lib', 'blob-hash.mjs')).href);
  const manifestBefore = JSON.parse(fs.readFileSync(manifestAbs, 'utf8'));
  const snapshotBefore = expectationSnapshot(manifestBefore);
  const freezes = [];

  for (const step of selected) {
    if (step.id === '01') {
      run(step.id, step.name, process.execPath, ['build.mjs']);
    } else if (step.id === '02') {
      // 只记录：构建后、冻结前的真实漂移（exit 2 是预期结果之一，不作判定）。
      run(step.id, step.name, process.execPath, [benchRunner, '--manifest', MANIFEST_REL, '--only', 'hash'], { expectedFailure: true });
      results[results.length - 1].coverageNote = '仅记录构建后的绑定漂移；判定由 03/04 完成';
    } else if (step.id === '03') {
      // 冻结：runner 自带闸门（digest/anchor/slots/输入类漂移）会拒绝；这里不看 exitCode 以外的东西。
      // 外部锚是「上一次人工确认过的判定标准」的唯一事实来源（审查 B8）：先记下锚文件内容与 mtime，
      // 冻结后要求锚仍然指向同一个 digest，绝不允许它被顺手改写。
      const anchorFile = path.join(ROOT, 'bench', 'manifests', 'lantern-gt.v1.expectation.sha256');
      const anchorBefore = fs.existsSync(anchorFile) ? fs.readFileSync(anchorFile, 'utf8').trim() : null;
      const entry = run(step.id, step.name, process.execPath, [
        benchRunner, '--manifest', MANIFEST_REL, '--freeze',
        '--reason', `final-verify ${STAMP}：先构建再登记本轮代码/构建产物绑定（不改变判定标准）`,
      ]);
      const anchorAfter = fs.existsSync(anchorFile) ? fs.readFileSync(anchorFile, 'utf8').trim() : null;
      const manifestAfterFreeze = JSON.parse(fs.readFileSync(manifestAbs, 'utf8'));
      const snapshotAfterFreeze = expectationSnapshot(manifestAfterFreeze);
      const digestStable = snapshotBefore.expectationDigest === snapshotAfterFreeze.expectationDigest;
      const frozenNote = manifestAfterFreeze.frozen || null;
      // 逐字段比较判定标准：任何一个字段变了都是「顺手改门槛」。
      const identical = JSON.stringify(snapshotBefore) === JSON.stringify(snapshotAfterFreeze);
      freezes.push({ snapshotBefore, snapshotAfterFreeze, digestStable, identical, frozen: frozenNote, anchorBefore, anchorAfter });
      if (!identical) {
        entry.ok = false;
        entry.error = 'freeze 后判定标准发生变化（expectation/gateProbes/negatives/config 不得被冻结改动）';
      }
      entry.expectationDigestBefore = snapshotBefore.expectationDigest;
      entry.expectationDigestAfter = snapshotAfterFreeze.expectationDigest;
      entry.acceptExpectationChangeUsed = false;
      entry.anchor = { file: path.relative(ROOT, anchorFile).split(path.sep).join('/'), before: anchorBefore, after: anchorAfter };
      if (anchorBefore !== null && anchorAfter !== anchorBefore) {
        entry.ok = false;
        entry.error = 'freeze 改写了外部判定标准锚（不允许：锚只能由 --accept-expectation-change 显式更新）';
      }
      if (anchorAfter !== null && snapshotAfterFreeze.expectationDigest && anchorAfter !== snapshotAfterFreeze.expectationDigest) {
        entry.ok = false;
        entry.error = `外部锚 ${anchorAfter.slice(0, 12)} ≠ manifest digest ${String(snapshotAfterFreeze.expectationDigest).slice(0, 12)}`;
      }
      // 从日志里解析 freeze 的输出（只有一行 JSON），记录改动了哪些绑定。
      if (entry.exitCode === 0) {
        try {
          const text = fs.readFileSync(path.join(ROOT, entry.log), 'utf8');
          const frozen = JSON.parse(text.slice(text.indexOf('{')));
          entry.changedBindings = frozen.changes || [];
          entry.frozenNote = frozen.note || null;
          const cls = classifyChangedBindings(entry.changedBindings);
          entry.changedCodeBindings = cls.code;
          entry.changedInputBindings = cls.inputs;
          if (cls.inputs.length) {
            entry.ok = false;
            entry.error = `输入类绑定发生变化（不允许由 freeze 静默接管）：${cls.inputs.map((c) => `${c.trail}:${c.from}→${c.to}`).join(', ')}`;
          }
        } catch (err) {
          entry.ok = false;
          entry.error = `无法解析 freeze 输出：${err.message}`;
        }
      }
      console.log(`     expectationDigest ${snapshotBefore.expectationDigest} → ${snapshotAfterFreeze.expectationDigest}（一致=${digestStable}）；锚 ${anchorBefore === anchorAfter ? '未变' : '被改写'}`);
    } else if (step.id === '04') {
      const entry = run(step.id, step.name, process.execPath, [benchRunner, '--manifest', MANIFEST_REL, '--only', 'hash']);
      const manifestNow = JSON.parse(fs.readFileSync(manifestAbs, 'utf8'));
      const snapshotNow = expectationSnapshot(manifestNow);
      entry.expectationDigest = snapshotNow.expectationDigest;
      entry.expectationUnchangedVsStart = JSON.stringify(snapshotNow) === JSON.stringify(snapshotBefore);
      if (!entry.expectationUnchangedVsStart) {
        entry.ok = false;
        entry.error = '同一次运行内判定标准发生了漂移';
      }
      const anchorFile = path.join(ROOT, 'bench', 'manifests', 'lantern-gt.v1.expectation.sha256');
      const anchorNow = fs.existsSync(anchorFile) ? fs.readFileSync(anchorFile, 'utf8').trim() : null;
      entry.anchor = anchorNow;
      if (!anchorNow || anchorNow !== snapshotNow.expectationDigest) {
        entry.ok = false;
        entry.error = `外部锚缺失或与 digest 不符（anchor=${anchorNow} digest=${snapshotNow.expectationDigest}）`;
      }
    } else if (step.id === '05') {
      run(step.id, step.name, process.execPath, [
        benchRunner, '--manifest', MANIFEST_REL,
        '--runs-dir', path.join(path.relative(ROOT, OUT_DIR), 'bench-runs'),
      ]);
    } else if (step.id === '06') {
      run(step.id, step.name, process.execPath, ['tools/photo-loop-acceptance.mjs'], { timeout: 1_800_000 });
    } else if (step.id === '07') {
      await recordInProcess(step.id, step.name, browserPageCheck);
    } else if (step.id === '09') {
      // 委托独立脚本：日志与 summary 落在 out/photo-loop-delivery-validation/<ts>/，本脚本只记录
      // 退出码与它自己的 summary 路径；失败原因看那边（不在这里重复实现校准/PDF 判定）。
      const entry = run(step.id, step.name, process.execPath, [
        'tools/photo-loop-delivery-verify.mjs',
        '--out-dir', path.join(path.relative(ROOT, OUT_DIR), 'delivery'),
      ], { timeout: 3_600_000 });
      const deliverySummary = path.join(OUT_DIR, 'delivery', 'summary.json');
      entry.deliverySummary = fs.existsSync(deliverySummary)
        ? path.relative(ROOT, deliverySummary).split(path.sep).join('/')
        : null;
      if (!fs.existsSync(deliverySummary)) {
        entry.ok = false;
        entry.error = '交付脚本没有产出 summary.json';
      } else {
        const ds = JSON.parse(fs.readFileSync(deliverySummary, 'utf8'));
        const calib = ds.commands?.find((c) => c.id === '01')?.detail ?? null;
        entry.delivery = {
          allOk: ds.allOk,
          deliveryEligible: ds.deliveryEligible,
          partial: ds.partial,
          commands: ds.commands?.map((c) => ({ id: c.id, name: c.name, ok: c.ok, durationMs: c.durationMs })),
          // 校准是否复用缓存必须显式记录：cacheHit + 来源 + 指纹 + 原始耗时。
          // 不允许把「复用了上次结果」写成本轮实跑。
          calib: calib ? {
            cacheHit: calib.cacheHit === true,
            cacheFile: calib.cacheFile ?? null,
            fingerprint: calib.fingerprint ?? null,
            originalMs: calib.calibrateMs ?? null,
            best: calib.best ?? null,
            persisted: calib.persisted ?? null,
            poseMeasured: calib.poseMeasured ?? null,
          } : null,
        };
        if (ds.allOk !== true) entry.ok = false;
      }
    } else if (step.id === '08') {
      const files = fs.readdirSync(path.join(ROOT, 'test'))
        .filter((n) => n.endsWith('.test.mjs'))
        .sort()
        .map((n) => `test/${n}`);
      // 显式枚举：shell:false 下不会有 glob 展开，等价于 package.json 的 test/*.test.mjs。
      const entry = run(step.id, step.name, process.execPath, ['--test', '--test-concurrency=2', ...files], { timeout: 3_600_000 });
      entry.testFileCount = files.length;
      entry.testFiles = files;
    }
  }

  // ---- 覆盖与判定
  const anchorFile = path.join(ROOT, 'bench', 'manifests', 'lantern-gt.v1.expectation.sha256');
  const anchorNow = fs.existsSync(anchorFile) ? fs.readFileSync(anchorFile, 'utf8').trim() : null;
  const coverage = {
    steps: results.map((r) => ({ id: r.id, name: r.name, ok: r.ok, exitCode: r.exitCode, durationMs: r.durationMs, log: r.log })),
    realBuild: results.some((r) => r.id === '01' && r.ok),
    realBenchFull: results.some((r) => r.id === '05' && r.ok),
    realAcceptance: results.some((r) => r.id === '06' && r.ok),
    realBrowser: results.some((r) => r.id === '07' && r.ok),
    fullSuite: results.some((r) => r.id === '08' && r.ok),
    realDelivery: results.some((r) => r.id === '09' && r.ok),
    browserEvidence: results.find((r) => r.id === '07')?.detail ?? null,
    frozenBindings: freezes.at(-1) ?? null,
    expectationAnchor: { file: path.relative(ROOT, anchorFile).split(path.sep).join('/'), digest: anchorNow },
  };
  const allOk = results.every((r) => r.ok);
  const partial = notRun.length > 0;
  const summary = {
    kind: 'photo-loop-final-validation',
    generatedAt: new Date().toISOString(),
    node: process.version,
    platform: `${process.platform} ${process.arch}`,
    cwd: ROOT,
    outDir: path.relative(ROOT, OUT_DIR).split(path.sep).join('/'),
    partial,
    requested: selected.map((s) => `${s.id}:${s.name}`),
    notRun: notRun.map((s) => `${s.id}:${s.name}`),
    note: partial
      ? '--only 定向检查：未执行全部步骤，不得作为闭环验收'
      : '全量步骤均已执行；任一失败即 allOk=false',
    manifest: {
      path: MANIFEST_REL,
      blob: blobHash.hashFile(ROOT, MANIFEST_REL).blob,
      expectationDigestAtStart: snapshotBefore.expectationDigest,
      expectationDigestAtEnd: expectationSnapshot(JSON.parse(fs.readFileSync(manifestAbs, 'utf8'))).expectationDigest,
      expectationAnchor: coverage.expectationAnchor,
      acceptExpectationChangeUsed: false,
      freezePolicy: '只允许登记代码/构建产物绑定；输入类（模型/照片/负样本/目录/generator）变化即失败；判定标准与外部锚交叉核验',
    },
    covered: {
      build: coverage.realBuild,
      benchFull: coverage.realBenchFull,
      acceptance: coverage.realAcceptance,
      browser: coverage.realBrowser,
      fullSuite: coverage.fullSuite,
      delivery: coverage.realDelivery,
      // 九步完整性：任何一步没跑（选中的没执行 / 执行了但非 ok）都必须显式列出。
      // 不允许「拿历史运行拼一个 9/9」——summary.allStepsExecuted 只反映**本次进程**。
      allStepsExecuted: results.length === STEPS.length,
      stepsExecuted: results.length,
      stepsTotal: STEPS.length,
      notExecuted: STEPS.filter((s) => !results.some((r) => r.id === s.id)).map((s) => `${s.id}:${s.name}`),
    },
    coverage,
    commands: results,
    /** 本次**执行到的**步骤是否全过（`--only` 时也只是所选步骤的结论）。 */
    allOk,
    /** 闭环验收资格：只有「跑了全部步骤且全过」才为 true；`--only` 永远 false。 */
    acceptanceEligible: allOk && !partial,
  };
  const summaryFile = path.join(OUT_DIR, 'summary.json');
  fs.writeFileSync(summaryFile, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  log(`\n[final-verify] ${allOk ? 'PASS' : 'FAIL'}${partial ? `（PARTIAL：未执行 ${summary.notRun.join(', ')}）` : ''}`);
  log(`[final-verify] 摘要：${path.relative(ROOT, summaryFile)}`);
  return allOk ? 0 : 1;
}

main().then((code) => { process.exitCode = code; }).catch((err) => {
  process.stderr.write(`[final-verify] 未捕获异常：${err?.stack || err}\n`);
  process.exitCode = 2;
});
