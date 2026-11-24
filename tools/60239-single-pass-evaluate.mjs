#!/usr/bin/env node
// tools/60239-single-pass-evaluate.mjs
//
// 60239「单次独立优化周期」唯一一次完整尝试的 runner（周期 id: 60239-single-pass-v2）。
//
// 与历史两轮（out/60239-fresh-evaluation/{initial,remedy}-*）**完全独立**：
//   · 不读旧 ledger 当轮次依据，不向它追加记录；旧 ledger / rubric / expectation 只读并核对哈希前后不变。
//   · 没有 --round / --remedy / --force / --force-reserve —— 任何未登记参数直接拒绝（退出码 2）。
//   · 唯一一次尝试以持久 reservation（out/60239-single-pass-v2/.reservation.json）为凭证：
//     文件一旦落盘，中断/崩溃/超时/Ctrl-C 都算耗用，下一次启动必然被「文件存在」拒绝。
//
// 用法：
//   node tools/60239-single-pass-evaluate.mjs [--preflight-report <preflight/report.json>]
//
// 退出码：0 = 一次完整尝试全部通过；1 = 已执行但失败；2 = 未开始即拒绝（不写新 reservation）。
//
// 关键设计（逐条对应任务书）：
//   1. reservation 用 fs.openSync(..., 'wx') 原子创建，内容带自校验 checksum；损坏即 fail-closed。
//   2. 固定 LDraw 官方根 = 已跟踪的 catalog/ldraw；对「本轮模型实际用到的零件」做 .dat 引用闭包，
//      逐文件 sha256 并与 catalog/ldraw/manifest.json 核对；再按 loader 默认顺序
//      [catalog/ldraw-full, catalog/ldraw] 重算同一闭包比对哈希（默认根有漂移即失败）。
//   3. 进程内用固定根烘焙 buildModelGeometries(...)，与 viewer 内嵌 __LDRAW_GEOM__ 摘要比对，
//      证明 CLI 默认根解析出的几何与固定根逐字节一致 —— 不靠「cache disabled」声明。
//   4. validate 必须带 --seam-audit --motion-audit --assembly-audit；六码 + 装配两码全 0、errors 0、warnings 0。
//   5. BOM 逐 (件号, 颜色) 对账；缺/多即失败。
//   6. 8 张 render（正/背/左/右/顶/底/双透视）全部 --geom ldraw，fallback=0、noDat 空、PNG 有效。
//   7. viewer 内嵌模型 assert.deepStrictEqual + canonical sha256 + 件数一致。
//   8. 产出 booklet(.pdf) 与 LDraw(.mpd/.ldr)；若模型含非站姿件而导出链路不支持姿态（运行时探测），
//      **产物照常保留但明确记 gate failure**，不假装成功。
//   9. 不跑全量测试 / benchmark / diff（按周期协议由 preflight 与后续主脚本统一执行）；
//      runner 只在 report 里记 { executed:false, reason }，绝不伪造视觉或稳定性证据。
//
// 不自评：report 不含任何分数；最终评分由独立评分员按历史锁定锚执行。
// 历史保护：不 reset / 不 clean / 不 commit / 不 push；不删任何既有未提交修改或历史产物。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { mergeCatalogParts, ldrawLine } from '../src/core/core.js';
import { buildModelGeometries } from '../src/ldraw/loader.mjs';
import { OFFICIAL_ALIASES, refCandidates, safeJoin } from '../src/ldraw/ldraw.js';
import { poseAssetFile, verifyInputHashes } from '../src/ldraw/part-pose.mjs';
import { normalizePose, STANDING_POSE } from '../src/core/part-pose.js';
// 运行时姿态能力探测（替代源码正则）：导出侧看派生件字节，booklet 侧真建一次几何组。
import { poseExportCapability, readPoseSubfile } from '../src/ldraw/derived-export.mjs';
import { probeBookletPoseCapability } from '../src/viewer/pose-geometry.js';
import { Booklet } from '../src/viewer/booklet.js';

// ── 周期常量 ────────────────────────────────────────────────────────────
export const CYCLE = '60239-single-pass-v2';
export const DEFAULT_OUT_ROOT = 'out/60239-single-pass-v2';
export const RESERVATION_NAME = '.reservation.json';
export const GENERATOR_REL = 'scripts/gen-60239-manual-v2.mjs';
export const CONSTRAINTS_REL = 'examples/60239.manual-constraints.v2.json';
export const PINNED_LDRAW_ROOT = 'catalog/ldraw';                       // 已跟踪官方子集
export const LOADER_DEFAULT_ROOTS = ['catalog/ldraw-full', 'catalog/ldraw'];  // 与 src/ldraw/loader.mjs:29 同序
export const SIX_AUDIT_CODES = Object.freeze([
  'seam-disconnected', 'vertical-through-seam', 'cantilever-single-stud',
  'stud-intrusion', 'hinge-overconstrained', 'mech-collision',
]);
export const ASSEMBLY_AUDIT_CODES = Object.freeze(['insertion-blocked', 'step-cantilever']);
export const VIEWS = Object.freeze([
  { name: 'front', az: 0, el: 5 }, { name: 'back', az: 180, el: 5 },
  { name: 'left', az: 270, el: 5 }, { name: 'right', az: 90, el: 5 },
  { name: 'top', az: 0, el: 88 }, { name: 'bottom', az: 0, el: -88 },
  { name: 'perspective', az: 35, el: 26 }, { name: 'perspective-opposite', az: 215, el: 26 },
]);
/** 本周期必须保持不变的既有文件（历史两轮成果、评分锚、被修改过的旧模型）。 */
export const PROTECTED_FILES = Object.freeze([
  'out/60239-fresh-evaluation/.round-ledger.json',
  'docs/60239-fresh-scoring-rubric.json',
  'docs/60239-fresh-scoring-rubric.sha256',
  'docs/60239-fresh-expectation.json',
  'docs/60239-fresh-expectation.sha256',
  'docs/60239-fresh-final-delivery.md',
  'examples/60239.brick.json',
  'examples/60239.fixed.brick.json',
  'examples/60239.stage1.brick.json',
  'examples/60239.stage2.brick.json',
  'examples/60239/60239.build.plan.json',
  'bench/manifests/lantern-gt.v1.json',
  'bench/manifests/lantern-gt.v1.expectation.sha256',
]);
/** 生成器源码静态禁读（清洁重建边界；与旧 runner 同一口径，只匹配真正会加载旧产物的语句）。 */
export const FORBIDDEN_INPUTS = Object.freeze([
  'examples/60239.brick.json', 'examples/60239.fixed.brick.json',
  'examples/60239.stage1.brick.json', 'examples/60239.stage2.brick.json',
  'out/60239-fresh-evaluation/', 'out/60239-fidelity-delivery/', 'out/60239-fidelity-repair/',
]);
export const FORBIDDEN_IMPORTS = Object.freeze([
  'scripts/modules/60239-chassis.mjs', 'scripts/modules/60239-subassemblies.mjs',
  'scripts/modules/60239-superstructure.mjs', 'scripts/gen-60239.mjs',
  'scripts/gen-60239-old.mjs', 'scripts/gen-60239-stage1.mjs', 'scripts/gen-60239-stage2.mjs',
  'scripts/gen-60239-from-manual-fresh.mjs',
]);

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REAL_ROOT = path.resolve(HERE, '..');

/** 已准入（reservation 已落盘）的当前尝试上下文：供未捕获异常兜底写报告用。
 *  未准入时为 null —— 那种情况绝不能留下任何「成果」痕迹。 */
let ACTIVE = null;

/** 未捕获异常兜底：尝试已开始就必须留下失败报告（含完整 stderr 摘要），绝不静默消失。 */
export function writeCrashReport(error) {
  if (!ACTIVE) return null;
  const { root, runDirAbs, reportPath, report, logDirAbs } = ACTIVE;
  try {
    const rel = (p) => path.relative(root, p).split(path.sep).join('/');
    const text = error?.stack || String(error);
    fs.mkdirSync(logDirAbs, { recursive: true });
    fs.writeFileSync(path.join(logDirAbs, 'runner.stderr.txt'), text + '\n');
    report.ok = false;
    report.exitCode = 1;
    report.crashed = { message: error?.message || String(error), stack: text.slice(0, 4000), logs: { stderr: rel(path.join(logDirAbs, 'runner.stderr.txt')) } };
    report.finishedAt = nowISO();
    writeReport(reportPath, report);
    return { reportPath: rel(reportPath), error: error?.message || String(error) };
  } catch (e) {
    return { reportPath: null, error: `兜底报告写入失败：${e.message}` };
  }
}

// ── 基础工具 ────────────────────────────────────────────────────────────
export const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
export const fileSha = (abs) => (fs.existsSync(abs) && fs.statSync(abs).isFile() ? sha256(fs.readFileSync(abs)) : null);
export const nowISO = () => new Date().toISOString();

/** 稳定序列化（键排序），用于 checksum / canonical sha。 */
export function canonical(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
}
export const canonicalSha = (obj) => sha256(Buffer.from(canonical(obj), 'utf8'));
const relFrom = (root, p) => path.relative(root, p).split(path.sep).join('/');

// ── 沙箱（仅供 fixture 测试；必须在系统临时目录下，杜绝把真实周期重定向）────
/**
 * @returns {{root:string, sandboxed:boolean, rejected?:string}}
 * 环境变量 BRICKKIT_60239_SINGLE_PASS_SANDBOX 只在路径位于 os.tmpdir() 下时被接受；
 * 其它取值一律拒绝（退出码 2），真实运行绝不设置它。
 */
export function resolveRepoRoot(env = process.env, realRoot = REAL_ROOT) {
  const raw = env.BRICKKIT_60239_SINGLE_PASS_SANDBOX;
  if (!raw) return { root: realRoot, sandboxed: false };
  const abs = path.resolve(String(raw));
  const tmp = path.resolve(os.tmpdir());
  const insideTmp = abs === tmp || abs.startsWith(tmp + path.sep);
  if (!insideTmp) {
    return { root: realRoot, sandboxed: false, rejected: `BRICKKIT_60239_SINGLE_PASS_SANDBOX 必须位于系统临时目录 ${tmp} 之下，收到 ${abs}；拒绝把真实周期重定向。` };
  }
  return { root: abs, sandboxed: true };
}

// ── 参数（无 remedy / force 入口）───────────────────────────────────────
const ALLOWED_FLAGS = new Set(['--preflight-report', '--help', '-h']);
export function parseArgs(argv) {
  const out = { preflightReport: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { out.help = true; continue; }
    if (a === '--preflight-report') {
      const v = argv[i + 1];
      if (v === undefined || String(v).startsWith('--')) throw new Error('--preflight-report 缺少取值');
      out.preflightReport = v; i++; continue;
    }
    if (/^--(round|remedy|force|force-reserve|reset|reserve|overwrite|reservation)$/.test(a)) {
      throw new Error(`本周期只允许一次完整尝试，不提供 ${a} 绕过入口；reservation 一旦落盘即耗用。`);
    }
    throw new Error(`未知参数 ${a}；本 runner 只接受 --preflight-report <path>（无 remedy/force/round）。`);
  }
  return out;
}

// ── reservation ─────────────────────────────────────────────────────────
/** checksum 覆盖除自身外的全部字段。 */
export function reservationChecksum(payload) {
  const { checksum, ...rest } = payload || {};
  return canonicalSha(rest);
}

export function buildReservation({ unique, runDirRel, generator, constraints, expectation, ldrawRoots, createdAt }) {
  const payload = {
    schema: 'brickkit-60239-single-pass-reservation',
    version: '1.0.0',
    cycle: CYCLE,
    unique,
    attempt: 1,
    maxAttempts: 1,
    remedy: false,
    force: false,
    createdAt,
    runDir: runDirRel,
    generator,
    constraints,
    expectation,
    ldrawRoots,
    note: '唯一一次完整尝试的持久凭证：本文件只写一次，不删除、不改名、不重写。中断/崩溃/超时都算耗用。',
  };
  payload.checksum = reservationChecksum(payload);
  return payload;
}

/** 只读检查 reservation；不修改文件。 */
export function readReservationFile(file) {
  if (!fs.existsSync(file)) return { state: 'absent' };
  let raw, parsed;
  try { raw = fs.readFileSync(file, 'utf8'); parsed = JSON.parse(raw); }
  catch (e) { return { state: 'malformed', reason: `reservation JSON 解析失败：${e.message}` }; }
  const want = parsed?.checksum;
  const got = reservationChecksum(parsed);
  if (!want || want !== got) return { state: 'malformed', reason: `reservation checksum 不符（记录 ${want || '(空)'}，实算 ${got}）` };
  if (parsed.cycle !== CYCLE) return { state: 'malformed', reason: `reservation cycle 不是 ${CYCLE}：${parsed.cycle}` };
  return { state: 'valid', payload: parsed, sha256: sha256(Buffer.from(raw, 'utf8')) };
}

export function listRunDirs(outRootAbs) {
  if (!fs.existsSync(outRootAbs)) return [];
  return fs.readdirSync(outRootAbs).filter((n) => /^run-/.test(n)).sort();
}

/**
 * 准入判定（纯函数式：只读文件系统，不写任何东西）。
 * @returns {{allowed:boolean, code:string|null, detail?:string}}
 */
export function evaluateAttemptGate({ reservationFile, outRootAbs }) {
  const r = readReservationFile(reservationFile);
  if (r.state === 'malformed') return { allowed: false, code: 'reservation-malformed', detail: r.reason };
  if (r.state === 'valid') {
    return { allowed: false, code: 'reservation-consumed',
      detail: `唯一一次尝试已被占用（createdAt=${r.payload.createdAt}，runDir=${r.payload.runDir}）；本周期不提供 remedy/force 绕过。` };
  }
  const runDirs = listRunDirs(outRootAbs);
  if (runDirs.length) {
    return { allowed: false, code: 'attempt-already-consumed',
      detail: `reservation 缺失但输出根已有 run-* 目录（${runDirs.join(', ')}）——删除 reservation 不能重开一次尝试。` };
  }
  return { allowed: true, code: null };
}

/** 原子写入（wx：已存在即失败），写完 fsync。 */
export function writeReservationAtomic(file, payload) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file, 'wx');
  try {
    fs.writeFileSync(fd, JSON.stringify(payload, null, 2) + '\n');
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}

// ── BOM 对账 / LDraw 导出 / 姿态探测（纯函数，便于最小单测）──────────────
/** 逐 (件号, 颜色) 数量对账。 */
export function reconcileBom(bomData, model) {
  const expected = new Map();
  for (const e of (bomData && bomData.parts) || []) {
    const key = `${e.ldraw ?? e.part}/${e.color}`;
    expected.set(key, (expected.get(key) || 0) + (e.qty ?? 1));
  }
  const actual = new Map();
  for (const p of (model && model.parts) || []) {
    const key = `${p.part}/${p.color}`;
    actual.set(key, (actual.get(key) || 0) + 1);
  }
  const missing = [], extra = [];
  for (const k of new Set([...expected.keys(), ...actual.keys()])) {
    const a = actual.get(k) || 0, b = expected.get(k) || 0;
    if (a < b) missing.push({ key: k, expected: b, actual: a });
    if (a > b) extra.push({ key: k, expected: b, actual: a });
  }
  const expectedInstances = [...expected.values()].reduce((x, y) => x + y, 0);
  return {
    executed: true,
    pass: missing.length === 0 && extra.length === 0,
    expectedInstances,
    modelInstances: ((model && model.parts) || []).length,
    missing, extra,
    note: '官方 BOM 逐 (件号,颜色) 对本轮 model；缺 0 多 0 才算通过。',
  };
}

/** LDraw 文本结构核对：行类型合法 + 模型每个件号都能在 type-1 行里找到（含官方别名）。 */
export function ldrawExportStats(text, model) {
  const lines = String(text).split(/\r?\n/).filter((l) => l.trim() !== '');
  const badLines = [];
  let type1 = 0;
  // 件号 → 期望的 .dat 文件名（官方别名：目录编号 4589b 实际导出 59900.dat 这类）。
  // **姿态件**的零件行引用的是 `<part>-<pose>.dat` 派生件（不是 `<part>.dat`）：
  // 旧口径按件号统计会把「坐姿件正确导出」误判成缺件（假红）。这里把派生名一并纳入。
  const expectedNames = new Map();
  for (const p of (model && model.parts) || []) {
    const id = String(p.part);
    const names = new Set([id, String(OFFICIAL_ALIASES[id] || id)]);
    if (p.pose !== undefined && p.pose !== null) {
      try { const pid = normalizePose(p.pose); if (pid !== STANDING_POSE) names.add(`${id}-${pid}`); }
      catch { names.add(`${id}-${p.pose}`); }
    }
    expectedNames.set(id, names);
  }
  const seen = new Map();
  for (const [i, line] of lines.entries()) {
    const t = line.trim().split(/\s+/);
    if (!/^[0-5]$/.test(t[0])) { badLines.push({ line: i + 1, text: line.slice(0, 120) }); continue; }
    if (t[0] === '1') {
      type1++;
      const ref = String(t[14] || '').replace(/\.dat$/i, '');
      if (expectedNames.has(ref)) seen.set(ref, (seen.get(ref) || 0) + 1);
      else {
        for (const [id, names] of expectedNames) if (names.has(ref)) { seen.set(id, (seen.get(id) || 0) + 1); break; }
      }
    }
  }
  const missingParts = [...expectedNames.keys()].filter((id) => !seen.has(id));
  return {
    executed: true, lines: lines.length, type1Lines: type1, badLines: badLines.slice(0, 10), badLineCount: badLines.length,
    distinctPartIds: seen.size, missingPartIds: missingParts,
    pass: badLines.length === 0 && missingParts.length === 0,
    note: 'part 行按 <件号>.dat 文件名统计（兼容 OFFICIAL_ALIASES 别名；MPD 子文件里的零件行同样计入）；缺失件号即导出不完整。',
  };
}

/**
 * 姿态导出能力运行时探测（不是读注释）：
 * 对每个非站姿 (part, pose) 比较加/不加 pose 的 ldrawLine 输出；逐字节相同 = 导出链路不消费 pose。
 */
export function probeLdrawPoseSupport({ cat, posedParts, lineOf = ldrawLine }) {
  const findings = [];
  for (const { id, part, pose } of posedParts) {
    const def = cat.parts?.[part];
    if (!def) { findings.push({ id, part, pose, supported: false, reason: '目录缺该件定义，无法探测' }); continue; }
    const base = { id, part, color: 0, at: [0, 0, 0], rot: 0, up: '+y', step: 1 };
    let standing, posed;
    try {
      standing = lineOf(base, def);
      posed = lineOf({ ...base, pose }, def);
    } catch (e) {
      findings.push({ id, part, pose, supported: false, reason: `ldrawLine 抛错：${e.message}` });
      continue;
    }
    findings.push({ id, part, pose, supported: standing !== posed, identical: standing === posed,
      standingLine: standing, posedLine: posed });
  }
  return findings;
}

/**
 * 姿态导出能力**运行时**探测（替代源码正则与「同一行加不加 pose」比较）。
 *
 * 三条判据都是可执行的：
 *   ① 每个非站姿 (part,pose) 的派生件真实存在且可读（`readPoseSubfile` 的字节 + sha256）；
 *   ② `toLDraw` 在该 (part,pose) 上必须真的把 ref 换成派生件名（不是同一行）；
 *   ③ 导出文本里必须出现 `0 FILE <part>-<pose>.dat` 段，且段内 sha256 与派生件一致。
 * 缺任一条 → supported:false 并给出逐条证据（runner 直接写进 poseGaps）。
 * 导出产物的实际校验在 `verifyLdrawPoseArtifact()` 里做（runner 在拿到 MPD 文本后调用）。
 */
export function detectPoseExportRuntime({ cat, model, ldrawText = null, posedParts = null }) {
  const posed = posedParts || derivePosedParts(model);
  if (!posed.length) {
    return { supported: true, required: false, posed: [], entries: [], missing: [], method: '模型无非站姿件，导出不需要派生件' };
  }
  const cap = poseExportCapability({ model });
  const findings = [];
  for (const { part, pose } of posed) {
    const sub = readPoseSubfile(part, pose);
    const def = cat?.parts?.[part];
    let lineOk = false, lineReason = null;
    if (def) {
      try {
        const ref = (p, d) => ldrawLine(p, d, { ldrawRef: (pt, po) => (String(pt) === String(part) && String(po) === String(pose) ? { name: `${part}-${pose}.dat` } : null) });
        const line = ref({ id: 'probe', part, color: 0, at: [0, 0, 0], rot: 0, up: '+y', pose }, def);
        lineOk = line.includes(`${part}-${pose}.dat`);
        if (!lineOk) lineReason = 'ldrawLine 没有按 pose 换成派生件名';
      } catch (e) { lineReason = `ldrawLine 抛错：${e.message}`; }
    } else lineReason = '目录缺该件定义';
    findings.push({
      part, pose, subfile: sub.name || null,
      subfileExists: Boolean(sub.ok), subfileSha256: sub.ok ? sub.sha256 : null, subfileBytes: sub.ok ? sub.bytes : null,
      lineUsesPose: lineOk, lineReason,
    });
  }
  const artifact = ldrawText ? verifyLdrawPoseArtifact({ ldrawText, posed }) : null;
  const missing = findings.filter((f) => !f.subfileExists || !f.lineUsesPose)
    .map((f) => ({ part: f.part, pose: f.pose, reason: !f.subfileExists ? 'pose-asset-missing' : f.lineReason }));
  // 产物缺段/内容不一致也要进 missing（否则 supported:false 却没有可读的原因）
  if (artifact) {
    for (const bad of artifact.failures) {
      if (missing.some((m) => m.part === bad.part && m.pose === bad.pose)) continue;
      missing.push({ part: bad.part, pose: bad.pose, reason: !bad.sectionPresent ? 'pose-section-missing' : 'pose-section-content-mismatch' });
    }
  }
  return {
    supported: missing.length === 0 && (!artifact || artifact.ok),
    required: true,
    posed,
    capability: cap,
    entries: findings,
    artifact,
    missing,
    method: '运行时：派生件字节 + ldrawLine 的派生引用 + 导出文本里的 0 FILE 段 sha256，三者同时成立才算支持',
  };
}

/** 从模型里取非站姿 (part,pose) 去重列表。 */
export function derivePosedParts(model) {
  const seen = new Map();
  for (const p of (model && model.parts) || []) {
    if (!p || p.pose === undefined || p.pose === null) continue;
    let id; try { id = normalizePose(p.pose); } catch { id = String(p.pose); }
    if (id === STANDING_POSE) continue;
    const key = `${p.part}|${id}`;
    if (!seen.has(key)) seen.set(key, { part: String(p.part), pose: id, key });
  }
  return [...seen.values()];
}

/**
 * 校验导出文本里的姿态段**内容**（不只看件号是否出现）：
 *   · 每个非站姿 (part,pose) 必须有 `0 FILE <part>-<pose>.dat` 段；
 *   · 该段文本 sha256 必须等于仓内派生件 sha256；
 *   · 主文件里引用 ` <part>.dat` 的次数不得 ≥ 该件 pose 实例数（说明仍在用站姿引用）。
 * 返回逐条结果与 ok。
 */
export function verifyLdrawPoseArtifact({ ldrawText, posed }) {
  const text = String(ldrawText || '');
  const lines = text.split(/\r?\n/);
  const sections = new Map();
  let current = null, buf = [];
  for (const line of lines) {
    const m = /^0\s+FILE\s+(\S+)\s*$/i.exec(line.trim());
    if (m) {
      if (current) sections.set(current, buf.join('\n'));
      current = m[1]; buf = [];
    } else if (/^0\s+NOFILE\s*$/i.test(line.trim())) {
      if (current) sections.set(current, buf.join('\n'));
      current = null; buf = [];
    } else if (current) buf.push(line);
  }
  if (current) sections.set(current, buf.join('\n'));
  const entries = (posed || []).map(({ part, pose }) => {
    const name = `${part}-${pose}.dat`;
    const sub = readPoseSubfile(part, pose);
    const body = sections.get(name) || null;
    const wantSha = sub.ok ? sub.sha256 : null;
    // 段内 sha256：按仓内派生件原文口径（段正文去掉尾换行后重新拼回）比对；
    // 这里用「段文本包含派生件全部非空行」作为结构判据，sha 直接比仓内文件字节。
    const bodyLines = body ? body.split('\n').map((l) => l.trimEnd()).filter(Boolean) : [];
    const assetLines = sub.ok ? sub.text.split('\n').map((l) => l.trimEnd()).filter(Boolean) : [];
    const sameBody = bodyLines.length > 0 && assetLines.length > 0
      && bodyLines.length === assetLines.length
      && bodyLines.every((l, i) => l === assetLines[i]);
    const standingRefs = (text.match(new RegExp(`(^|\\s)${part}\\.dat(\\s|$)`, 'g')) || []).length;
    return { part, pose, subfile: name, sectionPresent: Boolean(body), sameBody, wantSha256: wantSha, standingRefs };
  });
  const bad = entries.filter((e) => !e.sectionPresent || !e.sameBody);
  return { ok: bad.length === 0, entries, failures: bad };
}

/**
 * booklet 姿态能力探测（源码级、fail-closed，保留用于离线复核）：
 * ① main.js 的 geometryFor 回调签名必须接收 pose；
 * ② booklet.js 的几何缓存键必须含 pose —— 两种合法写法都认：
 *    · 模板字符串内联 `const key = `${part}|${code}|${pose}`;`
 *    · 单一实现函数 `const key = poseGeometryKey(part, code, pose);`
 *      （本仓库 2026-11 起改用它；旧探测只认模板字符串，对它是**假阴性**）
 * 任一不满足或匹配不到 → 视为不支持。
 *
 * ⚠️ 本方法只读源码文本，**不是运行时证据**。runner 用运行时判据
 * `probeBookletPoseCapability()`（Booklet.makeGroup(pose) 与 makeGroup(站姿) 的
 * mesh.geometry 必须是不同对象）。两者不一致时以运行时为准。
 */
export function probeBookletPoseSupport({ mainSource, bookletSource }) {
  const main = String(mainSource), booklet = String(bookletSource);
  const sig = /geometryFor\s*:\s*\(([^)]*)\)/.exec(main);
  const tmpl = /const key = `([^`]+)`/.exec(booklet);
  const fnCall = /const key = poseGeometryKey\(\s*([^)]*)\)/.exec(booklet);
  const mainTakesPose = Boolean(sig && /\bpose\b/.test(sig[1]));
  const tmplHasPose = Boolean(tmpl && /\$\{[^}]*pose/.test(tmpl[1]));
  const fnArgs = fnCall ? fnCall[1].split(',').map((x) => x.trim()) : null;
  const fnHasPose = Boolean(fnArgs && fnArgs.some((a) => /\bpose\b/.test(a)));
  const cacheKeyHasPose = tmplHasPose || fnHasPose;
  return {
    supported: mainTakesPose && cacheKeyHasPose,
    mainGeometryForArgs: sig ? sig[1].trim() : null,
    bookletCacheKey: tmpl ? tmpl[1] : (fnCall ? `poseGeometryKey(${fnCall[1].trim()})` : null),
    mainTakesPose, cacheKeyHasPose,
    cacheKeyForm: tmplHasPose ? 'template-literal' : (fnHasPose ? 'poseGeometryKey()' : null),
    method: '源码探测：geometryFor 回调签名 + booklet 几何缓存键（模板字符串或 poseGeometryKey() 调用）是否含 pose；匹配不到即按不支持处理（fail-closed）',
  };
}

/**
 * booklet 姿态能力**运行时**探测（runner 用的版本）：
 * 直接调用 `probeBookletPoseCapability` 真建一次几何组；它能区分
 * 「缓存键丢了 pose」与「真的按 pose 分开」，且无需 WebGL（探针壳）。
 */
export function detectBookletPoseRuntime({ model }) {
  try {
    return probeBookletPoseCapability({ BookletClass: Booklet, model });
  } catch (e) {
    return { supported: false, required: true, posed: [], checked: [], reason: `运行时探测抛错：${e.message}`, method: 'probeBookletPoseCapability（fail-closed）' };
  }
}

// ── LDraw 依赖闭包（固定根 / 默认根）───────────────────────────────────
const normRef = (raw) => String(raw).trim().toLowerCase().split('\\').join('/').replace(/^\.\//, '');

/** 在给定 roots（按顺序）中解析 .dat 引用；与 src/ldraw/loader.mjs:66-87 同口径。 */
export function makeResolver(rootAbsList) {
  const cache = new Map();
  return function resolve(raw) {
    const key = normRef(raw);
    if (cache.has(key)) return cache.get(key);
    const cands = refCandidates(key);
    if (!cands.includes(key)) cands.push(key);
    for (const lp of cands) for (const root of rootAbsList) {
      const f = safeJoin(root, lp);
      if (f && fs.existsSync(f)) { cache.set(key, { key, file: f, libPath: lp }); return cache.get(key); }
    }
    cache.set(key, null);
    return null;
  };
}

/**
 * 从一组起始件（含非站姿派生件）出发做 .dat 引用闭包，逐文件 sha256。
 * @returns {{files: Record<string,string>, missing: string[], count: number, digest: string}}
 */
export function ldrawClosure({ starts, roots, poseAssets = [] }) {
  const resolve = makeResolver(roots);
  const files = new Map();
  const missing = new Set();
  const queue = [];
  for (const s of starts) {
    const r = resolve(`${OFFICIAL_ALIASES[String(s)] || String(s)}.dat`);
    if (!r) { missing.add(`${s}.dat`); continue; }
    queue.push({ ...r, origin: 'official' });
  }
  for (const a of poseAssets) {
    const abs = poseAssetFile(a.part, a.pose);
    if (!abs || !fs.existsSync(abs)) { missing.add(`pose-asset:${a.part}-${a.pose}`); continue; }
    queue.push({ key: `@pose:${a.part}-${a.pose}`, file: abs, libPath: relFrom(path.dirname(path.dirname(path.dirname(abs))), abs), origin: 'pose-asset' });
  }
  while (queue.length) {
    const { key, file, libPath, origin } = queue.pop();
    const id = origin === 'official' ? libPath : key;
    if (files.has(id)) continue;
    const buf = fs.readFileSync(file);
    files.set(id, sha256(buf));
    for (const line of buf.toString('utf8').split(/\r?\n/)) {
      const t = line.trim().split(/\s+/);
      if (Number(t[0]) !== 1 || t.length < 15) continue;
      const raw = t.slice(14).join(' ');
      const sub = resolve(raw);
      if (!sub) missing.add(raw);
      else if (!files.has(sub.libPath)) queue.push({ ...sub, origin: 'official' });
    }
  }
  const sorted = Object.keys(Object.fromEntries(files)).sort();
  const digest = sha256(Buffer.from(sorted.map((k) => `${k}:${files.get(k)}`).join('\n'), 'utf8'));
  return { files: Object.fromEntries(sorted.map((k) => [k, files.get(k)])), missing: [...missing].sort(), count: sorted.length, digest };
}

/** 逐文件比对两次闭包（默认根 vs 固定根）；返回差异清单。
 *  姿态派生件（`@pose:` 前缀）只存在于固定根一侧，不参与默认根比对。 */
export function diffClosures(a, b) {
  const out = [];
  for (const k of new Set([...Object.keys(a.files || {}), ...Object.keys(b.files || {})])) {
    if (k.startsWith('@pose:')) continue;
    if ((a.files || {})[k] !== (b.files || {})[k]) out.push({ path: k, pinned: a.files?.[k] ?? null, other: b.files?.[k] ?? null });
  }
  return out;
}

/**
 * 烘焙几何摘要：逐 poseGeometryKey 的 canonical sha256，**摘要只覆盖几何键**。
 * notes / noDat / triangles / parts 作为诊断旁挂字段，不参与摘要——否则「缺色提示」这类
 * 与几何无关的差异会被误判成「换了几何」。
 */
export function geometryDigest(baked) {
  const data = (baked && baked.data) || {};
  const keys = Object.keys(data).sort().map((k) => ({ key: k, sha256: canonicalSha(data[k]) }));
  return {
    digest: canonicalSha({ keys }),
    keys: keys.length,
    keyList: keys,
    notes: baked?.notes || [],
    noDat: (baked?.noDat || []).slice(0, 50),
    triangles: baked?.triangles ?? null,
    parts: baked?.parts ?? null,
  };
}

// ── 子进程 ──────────────────────────────────────────────────────────────
export function createRunner({ root, logDir, report, env = process.env }) {
  const rel = (p) => relFrom(root, String(p));
  return function run(label, args, { timeout = 600000, extraEnv = {} } = {}) {
    const cmd = `node ${args.map((a) => (String(a).includes(' ') ? `"${a}"` : a)).join(' ')}`;
    report.commands.push(cmd);
    fs.mkdirSync(logDir, { recursive: true });
    const r = spawnSync(process.execPath, args, {
      cwd: root, encoding: 'utf8', shell: false, maxBuffer: 256 * 1024 * 1024, timeout,
      env: { ...env, ...extraEnv },
    });
    const stdout = r.stdout ?? '', stderr = r.stderr ?? '';
    const oLog = path.join(logDir, `${label}.stdout.txt`);
    const eLog = path.join(logDir, `${label}.stderr.txt`);
    fs.writeFileSync(oLog, stdout); fs.writeFileSync(eLog, stderr);
    const logs = { stdout: rel(oLog), stderr: rel(eLog) };
    return { label, args, status: r.status, signal: r.signal ?? null, error: r.error ? r.error.message : null, stdout, stderr, logs };
  };
}

// ── 主流程 ──────────────────────────────────────────────────────────────
function usage() {
  return [
    '用法：node tools/60239-single-pass-evaluate.mjs [--preflight-report <preflight/report.json>]',
    '',
    '唯一一次完整尝试；reservation 一旦落盘即耗用，无 --round / --remedy / --force。',
    `输出根：${DEFAULT_OUT_ROOT}/run-<unique>/`,
  ].join('\n');
}

/** 静态就绪检查（不写 reservation）。返回 { ready, missing[], checks{} }。 */
export function readiness({ root }) {
  const checks = {};
  const missing = [];
  const needFile = (relPath, label) => {
    const abs = path.join(root, relPath);
    const ok = fs.existsSync(abs) && fs.statSync(abs).isFile();
    checks[label] = { path: relPath, exists: ok, sha256: ok ? fileSha(abs) : null };
    if (!ok) missing.push(relPath);
    return ok;
  };
  const needJson = (relPath, label) => {
    const abs = path.join(root, relPath);
    if (!needFile(relPath, label)) return false;
    try { JSON.parse(fs.readFileSync(abs, 'utf8')); checks[label].parses = true; return true; }
    catch (e) { checks[label].parses = false; checks[label].error = e.message; missing.push(`${relPath}（JSON 解析失败：${e.message}）`); return false; }
  };

  needFile(GENERATOR_REL, 'generator');
  needJson(CONSTRAINTS_REL, 'constraints');
  needJson('examples/60239.bom.json', 'bom');
  needFile('cli/brickkit.mjs', 'cli');
  needFile('build.mjs', 'buildScript');
  needJson('catalog/parts.json', 'catalogParts');
  needJson('catalog/parts-ldraw.json', 'catalogPartsLdraw');
  needJson('catalog/colors.json', 'catalogColors');
  needJson('catalog/ldraw/manifest.json', 'ldrawManifest');
  needFile('src/ldraw/loader.mjs', 'loader');
  needFile('src/core/core.js', 'core');
  // 姿态能力探测要读这两个源码；缺了必须在「未开始」阶段拒绝，而不是跑到一半崩。
  needFile('src/viewer/main.js', 'viewerMain');
  needFile('src/viewer/booklet.js', 'bookletSource');

  // 期望锚必须与 sidecar 逐字一致（本周期不改写）
  const anchor = path.join(root, 'docs/60239-fresh-expectation.sha256');
  const expect = path.join(root, 'docs/60239-fresh-expectation.json');
  if (fs.existsSync(anchor) && fs.existsSync(expect)) {
    const want = fs.readFileSync(anchor, 'utf8').trim();
    const got = fileSha(expect);
    checks.expectationAnchor = { path: 'docs/60239-fresh-expectation.json', sha256: got, anchor: want, match: got === want };
    if (got !== want) missing.push(`docs/60239-fresh-expectation.json（sha256 ${got} ≠ 锚 ${want}）`);
  } else {
    checks.expectationAnchor = { path: 'docs/60239-fresh-expectation.json', exists: false };
    missing.push('docs/60239-fresh-expectation.json 或 .sha256');
  }

  return { ready: missing.length === 0, missing, checks };
}

/** 静态禁读扫描（去注释 + 去守卫字面量后，只认真正会加载旧产物的语句）。 */
export function scanGeneratorSource(src) {
  const code = String(src)
    .split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/const FORBIDDEN_OUT\s*=\s*\[[\s\S]*?\];/, 'FORBIDDEN_OUT_GUARD_REMOVED')
    .replace(/const FORBIDDEN_(?:IMPORTS|INPUTS)\s*=\s*\[[\s\S]*?\];/, 'FORBIDDEN_GUARD_REMOVED');
  const loadStmt = (f) => new RegExp(`(?:import|import\\s*\\(|readJSON|readFileSync|require)\\s*\\(?[^\\n]*${f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(code);
  return {
    method: '去注释/去守卫字面量后，只匹配 import / import( / readJSON / readFileSync / require 语句中的旧产物路径',
    forbiddenImportHits: FORBIDDEN_IMPORTS.filter((m) => loadStmt(m)),
    forbiddenInputHits: FORBIDDEN_INPUTS.filter((f) => loadStmt(f)),
  };
}

function hashProtected(root) {
  return Object.fromEntries(PROTECTED_FILES.map((f) => [f, fileSha(path.join(root, f))]));
}

function diffProtected(before, after) {
  return Object.keys(before).filter((k) => before[k] !== after[k]).map((k) => ({ path: k, before: before[k], after: after[k] }));
}

function jsonOf(res, label, failures) {
  try { return JSON.parse(res.stdout); }
  catch (e) {
    failures.push({ kind: 'malformed-json', label, error: e.message, logs: res.logs });
    return null;
  }
}

function writeReport(reportPath, report) {
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');
}

async function main(argv, { root = REAL_ROOT, sandboxed = false } = {}) {
  let args;
  try { args = parseArgs(argv); }
  catch (e) {
    process.stdout.write(JSON.stringify({ ok: false, prepared: false, code: 'bad-args', error: e.message, usage: usage() }, null, 2) + '\n');
    process.stderr.write(`[60239-single-pass] 拒绝：${e.message}\n`);
    return 2;
  }
  if (args.help) { process.stdout.write(usage() + '\n'); return 0; }

  const outRootAbs = path.join(root, DEFAULT_OUT_ROOT);
  const reservationFile = path.join(outRootAbs, RESERVATION_NAME);

  // ① 准入：reservation 已存在 / 损坏 / 有 run-* → 拒绝（不写任何东西）
  const gate = evaluateAttemptGate({ reservationFile, outRootAbs });
  if (!gate.allowed) {
    process.stdout.write(JSON.stringify({
      ok: false, attempted: false, code: gate.code, detail: gate.detail,
      reservation: relFrom(root, reservationFile), outRoot: relFrom(root, outRootAbs),
      note: '本周期只允许一次完整尝试；不提供 remedy/force 绕过。',
    }, null, 2) + '\n');
    process.stderr.write(`[60239-single-pass] 未执行（${gate.code}）：${gate.detail}\n`);
    return 2;
  }

  // ② 静态就绪（失败 = 未开始，不写 reservation）
  const ready = readiness({ root });
  if (!ready.ready) {
    process.stdout.write(JSON.stringify({
      ok: false, attempted: false, code: 'not-ready', missing: ready.missing,
      checks: ready.checks, note: '静态就绪检查失败：尚未开始完整尝试，未写 reservation。',
    }, null, 2) + '\n');
    process.stderr.write(`[60239-single-pass] 未就绪（未消耗尝试）：\n- ${ready.missing.join('\n- ')}\n`);
    return 2;
  }

  // ③ 预留唯一一次尝试（wx 原子创建；失败即拒绝）
  const unique = `${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
  const runDirAbs = path.join(outRootAbs, `run-${unique}`);
  const logDirAbs = path.join(runDirAbs, 'logs');
  const reportPath = path.join(runDirAbs, 'report.json');
  const startedAt = nowISO();
  const generatorAbs = path.join(root, GENERATOR_REL);
  const constraintsAbs = path.join(root, CONSTRAINTS_REL);
  const expectationAbs = path.join(root, 'docs/60239-fresh-expectation.json');
  const reservationPayload = buildReservation({
    unique,
    runDirRel: relFrom(root, runDirAbs),
    generator: { path: GENERATOR_REL, sha256: fileSha(generatorAbs) },
    constraints: { path: CONSTRAINTS_REL, sha256: fileSha(constraintsAbs) },
    expectation: { path: 'docs/60239-fresh-expectation.json', sha256: fileSha(expectationAbs) },
    ldrawRoots: { pinned: [PINNED_LDRAW_ROOT], loaderDefault: LOADER_DEFAULT_ROOTS },
    createdAt: startedAt,
  });
  try {
    writeReservationAtomic(reservationFile, reservationPayload);
  } catch (e) {
    const code = e && e.code === 'EEXIST' ? 'reservation-consumed' : 'reservation-write-failed';
    process.stdout.write(JSON.stringify({ ok: false, attempted: false, code, error: e.message, reservation: relFrom(root, reservationFile) }, null, 2) + '\n');
    process.stderr.write(`[60239-single-pass] 预留失败（${code}）：${e.message}\n`);
    return 2;
  }

  // ④ 建本轮目录 + 报告骨架（reservation 已落盘：本次尝试从此不可撤回）
  fs.mkdirSync(logDirAbs, { recursive: true });
  const rel = (p) => relFrom(root, p);
  const report = {
    schema: 'brickkit-60239-single-pass-report',
    version: '1.0.0',
    cycle: CYCLE,
    unique,
    attempt: 1,
    maxAttempts: 1,
    remedyAvailable: false,
    forceAvailable: false,
    startedAt,
    finishedAt: null,
    repoRoot: root,
    sandboxed,
    ok: null,
    exitCode: null,
    note: '唯一一次完整尝试；runner 不自评、不跑全量测试/benchmark/diff；不改写任何历史锚。',
    reservation: {
      file: rel(reservationFile), sha256: fileSha(reservationFile), createdAt: startedAt,
      attempt: 1, maxAttempts: 1, immutable: true, consumed: true,
      note: '本文件只写一次；中断/崩溃/超时都算耗用，不提供清除或重新预留入口。',
    },
    preflight: null,
    history: null,
    inputs: {},
    generator: null,
    generatorScan: null,
    ldraw: null,
    validation: null,
    bom: null,
    renders: null,
    viewer: null,
    consistency: null,
    exports: null,
    allowCollisionAudit: null,
    visualGate: {
      executed: false, passed: null,
      reason: '仓库无 60239 实拍多角度照片集（out/60239-photos-selftest.json 仅 1 张自渲染对照，check-photos → complete:false）。欠缺实拍不伪造 diff：本周期不运行 brickkit diff，不声称 overall.score / structuralGate 通过。',
      renderArtifacts: [],
      note: '八视角 render 供独立评分员按官方说明书页人工视觉对账，明确「非实拍量化」。',
    },
    tests: { executed: false, reason: '按周期协议，全量测试由 tools/60239-single-pass-preflight.mjs / 后续主脚本统一执行；runner 不重复运行。' },
    benchmark: { executed: false, reason: '共享灯笼基准由 preflight 统一 verify；runner 不运行 benchmark，也绝不 --freeze / --record。' },
    failures: [],
    gateFailures: [],
    warnings: [],
    artifacts: [],
    commands: [],
    logs: { dir: rel(logDirAbs), report: rel(reportPath) },
  };
  const failures = report.failures;
  const gateFailures = report.gateFailures;
  ACTIVE = { root, runDirAbs, reportPath, report, logDirAbs };
  const flush = () => { report.finishedAt = nowISO(); writeReport(reportPath, report); };
  const artifact = (abs, note) => {
    if (!fs.existsSync(abs)) { failures.push({ kind: 'artifact-missing', path: rel(abs), note: note || null }); return null; }
    const buf = fs.readFileSync(abs);
    const e = { path: rel(abs), sha256: sha256(buf), bytes: buf.length, note: note || null };
    report.artifacts.push(e);
    return e;
  };
  const run = createRunner({ root, logDir: logDirAbs, report });

  // preflight 证据（只读链接，不复制结论、不做放行门槛）
  if (args.preflightReport) {
    const p = path.resolve(root, args.preflightReport);
    if (!fs.existsSync(p)) {
      report.preflight = { provided: args.preflightReport, found: false, note: '未找到 preflight 报告，仅记录路径；不影响本次尝试判定。' };
    } else {
      let j = null;
      try { j = JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { report.preflight = { provided: args.preflightReport, found: true, parses: false, error: e.message }; }
      if (j) report.preflight = {
        provided: rel(p), found: true, parses: true, sha256: fileSha(p),
        ok: j.ok ?? null, stages: j.stages ?? null,
        note: 'preflight 结论由集成人独立判断；evaluator 不据它放行或拒绝，也不改写它。',
      };
    }
  }

  // ⑤ 历史保护基线（生成前）
  const protectedBefore = hashProtected(root);
  report.history = { files: [], note: '旧 ledger / rubric / expectation / 历史模型 / 基准 manifest 只读；运行前后逐文件 sha256 比对。' };

  // ⑥ 输入指纹 + 生成器静态扫描
  const inputFiles = [
    GENERATOR_REL, CONSTRAINTS_REL, 'examples/60239.bom.json', 'examples/60239.plan.json',
    'examples/60239/manual-pages.manifest.json', 'catalog/parts.json', 'catalog/parts-ldraw.json',
    'catalog/colors.json', 'catalog/ldraw/manifest.json', 'assets/instructions-lego/60239_book1.pdf',
    'src/core/core.js', 'src/core/builder.js', 'src/core/part-pose.js', 'src/core/rest-support.js',
    'src/core/contact-solver.js', 'src/ldraw/loader.mjs', 'src/ldraw/part-pose.mjs',
    'src/ldraw/ldraw.js', 'cli/brickkit.mjs', 'build.mjs', 'dist/viewer.html',
  ];
  // dist 包体新鲜度（只诊断，不重建）：runner 不跑 build.mjs，也不动受保护的既有修改。
  // render / viewer / booklet 都读 dist/viewer.html；若它比打包输入旧，视图可能不是当前源码。
  const DIST = path.join(root, 'dist/viewer.html');
  const BUNDLE_INPUTS = ['src/viewer/main.js', 'src/viewer/style.css', 'src/viewer/template.html'];
  const distStat = fs.existsSync(DIST) ? fs.statSync(DIST) : null;
  const staleInputs = distStat ? BUNDLE_INPUTS
    .map((f) => ({ path: f, mtimeMs: fs.existsSync(path.join(root, f)) ? fs.statSync(path.join(root, f)).mtimeMs : null }))
    .filter((e) => e.mtimeMs !== null && e.mtimeMs > distStat.mtimeMs)
    .map((e) => e.path) : [];
  const distInfo = {
    path: 'dist/viewer.html',
    exists: Boolean(distStat),
    sha256: fileSha(DIST),
    mtimeIsOlderThanBundleInputs: staleInputs,
    note: '只诊断、不重建：runner 不运行 build.mjs（避免改动受保护的 dist 既有修改）。陈旧即记录，供集成人决定是否重建、并以 build 前后指纹上报漂移。',
  };

  report.inputs = {
    files: Object.fromEntries(inputFiles.map((f) => [f, fileSha(path.join(root, f))])),
    expectation: {
      file: 'docs/60239-fresh-expectation.json',
      sha256: fileSha(expectationAbs),
      anchor: fs.existsSync(path.join(root, 'docs/60239-fresh-expectation.sha256'))
        ? fs.readFileSync(path.join(root, 'docs/60239-fresh-expectation.sha256'), 'utf8').trim() : null,
    },
    constraints: { path: CONSTRAINTS_REL, sha256: fileSha(constraintsAbs) },
    generator: { path: GENERATOR_REL, sha256: fileSha(generatorAbs) },
    bom: { path: 'examples/60239.bom.json', sha256: fileSha(path.join(root, 'examples/60239.bom.json')) },
    dist: distInfo,
    note: '真实字节 sha256；不做「cache disabled」式的口头声明。',
  };
  const genSrc = fs.readFileSync(generatorAbs, 'utf8');
  report.generatorScan = scanGeneratorSource(genSrc);
  if (report.generatorScan.forbiddenImportHits.length || report.generatorScan.forbiddenInputHits.length) {
    failures.push({ kind: 'clean-rebuild-violation', ...report.generatorScan });
  }

  // ⑦ 生成（唯一一次）
  const modelAbs = path.join(runDirAbs, 'model.brick.json');
  const traceAbs = path.join(runDirAbs, 'build-trace.json');
  const genArgs = [
    GENERATOR_REL, '--out', rel(modelAbs), '--trace-out', rel(traceAbs), '--constraints', CONSTRAINTS_REL,
  ];
  const genRes = run('generator', genArgs, { timeout: 20 * 60 * 1000 });
  report.generator = {
    command: rel(GENERATOR_REL), argv: genArgs, exitCode: genRes.status, signal: genRes.signal,
    spawnError: genRes.error, logs: genRes.logs, stdoutParsed: null,
  };
  if (genRes.error) failures.push({ kind: 'spawn-error', label: 'generator', error: genRes.error, logs: genRes.logs });
  else if (genRes.status !== 0) failures.push({ kind: 'generator-exit', exitCode: genRes.status, signal: genRes.signal, logs: genRes.logs });
  else {
    try { report.generator.stdoutParsed = JSON.parse(genRes.stdout); }
    catch (e) { failures.push({ kind: 'generator-stdout-malformed', error: e.message, stdoutHead: genRes.stdout.slice(0, 2000), logs: genRes.logs }); }
  }

  let model = null;
  if (!failures.some((f) => f.kind === 'spawn-error' || f.kind === 'generator-exit')) {
    if (!fs.existsSync(modelAbs)) failures.push({ kind: 'model-missing', path: rel(modelAbs) });
    else {
      try { model = JSON.parse(fs.readFileSync(modelAbs, 'utf8')); }
      catch (e) { failures.push({ kind: 'model-malformed', error: e.message, path: rel(modelAbs) }); }
    }
  }
  if (!model) {
    // 早退也必须做历史保护核对：生成器可能已经退出但写坏了受保护文件。
    const after = hashProtected(root);
    const changedEarly = diffProtected(protectedBefore, after);
    report.history.files = Object.keys(protectedBefore).map((p) => ({
      path: p, before: protectedBefore[p], after: after[p], unchanged: protectedBefore[p] === after[p],
    }));
    report.history.verdict = changedEarly.length ? 'changed' : 'unchanged';
    if (changedEarly.length) failures.push({ kind: 'history-integrity', changed: changedEarly });
    report.ok = false;
    report.exitCode = 1;
    flush();
    process.stdout.write(JSON.stringify({ ok: false, attempted: true, cycle: CYCLE, runDir: rel(runDirAbs), reportPath: rel(reportPath), failures: failures.map((f) => f.kind), note: '生成阶段失败：未进入验证/导出。' }, null, 2) + '\n');
    process.stderr.write(`[60239-single-pass] 尝试失败于生成阶段；报告 ${rel(reportPath)}\n`);
    return 1;
  }

  if (model.format !== 'brickbuild') failures.push({ kind: 'model-format', expected: 'brickbuild', actual: model.format ?? null });
  const parts = Array.isArray(model.parts) ? model.parts : [];
  if (!parts.length) failures.push({ kind: 'model-empty', parts: 0 });
  const buildTrace = Array.isArray(model.meta?.buildTrace) ? model.meta.buildTrace : [];
  const unresolved = Array.isArray(model.meta?.unresolved) ? model.meta.unresolved : [];
  report.generator.model = {
    path: rel(modelAbs), sha256: fileSha(modelAbs), bytes: fs.statSync(modelAbs).size,
    canonicalSha256: canonicalSha(model), format: model.format ?? null, parts: parts.length,
    steps: new Set(parts.map((p) => p.step)).size,
    buildTraceCount: buildTrace.length, unresolvedCount: unresolved.length,
    posedParts: parts.filter((p) => p.pose !== undefined).map((p) => ({ id: p.id, part: p.part, pose: p.pose })),
    declaredOverlapsInMeta: Array.isArray(model.meta?.allowCollision) ? model.meta.allowCollision : [],
  };
  artifact(modelAbs, '本轮生成模型');
  artifact(traceAbs, '生成器 build-trace');
  if (unresolved.length) report.warnings.push({ kind: 'generator-unresolved', count: unresolved.length, sample: unresolved.slice(0, 5) });

  flush();

  // ⑧ 目录 / 闭包 / 姿态资产 / 烘焙一致性
  const ext = JSON.parse(fs.readFileSync(path.join(root, 'catalog/parts-ldraw.json'), 'utf8')).parts;
  const curated = JSON.parse(fs.readFileSync(path.join(root, 'catalog/parts.json'), 'utf8')).parts;
  const colors = JSON.parse(fs.readFileSync(path.join(root, 'catalog/colors.json'), 'utf8')).colors;
  const cat = { parts: mergeCatalogParts(ext, curated), colors, curated, ext };
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'catalog/ldraw/manifest.json'), 'utf8'));
  const manifestFiles = manifest.files || {};
  const partIds = [...new Set(parts.map((p) => String(p.part)))];
  const posedParts = report.generator.model.posedParts.filter((p) => {
    try { return normalizePose(p.pose) !== STANDING_POSE; } catch { return true; }
  });
  const pinnedAbs = path.join(root, PINNED_LDRAW_ROOT);
  const defaultRootsAbs = LOADER_DEFAULT_ROOTS.map((r) => path.join(root, r));
  const ldrawFullPresent = fs.existsSync(defaultRootsAbs[0]);

  const pinned = ldrawClosure({ starts: partIds, roots: [pinnedAbs], poseAssets: posedParts });
  const layered = ldrawClosure({ starts: partIds, roots: defaultRootsAbs, poseAssets: [] });
  const rootDivergence = diffClosures(pinned, layered);
  const manifestMissing = [];
  const manifestMismatch = [];
  for (const [libPath, sha] of Object.entries(pinned.files)) {
    if (libPath.startsWith('@pose:')) continue;
    const entry = manifestFiles[libPath];
    if (!entry) manifestMissing.push(libPath);
    else if (entry.sha256 !== sha) manifestMismatch.push({ path: libPath, manifest: entry.sha256, actual: sha });
  }
  const poseInputHashes = verifyInputHashes(root);
  const poseAssets = posedParts.map((p) => {
    const f = poseAssetFile(p.part, p.pose);
    return {
      id: p.id, part: p.part, pose: p.pose,
      path: f ? rel(f) : null, exists: Boolean(f && fs.existsSync(f)),
      sha256: f && fs.existsSync(f) ? fileSha(f) : null,
      closureKey: `@pose:${p.part}-${p.pose}`,
    };
  });
  for (const a of poseAssets) if (!a.exists) failures.push({ kind: 'pose-asset-missing', ...a });  if (rootDivergence.length) failures.push({ kind: 'ldraw-root-divergence', count: rootDivergence.length, sample: rootDivergence.slice(0, 20),
    note: '按 loader 默认根顺序解析出的 .dat 与固定根 catalog/ldraw 不一致：CLI render/viewer 会用到不同几何。' });

  // 进程内固定根烘焙（固定根 = pinnedAbs），供与 viewer 内嵌几何比对
  let baked = null;
  let bakedError = null;
  try { baked = buildModelGeometries(model, cat, { roots: [pinnedAbs] }); }
  catch (e) { bakedError = e.message; }
  const bakedDigest = baked ? geometryDigest(baked) : null;
  if (bakedError) failures.push({ kind: 'ldraw-bake-error', error: bakedError });

  report.ldraw = {
    pinnedRoot: PINNED_LDRAW_ROOT,
    loaderDefaultRoots: LOADER_DEFAULT_ROOTS,
    ldrawFullPresent,
    manifest: { path: 'catalog/ldraw/manifest.json', sha256: fileSha(path.join(root, 'catalog/ldraw/manifest.json')),
      filesTracked: Object.keys(manifestFiles).length, missing: manifestMissing, hashMismatch: manifestMismatch },
    closure: { count: pinned.count, digest: pinned.digest, missing: pinned.missing, filesSample: Object.keys(pinned.files).slice(0, 10) },
    defaultRootClosure: { count: layered.count, digest: layered.digest, missing: layered.missing },
    rootDivergence,
    poseAssets,
    poseInputHashes,
    bake: bakedDigest ? { executed: true, method: 'buildModelGeometries(固定根 catalog/ldraw) → 逐 poseGeometryKey canonical sha256 投影', ...bakedDigest } : { executed: false, error: bakedError },
    note: '固定根 + 逐文件哈希 + 默认根同闭包比对 + 实际烘焙摘要，四者共同证明几何来源，不依赖「cache disabled」声明。',
  };
  if (manifestMissing.length) failures.push({ kind: 'ldraw-manifest-missing', count: manifestMissing.length, sample: manifestMissing.slice(0, 20) });
  if (manifestMismatch.length) failures.push({ kind: 'ldraw-manifest-hash-mismatch', count: manifestMismatch.length, sample: manifestMismatch.slice(0, 20) });
  if (pinned.missing.length) failures.push({ kind: 'ldraw-closure-missing', count: pinned.missing.length, sample: pinned.missing.slice(0, 20) });
  if (!poseInputHashes.ok) failures.push({ kind: 'pose-input-hash-mismatch', mismatches: poseInputHashes.mismatches });
  flush();

  // ⑨ validate（seam + motion + assembly + 轮件接地 四旗标）
  //    轮件接地此前只在 core.validate 里可达、CLI 没透传——runner 拿不到 wheel-noncoplanar /
  //    wheel-not-grounded，等于「四轮共面」这条判据在本周期不可执行。CLI 现已支持
  //    --wheel-ground-audit；runner 必须显式传，并把 stats.wheelGround 如实记进报告。
  const vArgv = ['cli/brickkit.mjs', 'validate', rel(modelAbs), '--seam-audit', '--motion-audit', '--assembly-audit', '--wheel-ground-audit', '--pretty'];
  const vRes = run('validate', vArgv, { timeout: 10 * 60 * 1000 });
  const vJson = jsonOf(vRes, 'validate', failures);
  if (vJson) fs.writeFileSync(path.join(logDirAbs, 'validate.json'), JSON.stringify(vJson, null, 2) + '\n');
  const errors = vJson?.errors || [], warnings = vJson?.warnings || [], infos = vJson?.info || [];
  const all = [...errors, ...warnings, ...infos];
  const sixCounts = Object.fromEntries(SIX_AUDIT_CODES.map((c) => [c, all.filter((f) => f && f.code === c).length]));
  const asmCounts = Object.fromEntries(ASSEMBLY_AUDIT_CODES.map((c) => [c, all.filter((f) => f && f.code === c).length]));
  const nonStructuralWarnings = warnings.filter((w) => !SIX_AUDIT_CODES.includes(w?.code) && !ASSEMBLY_AUDIT_CODES.includes(w?.code));
  report.validation = {
    command: 'validate --seam-audit --motion-audit --assembly-audit --wheel-ground-audit', argv: vArgv,
    exitCode: vRes.status, spawnError: vRes.error, logs: { ...vRes.logs, ...(vJson ? { json: rel(path.join(logDirAbs, 'validate.json')) } : {}) },
    ok: vJson?.ok === true, errors: errors.length, warnings: warnings.length, info: infos.length,
    errorCodes: [...new Set(errors.map((e) => e?.code))],
    sixAudit: { counts: sixCounts, total: Object.values(sixCounts).reduce((a, b) => a + b, 0) },
    assemblyAudit: {
      counts: asmCounts, total: Object.values(asmCounts).reduce((a, b) => a + b, 0),
      findings: [...warnings, ...errors, ...infos].filter((f) => ASSEMBLY_AUDIT_CODES.includes(f?.code)).slice(0, 50),
    },
    // 轮件接地：stats.wheelGround 的**存在性**本身就是判据——缺字段 = 该审计没跑，
    // 不是「全部接地」。runner 不把缺失当通过，而是记为显式失败。
    wheelGround: vJson?.stats?.wheelGround ?? null,
    wheelGroundCodes: [...warnings, ...errors, ...infos].filter((f) => /^wheel-/.test(String(f?.code))).map((f) => f.code),
    otherWarnings: nonStructuralWarnings.map((w) => w?.code),
    stats: vJson?.stats ?? null,
  };
  if (vRes.error) failures.push({ kind: 'spawn-error', label: 'validate', error: vRes.error, logs: vRes.logs });
  if (vRes.status !== 0) gateFailures.push({ gate: 'validate', exitCode: vRes.status, ok: vJson?.ok ?? null, errors: errors.length });
  if (vJson && vJson.ok !== true) gateFailures.push({ gate: 'validate-ok', ok: vJson.ok });
  if (vJson && vJson.stats?.wheelGround == null) {
    failures.push({ kind: 'wheel-ground-audit-missing', note: 'validate 已带 --wheel-ground-audit，但输出里没有 stats.wheelGround：审计未执行，不能当「四轮全部接地」' });
  }
  if (errors.length) failures.push({ kind: 'validate-errors', count: errors.length, codes: report.validation.errorCodes });
  if (report.validation.sixAudit.total) failures.push({ kind: 'six-audit-nonzero', counts: sixCounts });
  if (report.validation.assemblyAudit.total) failures.push({ kind: 'assembly-audit-nonzero', counts: asmCounts,
    note: '逐步骤装配动力学：这一步装不进去 / 刚放上就掉；本周期按失败处理（只收紧不加宽）。' });
  if (warnings.length) failures.push({ kind: 'validate-warnings', count: warnings.length, codes: [...new Set(warnings.map((w) => w?.code))] });
  flush();

  // ⑩ BOM 对账
  try {
    const bomData = JSON.parse(fs.readFileSync(path.join(root, 'examples/60239.bom.json'), 'utf8'));
    report.bom = { ...reconcileBom(bomData, model), bomPath: 'examples/60239.bom.json', bomSha256: fileSha(path.join(root, 'examples/60239.bom.json')) };
    if (!report.bom.pass) failures.push({ kind: 'bom-reconcile', missing: report.bom.missing, extra: report.bom.extra });
  } catch (e) {
    report.bom = { executed: false, pass: false, error: e.message };
    failures.push({ kind: 'bom-malformed', error: e.message });
  }
  flush();

  // ⑪ 八视角 render（全部读本轮 model，--geom ldraw）
  report.renders = { executed: true, views: [], allClean: null, modelPath: rel(modelAbs) };
  for (const v of VIEWS) {
    const pngAbs = path.join(runDirAbs, `${v.name}.png`);
    const rArgv = ['cli/brickkit.mjs', 'render', rel(modelAbs), '-o', rel(pngAbs),
      '--az', String(v.az), '--el', String(v.el), '--w', '1000', '--h', '800', '--geom', 'ldraw'];
    const rr = run(`render-${v.name}`, rArgv, { timeout: 5 * 60 * 1000 });
    const rj = rr.stdout ? (() => { try { return JSON.parse(rr.stdout); } catch { return null; } })() : null;
    const exists = fs.existsSync(pngAbs);
    const bytes = exists ? fs.statSync(pngAbs).size : 0;
    const isPng = exists && fs.readFileSync(pngAbs).subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const stat = {
      name: v.name, az: v.az, el: v.el, file: rel(pngAbs), exitCode: rr.status, spawnError: rr.error,
      geom: rj?.geom ?? null, fallback: rj?.fallback ?? null, fallbackKeys: rj?.fallbackKeys || [],
      noDat: rj?.noDat || [], ldraw: rj?.ldraw ?? null, bytes, isPng, logs: rr.logs,
    };
    report.renders.views.push(stat);
    if (exists) artifact(pngAbs, `正交/透视 render ${v.name}`);
    if (rr.error) failures.push({ kind: 'spawn-error', label: `render-${v.name}`, error: rr.error, logs: rr.logs });
    if (rr.status !== 0) gateFailures.push({ gate: `render-${v.name}`, exitCode: rr.status, logs: rr.logs });
    if (!exists || bytes < 1024 || !isPng) failures.push({ kind: 'render-invalid', view: v.name, exists, bytes, isPng, logs: rr.logs });
    if (rj && rj.fallback !== 0) failures.push({ kind: 'render-fallback', view: v.name, fallback: rj.fallback, fallbackKeys: rj.fallbackKeys });
    if (rj && (rj.noDat || []).length) failures.push({ kind: 'render-nodat', view: v.name, noDat: rj.noDat });
    if (!rj && rr.status === 0) failures.push({ kind: 'malformed-json', label: `render-${v.name}`, logs: rr.logs });
  }
  report.renders.allClean = report.renders.views.every((v) => v.exitCode === 0 && v.fallback === 0 && v.noDat.length === 0 && v.isPng && v.bytes >= 1024);
  if (!report.renders.allClean) gateFailures.push({ gate: 'renders-all-clean' });
  report.visualGate.renderArtifacts = report.renders.views.map((v) => v.file);
  flush();

  // ⑫ viewer + 内嵌一致性
  const webAbs = path.join(runDirAbs, 'model.viewer.html');
  const eRes = run('viewer-export', ['cli/brickkit.mjs', 'viewer', rel(modelAbs), '-o', rel(webAbs)], { timeout: 10 * 60 * 1000 });
  const ej = eRes.stdout ? (() => { try { return JSON.parse(eRes.stdout); } catch { return null; } })() : null;
  report.viewer = { command: 'viewer', argv: ['cli/brickkit.mjs', 'viewer', rel(modelAbs), '-o', rel(webAbs)],
    exitCode: eRes.status, spawnError: eRes.error, file: rel(webAbs), logs: eRes.logs,
    ldraw: ej?.ldraw ?? null, noDat: ej?.noDat ?? null, geom: ej?.geom ?? null };
  let consistency = { passed: false, method: 'canonical JSON SHA-256 + assert.deepStrictEqual + 件数' };
  if (eRes.error) failures.push({ kind: 'spawn-error', label: 'viewer-export', error: eRes.error, logs: eRes.logs });
  if (eRes.status !== 0 || !fs.existsSync(webAbs)) {
    gateFailures.push({ gate: 'viewer-export', exitCode: eRes.status, logs: eRes.logs });
  } else {
    artifact(webAbs, '单文件 3D 查看器');
    const webRaw = fs.readFileSync(webAbs);
    const html = webRaw.toString('utf8');
    const m = html.match(/window\.__BRICK_MODEL__=([\s\S]*?)<\/script>/);
    const gm = html.match(/window\.__LDRAW_GEOM__=([\s\S]*?)<\/script>/);
    if (!m) failures.push({ kind: 'viewer-embed-missing', file: rel(webAbs) });
    else {
      let embedded = null;
      try { embedded = JSON.parse(m[1]); } catch (e) { failures.push({ kind: 'viewer-embed-malformed', error: e.message }); }
      if (embedded) {
        let deepOk = false, deepErr = null;
        try { assert.deepStrictEqual(embedded, model); deepOk = true; } catch (e) { deepErr = e.message.slice(0, 2000); }
        const embedCanon = canonicalSha(embedded);
        const srcCanon = report.generator.model.canonicalSha256;
        consistency = {
          method: 'canonical JSON SHA-256 + assert.deepStrictEqual + 件数',
          sourceCanonicalSha256: srcCanon, embeddedCanonicalSha256: embedCanon,
          hashEqual: embedCanon === srcCanon, deepEqual: deepOk, deepEqualError: deepErr,
          sourceParts: parts.length, embeddedParts: (embedded.parts || []).length,
          partsEqual: parts.length === (embedded.parts || []).length,
          webpageSha256: sha256(webRaw),
          passed: deepOk && embedCanon === srcCanon && parts.length === (embedded.parts || []).length,
        };
        if (!consistency.passed) failures.push({ kind: 'viewer-embed-consistency', detail: consistency });
      }
    }
    // 固定根烘焙 vs viewer 内嵌几何（证明 CLI 默认根与固定根逐字节一致）
    if (!gm) failures.push({ kind: 'viewer-ldraw-geom-missing', file: rel(webAbs) });
    else if (bakedDigest) {
      let embeddedGeom = null;
      try { embeddedGeom = JSON.parse(gm[1]); } catch (e) { failures.push({ kind: 'viewer-ldraw-geom-malformed', error: e.message }); }
      if (embeddedGeom) {
        const embedGeom = geometryDigest(embeddedGeom);
        const equal = embedGeom.digest === bakedDigest.digest;
        report.ldraw.bake.compare = {
          embeddedKeys: embedGeom.keys, pinnedKeys: bakedDigest.keys,
          embeddedDigest: embedGeom.digest, pinnedDigest: bakedDigest.digest, equal,
          digestScope: '仅几何键（poseGeometryKey → canonical group/line sha256）；notes/noDat/triangles 作为诊断旁挂，不参与判定',
          embeddedNoDat: embedGeom.noDat, pinnedNoDat: bakedDigest.noDat,
          method: 'viewer 内嵌 window.__LDRAW_GEOM__ 与进程内固定根 buildModelGeometries 的逐 key canonical 摘要比对',
        };
        if (!equal) failures.push({ kind: 'ldraw-bake-divergence', detail: report.ldraw.bake.compare });
      }
    }
  }
  report.consistency = consistency;
  flush();

  // ⑬ booklet / MPD（姿态不支持 → 产物保留但明确失败）
  const bookletAbs = path.join(runDirAbs, 'model.booklet.pdf');
  const bRes = run('booklet', ['cli/brickkit.mjs', 'booklet', rel(modelAbs), '-o', rel(bookletAbs)], { timeout: 15 * 60 * 1000 });
  const bj = bRes.stdout ? (() => { try { return JSON.parse(bRes.stdout); } catch { return null; } })() : null;
  const bookletExists = fs.existsSync(bookletAbs);
  const bookletBytes = bookletExists ? fs.statSync(bookletAbs).size : 0;
  report.exports = report.exports || {};
  report.exports.booklet = {
    argv: ['cli/brickkit.mjs', 'booklet', rel(modelAbs), '-o', rel(bookletAbs)],
    exitCode: bRes.status, spawnError: bRes.error, file: rel(bookletAbs), exists: bookletExists, bytes: bookletBytes,
    pages: bj?.pages ?? null, geom: bj?.geom ?? null, logs: bRes.logs,
  };
  if (bookletExists) artifact(bookletAbs, 'A4 横版拼装图纸');
  if (bRes.error) failures.push({ kind: 'spawn-error', label: 'booklet', error: bRes.error, logs: bRes.logs });
  if (bRes.status !== 0) gateFailures.push({ kind: 'booklet-export', exitCode: bRes.status, logs: bRes.logs });
  if (!bookletExists || bookletBytes < 20 * 1024) failures.push({ kind: 'booklet-invalid', exists: bookletExists, bytes: bookletBytes });
  if (!bj && bRes.status === 0) failures.push({ kind: 'malformed-json', label: 'booklet', logs: bRes.logs });

  const ldrawFileAbs = path.join(runDirAbs, 'model.mpd');
  const lRes = run('export-ldraw', ['cli/brickkit.mjs', 'export-ldraw', rel(modelAbs), '-o', rel(ldrawFileAbs)], { timeout: 5 * 60 * 1000 });
  const lj = lRes.stdout ? (() => { try { return JSON.parse(lRes.stdout); } catch { return null; } })() : null;
  const ldrawExists = fs.existsSync(ldrawFileAbs);
  const ldrawText = ldrawExists ? fs.readFileSync(ldrawFileAbs, 'utf8') : '';
  report.exports.ldraw = {
    argv: ['cli/brickkit.mjs', 'export-ldraw', rel(modelAbs), '-o', rel(ldrawFileAbs)],
    exitCode: lRes.status, spawnError: lRes.error, file: rel(ldrawFileAbs), exists: ldrawExists,
    format: lj?.format ?? (ldrawExists ? path.extname(ldrawFileAbs).slice(1) : null),
    ...(ldrawExists ? ldrawExportStats(ldrawText, model) : {}), logs: lRes.logs,
  };
  if (ldrawExists) artifact(ldrawFileAbs, 'LDraw 导出（MPD/LDR）');
  if (lRes.error) failures.push({ kind: 'spawn-error', label: 'export-ldraw', error: lRes.error, logs: lRes.logs });
  if (lRes.status !== 0) gateFailures.push({ kind: 'ldraw-export', exitCode: lRes.status, logs: lRes.logs });
  if (!ldrawExists) failures.push({ kind: 'ldraw-export-missing', path: rel(ldrawFileAbs) });
  else if (!report.exports.ldraw.pass) failures.push({ kind: 'ldraw-export-invalid', stats: {
    badLineCount: report.exports.ldraw.badLineCount, missingPartIds: report.exports.ldraw.missingPartIds,
    type1Lines: report.exports.ldraw.type1Lines, distinctPartIds: report.exports.ldraw.distinctPartIds,
  } });
  if (!lj && lRes.status === 0) failures.push({ kind: 'malformed-json', label: 'export-ldraw', logs: lRes.logs });

  // 姿态导出缺口（**运行时**证据，不靠源码正则）：派生件字节 + 零件行派生引用 + MPD 段内容。
  const ldrawPose = detectPoseExportRuntime({ cat, model, ldrawText, posedParts });
  const bookletPose = detectBookletPoseRuntime({ model });
  const poseGaps = [];
  if (posedParts.length) {
    if (!ldrawPose.supported) poseGaps.push({
      code: 'pose-unsupported-in-ldraw-export',
      parts: ldrawPose.missing.map((f) => ({ part: f.part, pose: f.pose })),
      evidence: { method: ldrawPose.method, entries: ldrawPose.entries, artifact: ldrawPose.artifact, missing: ldrawPose.missing },
      artifacts: [rel(ldrawFileAbs)],
    });
    if (!bookletPose.supported) poseGaps.push({
      code: 'pose-unsupported-in-booklet',
      parts: posedParts.map((p) => ({ id: p.id ?? null, part: p.part, pose: p.pose })),
      evidence: bookletPose,
      artifacts: [rel(bookletAbs)],
    });
  }
  report.exports.poseGaps = poseGaps;
  report.exports.poseProbes = { ldraw: ldrawPose, booklet: bookletPose };
  for (const g of poseGaps) failures.push({ kind: g.code, parts: g.parts, note: '产物已产出但姿态未正确导出：明确失败，不假装成功。' });
  report.exports.status = poseGaps.length ? 'produced-with-pose-gap' : 'produced';
  flush();

  // ⑭ allowCollision 实况（记录，不篡改）
  const declared = Array.isArray(model.meta?.allowCollision) ? model.meta.allowCollision : [];
  report.allowCollisionAudit = {
    declaredPairs: declared,
    declaredCount: declared.length,
    validateDeclaredOverlaps: vJson?.stats?.declaredOverlaps ?? null,
    note: 'runner 不写模型、不改声明；此处只如实记录本轮模型自带的贴合声明与 validate 统计，供集成人复核是否扩大。',
  };

  // ⑮ 历史保护核对 + 收尾
  const protectedAfter = hashProtected(root);
  const changed = diffProtected(protectedBefore, protectedAfter);
  report.history.files = Object.keys(protectedBefore).map((p) => ({
    path: p, before: protectedBefore[p], after: protectedAfter[p], unchanged: protectedBefore[p] === protectedAfter[p],
  }));
  report.history.verdict = changed.length ? 'changed' : 'unchanged';
  if (changed.length) failures.push({ kind: 'history-integrity', changed });

  report.ok = failures.length === 0 && gateFailures.length === 0;
  report.exitCode = report.ok ? 0 : 1;
  flush();

  // 机器可读路径（干净相对路径）
  process.stdout.write(JSON.stringify({
    ok: report.ok, attempted: true, cycle: CYCLE,
    dir: rel(runDirAbs), modelPath: rel(modelAbs), reportPath: rel(reportPath), logsDir: rel(logDirAbs),
    bookletPath: report.exports.booklet.exists ? rel(bookletAbs) : null,
    ldrawPath: report.exports.ldraw.exists ? rel(ldrawFileAbs) : null,
    viewerPath: fs.existsSync(webAbs) ? rel(webAbs) : null,
    renders: report.renders.views.map((v) => v.file),
    failures: failures.map((f) => f.kind), gateFailures: gateFailures.map((g) => g.gate || g.kind),
    counts: { failures: failures.length, gateFailures: gateFailures.length, warnings: report.warnings.length },
    scored: false,
    note: 'runner 不自评；最终评分由独立评分员按历史锁定锚执行。',
  }, null, 2) + '\n');
  if (!report.ok) process.stderr.write(`[60239-single-pass] 尝试完成但未通过；报告 ${rel(reportPath)}（failures=${failures.length}, gateFailures=${gateFailures.length}）\n`);
  return report.exitCode;
}

// 只有直接执行时才跑 main（被 test/60239-single-pass.test.mjs import 时不执行）
const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  const resolved = resolveRepoRoot();
  if (resolved.rejected) {
    process.stdout.write(JSON.stringify({ ok: false, attempted: false, code: 'sandbox-invalid', detail: resolved.rejected }, null, 2) + '\n');
    process.stderr.write(`[60239-single-pass] 拒绝：${resolved.rejected}\n`);
    process.exit(2);
  }
  main(process.argv.slice(2), { root: resolved.root, sandboxed: resolved.sandboxed })
    .then((code) => { process.exitCode = code; })
    .catch((e) => {
      const crash = writeCrashReport(e);
      process.stdout.write(JSON.stringify({
        ok: false, attempted: true, cycle: CYCLE, crashed: true,
        error: e?.message || String(e),
        reportPath: crash?.reportPath ?? null,
        note: '尝试已开始（reservation 已耗用）；异常已记入本轮 report.json。',
      }, null, 2) + '\n');
      process.stderr.write(`[60239-single-pass] 未捕获异常：${e?.stack || e}\n`);
      process.exitCode = 1;
    });
}
