/**
 * @fileoverview photo-loop 协议常量、路径解析、CLI 子进程执行器、指纹与运行历史恢复。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { photoSetHash, stableHash } from '../../src/core/session-store.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '..', '..');
export const LOOP_PROTOCOL = 'photo-loop@1.0.0';
export const STATUS_SCHEMA = 'photo-loop-status/1';
export const RUN_SCHEMA = 'photo-loop-run/1';
export const CLI_REL = 'cli/brickkit.mjs';

/** 五值状态（互斥，判定优先级见 deriveLoopState）。 */
export const LOOP_STATES = Object.freeze([
  'pose-unknown', 'evidence-missing', 'pending-confirmation', 'validation-failed', 'completed',
]);

/** 阶段固定顺序（`all` 只按这个顺序跑；显式点名时也按这个顺序重排）。 */
export const STAGE_ORDER = Object.freeze(['inspect', 'scaffold', 'validate', 'diagnose', 'diff', 'revise', 'export']);

/** 任务执行器可用的 kind（与 tools/photo-loop-executors.mjs 一一对应）。 */
export const TASK_KINDS = Object.freeze({
  'photo-inspect': 'inspect',
  'photo-scaffold': 'scaffold',
  'photo-validate': 'validate',
  'photo-diagnose': 'diagnose',
  'photo-diff': 'diff',
  'photo-revise': 'revise',
  'photo-export': 'export',
  // 显式优化入口（S09/S10）：不是第七个阶段，而是自己反复跑 validate/diagnose/diff 的闭环。
  'photo-optimize': 'optimize',
});

/** AGENTS.md 的 6 个结构审计码：任一非零即结构不达标（不因级别是 warning 而放过）。 */
export const STRUCTURAL_CODES = Object.freeze([
  'seam-disconnected', 'vertical-through-seam', 'cantilever-single-stud',
  'stud-intrusion', 'hinge-overconstrained', 'mech-collision',
]);

/** diff 双门槛（与 cli/brickkit.mjs 的退出码口径一致，不另立阈值）。 */
export const DIFF_THRESHOLD = 0.6;

/** Part F1 运行摘要的三个可观测值（顺序稳定；`gate` 是判定，不是观测）。 */
export const PART_F1_FIELDS = Object.freeze(['partOnlyF1', 'partColorF1', 'connF1']);

/**
 * Part F1 运行摘要的**兼容读取口径**（Track B / B2.5）。
 *
 * 三条必须守住的语义：
 *
 * 1) **缺字段一律读作 `null`**，不推断成 `0`、也不推断成通过。
 *    旧 `run.json` / `status.json`（B2.5 之前）根本没有 `partF1` 字段，若把「没有结论」读成 0，
 *    `part-only-low` 会把每一个历史会话判红；若读成「通过」，零件级门禁就等于不存在。
 * 2) 观测值只认**有效数值**；`null` / `''` / 布尔 / NaN 一律视为缺失（与 `part-f1-gate` 的 `num()` 同口径），
 *    不得让 `Number(null) === 0` 把「没测」洗成「测出 0」。
 * 3) `gate.ok` 只有**显式布尔**才算判定结论；缺失时保留 `null`，由调用方 fail-closed。
 *    这样才能区分「没有门禁」「门禁通过」「门禁不可判」三种情况。
 *
 * @param {object|null|undefined} raw `diagnose.partF1`（或整份 partF1 摘要）
 * @returns {{partOnlyF1:number|null, partColorF1:number|null, connF1:number|null, gate:object|null, binding?:object, truthPath?:string}|null}
 */
export function normalizePartF1(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const observed = raw.observed && typeof raw.observed === 'object' && !Array.isArray(raw.observed) ? raw.observed : {};
  const partOnlyF1 = num(raw.partOnlyF1) ?? num(observed.partOnlyF1);
  const partColorF1 = num(raw.partColorF1) ?? num(observed.partColorF1);
  const connF1 = num(raw.connF1) ?? num(observed.connF1);
  const g = raw.gate && typeof raw.gate === 'object' && !Array.isArray(raw.gate) ? raw.gate : null;
  // 「三个观测值全缺 + 没有判定」等于没有结论：读作 null，而不是一个空壳对象。
  if (partOnlyF1 === null && partColorF1 === null && connF1 === null && !g) return null;
  const gate = g ? {
    ok: typeof g.ok === 'boolean' ? g.ok : null,
    code: typeof g.code === 'string' && g.code ? g.code : null,
    reasons: Array.isArray(g.reasons) ? g.reasons.map((r) => String(r)) : [],
    ...(g.required && typeof g.required === 'object' ? { required: { ...g.required } } : {}),
  } : null;
  return {
    partOnlyF1,
    partColorF1,
    connF1,
    gate,
    ...(raw.binding && typeof raw.binding === 'object' && !Array.isArray(raw.binding) ? { binding: { ...raw.binding } } : {}),
    ...(typeof raw.truthPath === 'string' && raw.truthPath ? { truthPath: raw.truthPath } : {}),
    ...(typeof raw.measuredAt === 'string' && raw.measuredAt ? { measuredAt: raw.measuredAt } : {}),
  };
}

/**
 * 从一条 run 记录里读 Part F1 结论（`summary.diagnose.partF1`，兼容 `summary.partF1`）。
 * 没有该字段的旧记录 → `null`（兼容口径见 `normalizePartF1`）。
 */
export function readRunPartF1(run) {
  const raw = run?.summary?.diagnose?.partF1 ?? run?.summary?.partF1 ?? null;
  return normalizePartF1(raw);
}

/**
 * 当前**声明的** Part F1 真值/上界绑定（只做路径归一，不读文件内容、不算指标）。
 *
 * 存在的意义：diagnose run 的复用指纹（`stageInputs` → `stageParamsDigest`）只含 `render`，
 * 因为 `tools/photo-loop.mjs` 是冻结门面（导出 73 / ≤650 行）。所以「同一个模型 + 同一份清单
 * 但换了真值/上界」时诊断 run 会被当成 reused，拿旧绑定的结论给新绑定作证。
 * 把「本次声明的绑定」单独归一出来，读取方（`gates.readBoundPartF1`）即可判断记录是否过期。
 *
 * @returns {null|{truth:string, truthFile:string, ceilings:string|null, model:string|null}}
 */
export function expectedPartF1Binding(ctx) {
  const opts = ctx?.opts ?? {};
  const nested = opts.partF1 && typeof opts.partF1 === 'object' && !Array.isArray(opts.partF1) ? opts.partF1 : {};
  const pickStr = (...vals) => vals.find((v) => typeof v === 'string' && v.trim()) || null;
  const truthRaw = pickStr(opts.truth, opts.gt, opts.truthModel, opts.gtModel, opts.partF1Truth, nested.truth, nested.gt, ctx?.truthFile);
  if (!truthRaw) return null;
  const root = ctx?.repoRoot || REPO_ROOT;
  const abs = (p) => (path.isAbsolute(p) ? p : path.resolve(root, p));
  let ceilings = null;
  for (const v of [opts.ceilings, opts.partF1Ceilings, nested.ceilings, ctx?.ceilings]) {
    if (typeof v === 'string' && v.trim()) { ceilings = relPosix(root, abs(v)); break; }
    if (v && typeof v === 'object') { ceilings = 'inline'; break; }
  }
  if (!ceilings) {
    const sessionFixture = ctx?.loopDir ? path.join(ctx.loopDir, 'part-f1-ceilings.json') : null;
    if (sessionFixture && existsFile(sessionFixture)) ceilings = relPosix(root, sessionFixture);
  }
  return {
    truth: relPosix(root, abs(truthRaw)),
    truthFile: abs(truthRaw),
    ceilings,
    model: typeof opts.partF1Model === 'string' && opts.partF1Model
      ? opts.partF1Model
      : (typeof nested.model === 'string' && nested.model ? nested.model : null),
  };
}

/** 参与「整机姿态」判定的照片 kind：只有它们缺 roll 才算机位未标定。
 *  `detail`（细节特写）与 `manual`（说明书页）不定义模型姿态，只登记不阻断。
 *
 *  为什么看 roll：`initPhotoSet` 只继承 azimuth/elevation/kind（src/core/photo-convert.js:301-410），
 *  **从不写 roll**；能写出 roll 的只有人工清单或 `calibratePhoto`。所以「有 roll」是「被标定过」的
 *  必要条件，而 `photo-init` 的 `azimuth: 0` 只是默认值，绝不能当作 0° 正面已确认。 */
export const POSE_CRITICAL_KINDS = Object.freeze(['exterior', 'bottom']);
export const POSE_FIELDS = Object.freeze(['azimuth', 'elevation', 'roll']);

export class PhotoLoopError extends Error {
  constructor(code, message, { details = null, status = 400 } = {}) {
    super(message);
    this.name = 'PhotoLoopError';
    this.code = code;
    this.details = details;
    this.status = status;
  }
}

// ------------------------------------------------------------------ 小工具

export const relPosix = (root, file) => path.relative(root, file).split(path.sep).join('/');
export const sha256Bytes = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
export const nowIso = () => new Date().toISOString();

export function existsFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

export function readJsonFile(p) {
  const raw = fs.readFileSync(p, 'utf8');
  // 去掉 UTF-8 BOM：Windows 上被记事本保存过的清单会带 BOM，JSON.parse 会直接抛错。
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  return JSON.parse(text);
}

export function readJsonSafe(p) {
  try { return readJsonFile(p); } catch { return null; }
}

export function ensureDir(p) {
  fs.mkdirSync(p, { recursive: true });
  return p;
}

/** 与 session-store 的 writeFileAtomic 同口径（同目录临时文件 + rename），保证半写不可见。 */
export function writeJsonAtomic(file, value) {
  ensureDir(path.dirname(file));
  const body = `${JSON.stringify(value, null, 2)}\n`;
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${Date.now().toString(36)}.tmp`);
  fs.writeFileSync(tmp, body, 'utf8');
  fs.renameSync(tmp, file);
  return file;
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err && err.code === 'EPERM'; }
}

// ------------------------------------------------------------------ 固定命令集

/**
 * 允许执行的**全部**外部命令。每个 builder 返回 `{ file, args }`，绝不接受拼接后的字符串。
 * 任何新增命令都必须出现在这里——`runFixed()` 只认这张表，执行器与 CLI 共用。
 */
export const COMMANDS = Object.freeze({
  'node-check': ({ script }) => ({ file: process.execPath, args: ['--check', script] }),
  'node-script': ({ script, argv = [] }) => ({ file: process.execPath, args: [script, ...argv] }),
  'photo-init': ({ dir, out }) => ({ file: process.execPath, args: [CLI, 'photo-init', dir, '-o', out] }),
  // `--model` 必须传（P0-3）：不传时 check-photos 只看外观机位，模型里的可开合设计
  // （hinge/removable 的 open/interior/module）会被整条忽略，于是「机关照片一张没拍」也判 complete。
  'check-photos': ({ photos, dir, model, preset, bom }) => ({
    file: process.execPath,
    args: [
      CLI, 'check-photos', photos, '--dir', dir,
      ...(model ? ['--model', model] : []),
      ...(preset && preset !== 'full-orbit' ? ['--preset', preset] : []),
      ...(bom ? ['--bom', typeof bom === 'string' ? bom : JSON.stringify(bom)] : []),
    ],
  }),
  scaffold: ({ photos, dir, model, script, modelOut, archetype, dimsBase, dims, aspectXY, whiteRescue }) => ({
    file: process.execPath,
    args: [
      CLI, 'scaffold', '--photos', photos, '--dir', dir,
      // `--dims` 与 `-m` 相互独立：旧实现写成 `model ? ['-m', model] : dims ? ['--dims', dims] : []`，
      // 于是带参考模型时显式 --dims 被默默丢掉，绝对尺度完全不受控。
      ...(model ? ['-m', model] : []),
      ...(dims ? ['--dims', dims] : []),
      ...(aspectXY != null ? ['--aspect-xy', String(aspectXY)] : []),
      '-o', script, '--model-out', modelOut, '--bands', '5',
      // 构型识别与绝对尺度必须与会话任务参数一致（纯照片模式下没有 --dims 就由基准格数反解，
      // 不再硬编码 10x10x30——那会把任意实物都强行定成同一尺寸）。
      ...(archetype ? ['--archetype', archetype] : []),
      ...(dimsBase ? ['--dims-base', dimsBase] : []),
      ...(whiteRescue ? ['--white-rescue'] : []),
    ],
  }),
  validate: ({ model, photos }) => ({
    file: process.execPath,
    args: [CLI, 'validate', model, ...(photos ? ['--photos', photos] : []), '--seam-audit', '--motion-audit', '--pretty'],
  }),
  'convert-diagnose': ({ model, photos, dir, out, render }) => ({
    file: process.execPath,
    args: [CLI, 'convert-diagnose', model, '--photos', photos, '--dir', dir, '-o', out, ...(render ? [] : ['--no-render'])],
  }),
  diff: ({ model, photos, dir, outDir }) => ({
    file: process.execPath,
    args: [CLI, 'diff', model, '--photos', photos, '--dir', dir, '--out-dir', outDir, '--w', '640', '--mode', 'joint', '--pretty'],
  }),
  viewer: ({ model, out }) => ({ file: process.execPath, args: [CLI, 'viewer', model, '-o', out] }),
  booklet: ({ model, out }) => ({ file: process.execPath, args: [CLI, 'booklet', model, '-o', out] }),
  'export-ldraw': ({ model, out }) => ({ file: process.execPath, args: [CLI, 'export-ldraw', model, '-o', out] }),
});

const CLI = path.resolve(REPO_ROOT, CLI_REL);

/** 参数合法性：必须是字符串、非空、不含 NUL/换行（防止把额外参数塞进单个值）。 */
export function assertArg(value, label) {
  if (typeof value !== 'string' || !value) {
    throw new PhotoLoopError('invalid-arg', `${label} 必须是非空字符串，收到 ${JSON.stringify(value)}`);
  }
  if (/[\0\r\n]/.test(value)) {
    throw new PhotoLoopError('invalid-arg', `${label} 含控制字符（NUL/换行），拒绝执行`);
  }
  return value;
}

/**
 * 按名字执行固定命令（唯一执行入口）。
 * @returns {Promise<{name:string,file:string,args:string[],exitCode:number,ms:number,timedOut:boolean,stdout:string,stderr:string,logFile?:string}>}
 */
export async function runFixed(name, params = {}, {
  cwd = REPO_ROOT, timeoutMs = 300000, logFile = null, env = null, spawnImpl = spawn,
} = {}) {  const build = COMMANDS[name];
  if (!build) throw new PhotoLoopError('unknown-command', `${name} 不在固定命令集内；不会执行任意命令`);
  const { file, args } = build(params);
  if (file !== process.execPath) {
    throw new PhotoLoopError('non-node-command', `只允许用当前 Node 执行：${file}`);
  }
  const safeArgs = args.map((a, i) => assertArg(String(a ?? ''), `${name}.args[${i}]`));
  const started = process.hrtime.bigint();
  const timeout = Math.max(1, Math.min(Number(timeoutMs) || 300000, 900000));
  const out = await new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const child = spawnImpl(file, safeArgs, {
      cwd,
      shell: false,          // 硬约束：永不经过 shell
      windowsHide: true,
      env: env || process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }, timeout);
    timer.unref?.();
    child.stdout?.on('data', (c) => { stdout += c.toString('utf8'); if (stdout.length > 4_000_000) stdout = stdout.slice(-2_000_000); });
    child.stderr?.on('data', (c) => { stderr += c.toString('utf8'); if (stderr.length > 4_000_000) stderr = stderr.slice(-2_000_000); });
    child.on('error', (err) => { clearTimeout(timer); resolve({ stdout, stderr: `${stderr}\n${err.message}`, exitCode: -1, timedOut }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ stdout, stderr, exitCode: Number.isInteger(code) ? code : -1, timedOut }); });
  });
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  if (logFile) {
    ensureDir(path.dirname(logFile));
    fs.writeFileSync(logFile, [
      `# ${name} @ ${nowIso()}`,
      `# file: ${file}`,
      `# args: ${JSON.stringify(safeArgs)}`,
      `# cwd: ${cwd}`,
      `# exitCode: ${out.exitCode}  ms: ${ms.toFixed(0)}  timedOut: ${out.timedOut}`,
      '--- stdout ---', out.stdout,
      '--- stderr ---', out.stderr,
      '',
    ].join('\n'), 'utf8');
  }
  return { name, file, args: safeArgs, ms: Math.round(ms), ...out, logFile };
}

/** 从命令 stdout 里取 JSON：优先整段，其次最后一个以 `{` 开头的非空行。 */
export function parseCliJson(stdout) {
  const text = String(stdout || '').trim();
  if (!text) throw new PhotoLoopError('empty-output', '命令没有输出');
  try { return JSON.parse(text); } catch { /* 继续按行取 */ }
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (!lines[i].startsWith('{')) continue;
    try { return JSON.parse(lines[i]); } catch { /* 继续 */ }
  }
  throw new PhotoLoopError('bad-json', `命令输出不是 JSON：${text.slice(0, 200)}`);
}

// ------------------------------------------------------------------ 指纹

/**
 * 输入指纹：`sha256-raw-v1`（原始字节 sha256）。
 * 为什么不用跨平台归一：run 缓存落在 `work/`（gitignore，本机），跨机器复用本就不成立；
 * 而 CRLF 归一会让「同一路径换行风格变了」不被发现——那是真实的输入变化。
 * 输出 `{ path, abs, bytes, sha256, exists }`，路径统一 POSIX 相对仓库根/工作根。
 */
export function fingerprintFiles(baseDir, files) {
  return files.map((file) => {
    const abs = path.isAbsolute(file) ? file : path.resolve(baseDir, file);
    try {
      const buf = fs.readFileSync(abs);
      return {
        path: path.isAbsolute(file) ? abs : String(file).replace(/\\/g, '/'),
        abs, bytes: buf.length, sha256: sha256Bytes(buf), exists: true,
      };
    } catch {
      return { path: path.isAbsolute(file) ? abs : String(file).replace(/\\/g, '/'), abs, bytes: 0, sha256: null, exists: false };
    }
  });
}

/** 指纹集合的摘要：只看 `path:sha256`，排序后求 sha256；缺失文件记为 `:missing`（缺失本身必须改变摘要）。 */
export function inputDigestOf(fingerprints) {
  const lines = fingerprints
    .map((f) => `${f.path}:${f.exists ? f.sha256 : 'missing'}`)
    .sort();
  return sha256Bytes(Buffer.from(lines.join('\n'), 'utf8'));
}

// ------------------------------------------------------------------ 机位判定

/**
 * 单张照片的机位结论。
 * @returns {{id,file,kind,poseSource:'measured'|'assumed'|'unknown',azimuth,elevation,roll,missing:string[],note?:string}}
 */
export function classifyPhotoPose(photo) {
  const p = photo || {};
  const present = POSE_FIELDS.filter((f) => Number.isFinite(p[f]));
  const missing = POSE_FIELDS.filter((f) => !Number.isFinite(p[f]));
  // roll 是「被标定过」的必要条件：photo-init 从不写 roll（见 POSE_FIELDS 注释）。
  let poseSource;
  if (!Number.isFinite(p.azimuth) || !Number.isFinite(p.elevation)) poseSource = 'unknown';
  else if (!Number.isFinite(p.roll)) poseSource = 'assumed';
  else poseSource = 'measured';
  return {
    id: typeof p.id === 'string' ? p.id : null,
    file: typeof p.file === 'string' ? p.file : null,
    kind: typeof p.kind === 'string' ? p.kind : 'exterior',
    state: p.state ?? null,
    poseSource,
    azimuth: Number.isFinite(p.azimuth) ? p.azimuth : null,
    elevation: Number.isFinite(p.elevation) ? p.elevation : null,
    roll: Number.isFinite(p.roll) ? p.roll : null,
    present,
    missing,
    ...(p.poseSource ? { declaredSource: p.poseSource } : {}),
  };
}

export function resolveLoopPaths({ repoRoot = REPO_ROOT, workRoot = null, sessionId, sessionDir = null } = {}) {
  if (typeof sessionId !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(sessionId)) {
    throw new PhotoLoopError('invalid-session', '会话 id 只允许字母数字与 . _ -（1–64 字符，且不以符号开头）');
  }
  const root = path.resolve(workRoot || repoRoot);
  // sessionDir 显式给定时优先（服务端执行器手里已经有 store.paths.sessionDir，
  // 直接沿用可避免「workRoot → work/<id>」二次拼接把路径变成 work/work/<id>）。
  const resolvedSessionDir = sessionDir ? path.resolve(sessionDir) : path.join(root, 'work', sessionId);
  const loopDir = path.join(resolvedSessionDir, 'loop');
  const runsDir = path.join(resolvedSessionDir, 'runs');
  const exportsDir = path.join(resolvedSessionDir, 'exports');
  const photosDir = path.join(resolvedSessionDir, 'photos');
  const modelFile = path.join(resolvedSessionDir, 'model.brick.json');
  return {
    repoRoot: path.resolve(repoRoot),
    workRoot: root,
    sessionId,
    sessionDir: resolvedSessionDir,
    loopDir,
    runsDir,
    exportsDir,
    photosDir,
    modelFile,
    statusFile: path.join(resolvedSessionDir, 'status.json'),
    correctionFile: path.join(resolvedSessionDir, 'corrections.ndjson'),
    resolutionFile: path.join(resolvedSessionDir, 'corrections.resolution.ndjson'),
    manifestFile: path.join(loopDir, 'photos.json'),
    checkFile: path.join(loopDir, 'photos.check.json'),
    poseFile: path.join(loopDir, 'photos.pose.json'),
    scaffoldScript: path.join(loopDir, 'gen-scaffold.mjs'),
    scaffoldModel: path.join(loopDir, 'scaffold.brick.json'),
    observationsFile: path.join(resolvedSessionDir, 'observations.json'),
    sessionLockFile: path.join(resolvedSessionDir, '.session.lock'),
    paths: {
      // 与 session-store 的 paths 形状保持兼容（执行器会把 ctx.paths 直接传进来）
      root: path.resolve(repoRoot),
      sessionDir: resolvedSessionDir,
      sessionDirRelative: relPosix(path.resolve(repoRoot), resolvedSessionDir),
      photosDir,
      photosDirRelative: relPosix(path.resolve(repoRoot), photosDir),
      modelFile,
      statusFile: path.join(resolvedSessionDir, 'status.json'),
      correctionFile: path.join(resolvedSessionDir, 'corrections.ndjson'),
      correctionFileRelative: relPosix(path.resolve(repoRoot), path.join(resolvedSessionDir, 'corrections.ndjson')),
      resolutionFile: path.join(resolvedSessionDir, 'corrections.resolution.ndjson'),
      resolutionFileRelative: relPosix(path.resolve(repoRoot), path.join(resolvedSessionDir, 'corrections.resolution.ndjson')),
      stateFile: path.join(resolvedSessionDir, 'state.json'),
      stateFileRelative: relPosix(path.resolve(repoRoot), path.join(resolvedSessionDir, 'state.json')),
    },
  };
}

/** 会话是否被另一个存活进程持写（服务端在跑时，standalone 导出会互相覆盖 state.json）。 */
export function liveSessionOwner(lockFile) {
  try {
    const raw = fs.readFileSync(lockFile, 'utf8').trim();
    const info = JSON.parse(raw);
    if (info && Number.isInteger(info.pid) && info.pid !== process.pid && pidAlive(info.pid)) return info;
  } catch { /* 没有锁文件或内容不完整 */ }
  return null;
}

/** 只要模型文件存在就给出它的稳定 sha（与 session-store 的 stableHash 同口径）。 */
export function modelBinding(modelFile) {
  if (!existsFile(modelFile)) return { present: false, sha: null, bytes: 0 };
  const buf = fs.readFileSync(modelFile);
  let sha = null;
  try { sha = stableHash(JSON.parse(buf.toString('utf8'))); } catch { sha = `raw:${sha256Bytes(buf)}`; }
  return { present: true, sha, bytes: buf.length };
}

/** 照片集绑定值：内容 sha256 的排序集合哈希（与 session-store.photoSetHash 同口径）。 */
export function photoBinding(photosDir) {
  let names = [];
  try {
    names = fs.readdirSync(photosDir).filter((f) => /\.(jpe?g|png|webp)$/i.test(f) && !f.startsWith('.')).sort();
  } catch { names = []; }
  const files = names.map((file) => {
    const abs = path.join(photosDir, file);
    const buf = fs.readFileSync(abs);
    return { file, sha256: sha256Bytes(buf), bytes: buf.length };
  });
  return { hash: photoSetHash(files), count: files.length, files };
}

// ------------------------------------------------------------------ run 记录

/** 扫描 `runs/<runId>/run.json`，按 startedAt 倒序返回（损坏的 run 单独收集，不静默丢弃）。 */
export function listRuns(runsDir) {
  let ids = [];
  try {
    ids = fs.readdirSync(runsDir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => e.name);
  } catch { return { runs: [], corrupt: [] }; }
  const runs = [];
  const corrupt = [];
  for (const id of ids) {
    const file = path.join(runsDir, id, 'run.json');
    const raw = readJsonSafe(file);
    if (!raw || typeof raw !== 'object') { corrupt.push({ runId: id, file }); continue; }
    runs.push({ ...raw, runId: raw.runId || id, dir: path.join(runsDir, id) });
  }
  runs.sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')));
  return { runs, corrupt };
}

/**
 * 找到「可复用」的已完成 run：同 stage、`status === 'ok'`、`inputDigest` 相同。
 * 只看 inputs 指纹，不看 outputs（scaffold 产物含 generatedAt，outputs 永远会变——计划 §5.3）。
 */
export function findReusableRun(runs, stage, inputDigest) {
  return runs.find((r) => r.stage === stage && r.status === 'ok' && r.inputDigest === inputDigest) || null;
}

/**
 * 找到与当前版本绑定的最近一次成功 run（导出前置证据用）。
 *
 * **不只看 run.json 的 status/bindings**（审查 F2）：只写两份 `status:"ok"` 的 run.json、不写
 * `validate.json` / `diff.summary.json` 时，旧实现照样返回证据 → `exportGate.passed=true`。
 * 这里额外要求证据文件真实存在、可解析，且含**阶段自己写出的 `evaluation` 结论**（不是空壳）。
 *
 * 审查 B5：证据文件还能被原地改写。`run.json` 写入时已记录每个 output 的 sha256（`runStage`
 * 收尾现算），因此这里必须复核「磁盘上的证据字节 = run.json 记录的 sha256」；不符即视为
 * 证据被篡改，返回 `{run:null, tampered:true}` 而不是当作通过。
 */
export function findEvidenceRun(runs, stage, bindings) {
  for (const r of runs) {
    if (r.stage !== stage || r.status !== 'ok') continue;
    if (!r.bindings) continue;
    if (r.bindings.modelSha !== bindings.modelSha || r.bindings.photoHash !== bindings.photoHash) continue;
    // 审查 B3：清单内容（az/el/roll/kind/state）也是 diff 的输入。旧 run 没有该字段时
    // 视为「不可证明一致」——不把它当当前证据（宁可重跑，也不拿错机位结论交付）。
    if (typeof r.bindings.manifestDigest !== 'string' || r.bindings.manifestDigest !== bindings.manifestDigest) continue;
    const evidence = inspectEvidenceOfRun(r);
    // 证据被改写（B5）与「没有证据」同效：不得当作通过。被篡改的 run 另外由
    // `tamperedEvidenceRuns()` 报进状态，不静默吞掉。
    if (evidence.ok) return r;
  }
  return null;
}

/** 一条 run 的证据体检：`{ok, reason, run, file, data}`。`reason` ∈ ok / missing / unparsed / no-evaluation / tampered。 */
export function inspectEvidenceOfRun(run) {
  const none = (reason) => ({ ok: false, reason, run, file: null, data: null });
  if (!run || !run.dir) return none('missing');
  const file = run.stage === 'validate' ? 'validate.json'
    : run.stage === 'diff' ? 'diff.summary.json'
      : null;
  if (!file) return none('missing');
  const abs = path.join(run.dir, file);
  const data = readJsonSafe(abs);
  if (!data || typeof data !== 'object') return none('unparsed');
  if (!data.evaluation || typeof data.evaluation !== 'object') return none('no-evaluation');
  if (typeof data.evaluation.ok !== 'boolean') return none('no-evaluation');
  // 与 run.json 记录的 output sha256 比对（审查 B5）。
  const recorded = Array.isArray(run.outputs)
    ? run.outputs.find((o) => typeof o?.path === 'string' && path.resolve(REPO_ROOT, o.path) === path.resolve(abs))
    : null;
  if (recorded && typeof recorded.sha256 === 'string' && recorded.sha256) {
    let actual = null;
    try { actual = sha256Bytes(fs.readFileSync(abs)); } catch { actual = null; }
    if (actual !== recorded.sha256) return { ok: false, reason: 'tampered', run, file: abs, data, expected: recorded.sha256, actual };
  }
  return { ok: true, reason: 'ok', run, file: abs, data };
}

/** 证据 run 的结论文件（validate.json / diff.summary.json）；缺失、不可解析、缺 evaluation 或被改 → null。 */
export function evidenceOfRun(run) {
  const res = inspectEvidenceOfRun(run);
  return res.ok ? { file: res.file, data: res.data } : null;
}

/** 当前会话里「有结论但证据被改写」的 run（报给用户/状态，不静默忽略）。 */
export function tamperedEvidenceRuns(runs) {
  return runs
    .filter((r) => r.stage === 'validate' || r.stage === 'diff')
    .filter((r) => r.status === 'ok')
    .map((r) => ({ run: r, res: inspectEvidenceOfRun(r) }))
    .filter((x) => x.res.reason === 'tampered')
    .map((x) => ({ runId: x.run.runId, stage: x.run.stage, file: relPosix(REPO_ROOT, x.res.file), expected: x.res.expected, actual: x.res.actual }));
}

/**
 * 崩溃恢复：`status === 'running'` 且进程已不在 → 标 `interrupted`（不重跑、不标成功）。
 * `status === 'running'` 且 pid 仍是本进程（上一次同步调用被打断）→ 也标 interrupted，因为
 * 本模块的 run 是同步推进的，进程内不存在「另一处还在跑同一个 run」的情形。
 */
export function recoverRuns(runsDir, { pid = process.pid, now = nowIso } = {}) {
  const { runs, corrupt } = listRuns(runsDir);
  const interrupted = [];
  for (const run of runs) {
    if (run.status !== 'running') continue;
    const alive = run.pid === pid ? false : pidAlive(run.pid);
    if (alive) continue;   // 另一个活着的进程正在跑：不动它
    const next = {
      ...run,
      status: 'interrupted',
      endedAt: now(),
      error: { code: 'interrupted', message: `执行进程 ${run.pid ?? '未知'} 已不在，run 在 ${run.startedAt ?? '未知时间'} 中断（未完成，不重跑）` },
    };
    delete next.dir;
    writeJsonAtomic(path.join(run.dir, 'run.json'), next);
    interrupted.push({ runId: run.runId, stage: run.stage });
  }
  return { interrupted, corrupt };
}

/** 新 runId：`<stage>-<UTC 时间戳>-<输入指纹前 6>-<4 位随机>`。
 *  时间戳只到秒，同一秒内对同一输入用 `--force` 连跑两次会撞号并互相覆盖，随机后缀就是为这个。 */
export function newRunId(stage, inputDigest, now = new Date()) {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const nonce = crypto.randomBytes(2).toString('hex');
  return `${stage}-${stamp}-${String(inputDigest).slice(0, 6)}-${nonce}`;
}

// ------------------------------------------------------------------ 阶段上下文

const ENGINE_FILES = Object.freeze([
  'src/core/photo-convert.js', 'src/core/core.js', 'src/core/diff.js', 'src/core/photo-revise.js',
  'src/core/diff-provenance.js', 'src/core/roll-consensus.js', 'src/core/external-photo-mask.js',
  'src/ldraw/loader.mjs', CLI_REL, 'tools/photo-loop.mjs',
]);
const CATALOG_FILES = Object.freeze(['catalog/parts.json', 'catalog/parts-ldraw.json', 'catalog/colors.json']);

/**
 * 建一个阶段上下文。`store` 可选（服务端执行器会传进来）；不传时所有绑定值直接现算，
 * 与 session-store 的 `stableHash` / `photoSetHash` 同口径，因此与产物 stale 判定一致。
 */
export function createLoopContext({
  repoRoot = REPO_ROOT, workRoot = null, sessionId, sessionDir = null, store = null,
  photos = null, photoDir = null, opts = {}, log = null, runner = runFixed, calibrate = null, revision = null,
} = {}) {
  const layout = resolveLoopPaths({ repoRoot, workRoot, sessionId, sessionDir });
  // 清单来源：`--photos` 可以直接指向仓库里的样例清单（如 examples/lantern.photos.gt.json）。
  // 但 photo-loop 的 inspect/calibrate 会把结果**写回 ctx.manifestFile**——若那个路径就是
  // 仓库样例本身，一次 `inspect --calibrate` 或 `--init` 就会把样例改掉（实测踩过：
  // examples/lantern.photos.gt.json 的 4 张实测 roll 被 photo-init 抹成 null）。
  //
  // 因此：外部清单先**复制进会话**（loop/photos.json）再当工作副本用。
  // 这样所有写操作只落在会话目录，仓库里的样例保持只读。
  // 已经是会话内路径（或显式给了 sessionDir 的工作副本）时不复制，避免自我覆盖。
  const externalManifest = photos ? path.resolve(photos) : null;
  const sessionManifest = layout.manifestFile;
  let manifestFile = externalManifest || sessionManifest;
  if (externalManifest && externalManifest !== path.resolve(sessionManifest)) {
    try {
      fs.mkdirSync(path.dirname(sessionManifest), { recursive: true });
      fs.copyFileSync(externalManifest, sessionManifest);
      manifestFile = sessionManifest;
    } catch {
      // 复制失败（只读分区等）时退回原路径：宁可让写操作失败，也不要静默改源。
      manifestFile = externalManifest;
    }
  }
  const photosDir = photoDir ? path.resolve(photoDir) : layout.photosDir;
  return {
    ...layout,
    store,
    manifestFile,
    photosDir,
    opts: { ...opts },
    log: typeof log === 'function' ? log : () => {},
    runner,
    calibrate,
    revision,
  };
}

export function engineInputs(ctx) {
  return fingerprintFiles(ctx.repoRoot, [...ENGINE_FILES, ...CATALOG_FILES]);
}

export function manifestInputs(ctx) {
  const set = readJsonSafe(ctx.manifestFile);
  const files = Array.isArray(set?.photos)
    ? set.photos.flatMap((p) => [p.file, p.foregroundMask?.file].filter(Boolean).map(file => path.isAbsolute(file) ? file : path.join(ctx.photosDir, file)))
    : [];
  return fingerprintFiles(ctx.repoRoot, [ctx.manifestFile, ...files]);
}

export function modelInputs(ctx) {
  return fingerprintFiles(ctx.repoRoot, [ctx.modelFile]);
}

/**
 * 照片清单的**内容摘要**（审查 B3 / 复核 P1-1）。
 *
 * `photoHash`（= session-store 的 `photoSetHash`）只覆盖「照片文件的 sha256 集合」。清单里还有
 * 一批字段同样决定 diff 的打分结果，但改它们不会改变照片字节：
 *   · `azimuth / elevation / roll / kind / state / id / file` —— 机位与是否参与打分；
 *   · `subject` —— **掩膜输入**（`runDiff` 把它传给 `extractPhotoMask`），改了就是另一块掩膜；
 *   · `mechanism` —— 决定这张照片归属哪个可开合件（影响机关覆盖度与 skipped 判定）；
 *   · 清单级 `skipped` —— 覆盖度证据本身（复核 P0-1：旧摘要不含它，于是「把缺位写进 skipped」
 *     既不改变摘要、又让 complete 从 false 变 true，旧 diff 证据继续有效）。
 *
 * 因此这里对上述全部字段做规范化摘要，写进 run.bindings，`findEvidenceRun` 一并比对。
 */
/** 模型里「会影响照片要求」的部分摘要：机关 id/type（决定 open/interior/module 槽位）。 */
export function mechanismsDigestOf(model) {
  const list = Array.isArray(model?.mechanisms) ? model.mechanisms : [];
  const view = list
    .map((m) => ({ id: m?.id ?? null, type: m?.type ?? null }))
    .sort((a, b) => String(a.id).localeCompare(String(b.id)));
  return stableHash({ mechanisms: view });
}

export function manifestDigestOf(photoSet, photosDir = null) {
  const list = Array.isArray(photoSet?.photos) ? photoSet.photos : [];
  const view = list.map((p) => ({
    id: p?.id ?? null,
    file: p?.file ?? null,
    sha256: p?.sha256 ?? null,
    kind: p?.kind ?? null,
    azimuth: Number.isFinite(p?.azimuth) ? p.azimuth : null,
    elevation: Number.isFinite(p?.elevation) ? p.elevation : null,
    roll: Number.isFinite(p?.roll) ? p.roll : null,
    state: p?.state ?? null,
    // 掩膜输入：只有显式给了 subject 才参与摘要（未给 = null，与「空数组」区分开）。
    subject: Array.isArray(p?.subject) && p.subject.length === 4 && p.subject.every((v) => Number.isFinite(v))
      ? p.subject.map((v) => Number(v))
      : null,
    mechanism: p?.mechanism ?? null,
    ...(p?.foregroundMask != null ? {
      foregroundMask: p.foregroundMask,
      // 复用历史diff前也重验磁盘字节，防止只改PNG、不改声明时继续签收旧证据。
      ...(photosDir && p.foregroundMask.file ? { foregroundMaskBytes: (() => {
        const fp = fingerprintFiles(photosDir, [p.foregroundMask.file])[0];
        return { sha256: fp.sha256, bytes: fp.bytes, exists: fp.exists };
      })() } : {}),
    } : {}),
  }));
  // 与清单里的顺序无关：按 id/file 排序后再摘要（否则重排清单会误判为「变了」）。
  view.sort((a, b) => String(a.id ?? a.file ?? '').localeCompare(String(b.id ?? b.file ?? '')));
  const skipped = (Array.isArray(photoSet?.skipped) ? photoSet.skipped : [])
    .map((s) => ({ slot: s?.slot ?? null, reason: s?.reason ?? null }))
    .sort((a, b) => String(a.slot).localeCompare(String(b.slot)));
  const mechanisms = (Array.isArray(photoSet?.mechanisms) ? photoSet.mechanisms : [])
    .map((m) => ({ id: m?.id ?? null, type: m?.type ?? null }))
    .sort((a, b) => String(a.id).localeCompare(String(b.id)));
  return stableHash({ photos: view, count: list.length, skipped, mechanisms });
}

/** 当前绑定值（导出/证据核对用）。 */
export function currentBindings(ctx) {
  const model = ctx.store
    ? (() => { const v = ctx.store.getVersions(); return { present: v.model.present, sha: v.model.sha, bytes: null, n: v.model.n }; })()
    : (() => { const b = modelBinding(ctx.modelFile); return { ...b, n: null }; })();
  const photos = ctx.store
    ? (() => { const v = ctx.store.getVersions(); return { hash: v.photos.hash, count: v.photos.count, files: [] }; })()
    : photoBinding(ctx.photosDir);
  const manifest = readJsonSafe(ctx.manifestFile);
  return {
    modelSha: model.sha, modelN: model.n, modelPresent: model.present,
    photoHash: photos.hash, photoCount: photos.count,
    // 清单内容摘要（B3）：binding 里必须带上，否则「改 roll 不改照片字节」会让旧证据继续有效。
    manifestDigest: manifest ? manifestDigestOf(manifest, ctx.photosDir) : null,
  };
}

// ------------------------------------------------------------------ 阶段实现

export function stageDir(ctx, runId) {
  return ensureDir(path.join(ctx.runsDir, runId));
}

export function cliLog(ctx, dir, name, index = 0) {
  return path.join(dir, `cmd-${String(index).padStart(2, '0')}-${name}.log`);
}

/** 读回 manifest；缺失时返回 null（不抛错——「没有清单」是证据缺失，不是异常）。 */
export function loadManifest(ctx) {
  const set = readJsonSafe(ctx.manifestFile);
  return set && Array.isArray(set.photos) ? set : null;
}

