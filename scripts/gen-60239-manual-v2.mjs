#!/usr/bin/env node
// scripts/gen-60239-manual-v2.mjs
//
// 60239（LEGO City Police Patrol Car）单次独立优化周期的说明书驱动生成器。
//
// 输入（只有这三类；禁止读旧模型 / 旧 PLACEMENTS / 旧 plan）：
//   --constraints examples/60239.manual-constraints.v2.json   45 个印刷步骤、5 项 focusChecks、openQuestions
//   examples/60239.bom.json                                   官方 91 件（52 行）
//   catalog/parts.json + catalog/parts-ldraw.json + catalog/colors.json
//
// 输出：
//   --out        model.brick.json（失败时也写「已建成的部分模型」，并标 incomplete）
//   --trace-out  build-trace.json（逐件 requested/actual 接口、页码、FACT/INFERENCE/UNKNOWN 来源）
//   stdout       单个机器可读 JSON（人类可读进度只写 stderr）
//
// 硬性纪律（与任务书逐条对应）：
//   1. 不手写悬空坐标：坐标来自 findCandidates / snapPart（经 src/core/interface-contract.js 的
//      严格契约层）。唯一允许的显式 at 是基座底盘 [0,0,0] 与「车外地面上的路锥」
//      （路锥可独立，且必须落在 y=0 的整数地面，不参与车体结构）。
//   2. 不做全局最近目标搜索：每次落位都点名父件（parent / parents[]）+ 接口 kind。
//      anchor 只在「同一父件、同一接口」的候选之间做局部定向（≤ anchorRadius）。
//   3. 多点扣合：stud-on-top / side 至少 2 对真实扣合；销孔 / 轮辋轮胎等轴向接口 1 对。
//      扣合数只对**点名父件**复算（interface-contract.js 的 expectedEngagementOnParent）。
//   4. 同姿态不同接口可去重；不同姿态必须能被诊断（poseAmbiguity → trace.poseAmbiguity）。
//      诊断读取的姿态**只来自 builder 当前实例**（poseRowsFromTrace），不读旧模型、不信 trace 里抄的值。
//   5. 只写 --out / --trace-out；不碰 examples/60239*.brick.json、旧 out/60239-*、reservation。
//   6. 失败不凑绿：任何阶段失败都进 blockers，已建成的部分照常落盘，退出码 1。
//   7. 逐印刷步对账（auditTracePlacements）：每个 placed 条目按**真实 builder 状态**复算
//      父件 / 接口 kind / 朝向 / 扣合数 / 页面 sha256，与请求逐项比对；任何漂移进 blockers。
//   8. 可选「按印刷步停在首次失败」（--stop-at-first-failed-step，配 --atomic-steps 可整步回滚）：
//      同一步的多件先全部尝试（原子批次），该步结束后才判定是否停，停点=首发失败的步。
//      默认关闭：一次完整尝试仍跑完全部步骤以取得最大诊断量。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import {
  applyStrictPlacement, findStrictPlacements, poseAmbiguity,
  expectedEngagementOnParent, defaultMinEngaged, isAxialKind,
} from '../src/core/interface-contract.js';
import {
  validate, partBoxes, partConnectors, partsConnected, studIntrusionFindings, wheelCylinder, PLATE,
} from '../src/core/core.js';
import { wheelGroundFindings } from '../src/core/vehicle-contact.js';
import { solveRestContacts, serializeRestSupportPlan, buildComponentProbe } from '../src/core/contact-solver.js';
import { minifigDatCalibration } from '../src/core/minifig-dat-calibration.js';
import { createBuilder } from '../src/core/builder.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const rel = (p) => (p ? path.relative(ROOT, path.resolve(p)).split(path.sep).join('/') : null);
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const fileSha = (p) => (p && fs.existsSync(p) ? sha256(fs.readFileSync(p)) : null);
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));

// ───────────────────────────── 参数 ─────────────────────────────
const USAGE = [
  '用法：node scripts/gen-60239-manual-v2.mjs --out <model.brick.json> --trace-out <build-trace.json> --constraints <constraints.json> [--through-step N] [--stop-at-first-failed-step] [--atomic-steps]',
  '',
  '只消费说明书约束 + 官方 BOM + 目录；stdout 只输出一个机器可读 JSON。',
  '失败时仍尽量保存已建成的部分模型与完整诊断，退出码 1。',
  '--through-step N             只建到第 N 个印刷步（局部复现/定位用；不产出整车结论）',
  '--stop-at-first-failed-step  按印刷步停在**首次失败的步骤**（同一步的全部件先尝试完再判停）',
  '--atomic-steps               与 --stop-at-first-failed-step 同用：停点那一步整步回滚（同一步多件原子处理）',
].join('\n');

export function parseArgs(argv) {
  const out = {
    out: null, traceOut: null, constraints: null, help: false,
    throughStep: null, stopAtFirstFailedStep: false, atomicSteps: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const need = () => {
      const v = argv[i + 1];
      if (v === undefined || String(v).startsWith('--')) throw new Error(`${a} 缺少取值`);
      i++;
      return v;
    };
    if (a === '--out') out.out = need();
    else if (a === '--trace-out') out.traceOut = need();
    else if (a === '--constraints') out.constraints = need();
    else if (a === '--stop-at-first-failed-step') out.stopAtFirstFailedStep = true;
    else if (a === '--atomic-steps') out.atomicSteps = true;
    else if (a === '--through-step') out.throughStep = parseThroughStep(need());
    else if (a === '--help' || a === '-h') out.help = true;
    else throw new Error(`未知参数 ${a}（只接受 --out / --trace-out / --constraints / --through-step / --stop-at-first-failed-step / --atomic-steps / --help）`);
  }
  if (!out.help) {
    if (!out.out) throw new Error('缺少 --out <model.brick.json>');
    if (!out.traceOut) throw new Error('缺少 --trace-out <build-trace.json>');
    if (!out.constraints) throw new Error('缺少 --constraints <constraints.json>');
  }
  if (out.atomicSteps && !out.stopAtFirstFailedStep) {
    throw new Error('--atomic-steps 必须与 --stop-at-first-failed-step 一起用（原子批次只在「按步停」时才有意义）');
  }
  return out;
}

/** `--through-step` 取值：正整数印刷步号。 */
export function parseThroughStep(text) {
  const s = String(text).trim();
  if (!/^\d+$/.test(s) || Number(s) < 1) throw new Error(`--through-step 必须是 ≥1 的整数，收到 ${JSON.stringify(text)}`);
  return Number(s);
}

// ───────────────────────────── 目录 ─────────────────────────────
export function loadCatalog(root = ROOT) {
  const curated = readJson(path.join(root, 'catalog/parts.json'));
  const ext = readJson(path.join(root, 'catalog/parts-ldraw.json'));
  const colors = readJson(path.join(root, 'catalog/colors.json'));
  // 与 CLI / runner 同口径：精选目录优先，扩展目录补全（只取能构造 builder 的 parts 表）。
  return { parts: { ...(ext.parts || {}), ...(curated.parts || {}) }, colors: colors.colors || colors };
}

// ───────────────────────── BOM 决策（消解 openQuestions）─────────────────────────
export function sumLegendQuantities(constraints) {
  const used = new Map();
  const add = (part, color, qty) => {
    const k = `${part}|${color}`;
    used.set(k, (used.get(k) || 0) + qty);
  };
  for (const s of constraints.steps || []) for (const L of s.legend || []) add(L.part, L.color, L.qty);
  const pre = constraints.preStepPage || {};
  for (const m of pre.minifigChain || []) add(m.part, m.color, m.qty);
  for (const m of pre.cones || []) add(m.part, m.color, m.qty);
  return used;
}

export function bomCounts(bom) {
  const out = new Map();
  for (const r of bom.parts || []) {
    const k = `${r.ldraw || r.part}|${r.color}`;
    out.set(k, (out.get(k) || 0) + (r.qty ?? 1));
  }
  return out;
}

/** 图例 vs BOM 的对称差（正 = 图例多，负 = BOM 多）。 */
export function bomDiff(constraints, bom) {
  const used = sumLegendQuantities(constraints);
  const want = bomCounts(bom);
  const rows = [];
  for (const k of [...new Set([...used.keys(), ...want.keys()])].sort()) {
    const u = used.get(k) || 0, b = want.get(k) || 0;
    if (u !== b) rows.push({ key: k, legend: u, bom: b, diff: u - b });
  }
  return {
    rows,
    legendTotal: [...used.values()].reduce((a, b) => a + b, 0),
    bomTotal: [...want.values()].reduce((a, b) => a + b, 0),
  };
}

/**
 * 消解 constraints.openQuestions 里的四个「图例 ↔ BOM」冲突。
 * 证据：本会话 600dpi 页面裁切 + examples/60239.bom.json 的逐 (件号,颜色) 计数。
 */
export function resolveBomDecisions(constraints, bom) {
  const diff = bomDiff(constraints, bom);
  const decisions = [
    {
      id: 'whitePlateIdentity',
      level: 'INFERENCE',
      from: 'UNKNOWN',
      choice: '85984（1×2×⅔ 斜面）',
      qty: { part: '85984', color: 15, count: 2 },
      step: 19,
      page: 17,
      evidence: [
        '600dpi 裁切（out/manual-pages 200dpi 同页复核 + 600dpi 重渲染）：p17 Step19 左侧 2× 白件图标带可见斜切下缘，外形与 85984 的 1×2×⅔ 斜面一致，不是 3023b 的直角薄板。',
        'BOM 恰好有 85984 白 (c15) ×2，而 constraints 的 45 步图例对 85984 白的使用次数为 0。',
        '若把 Step19 记为 3023b，则 85984 白 2 件在全部 45 步里没有任何可见落点，剩余差额仍是 2。',
      ],
      residual: diff.rows,
    },
    {
      id: 'frontBumperLift',
      level: 'INFERENCE',
      from: 'UNKNOWN',
      choice: 'Step30 前保险杠 87609 下方垫 2×3023b 白',
      qty: { part: '3023b', color: 15, count: 2 },
      step: 30,
      page: 23,
      evidence: [
        'p23 Step30 白框总成图显示前保险杠 87609 底面有抬高台阶（与 p16 Step16/17 后保险杠同一构型）。',
        'BOM 3023b 白 6 件：Step17×2 + Step24×2 + 本处×2 = 6，合计回到 91。',
      ],
      residual: diff.rows,
    },
    {
      id: 'duplicateJumper',
      level: 'FACT',
      from: 'UNKNOWN',
      choice: '只生成 2×34103（Step23）',
      qty: { part: '34103', color: 0, count: 2 },
      step: 23,
      page: 19,
      evidence: [
        'p19 Step23 与 p23 Step31 的图例是同一张「2× 黑色 1×3 双凸点跳线板」图标（同底色、同两凸点位置）。',
        'BOM 34103 c0 只有 2 件；两页各计 2 件即超件。',
      ],
    },
    {
      id: 'plateAtBothEnds',
      level: 'FACT',
      from: 'UNKNOWN',
      choice: '只生成车尾 2431 c15（贴纸 3）',
      qty: { part: '2431', color: 15, count: 1 },
      step: 20,
      page: 18,
      evidence: [
        'p18 Step20 黄框两步：素白 1×4 光板 → 贴 3 号贴纸，装在车尾竖直尾面。',
        '车头 p26/p27/p32/p1/p33 的 PN60239 图案位于前脸竖直面（格栅下方）；BOM 只有 1 件 2431 白。',
        '取「车头是贴纸/图案，不是第二块光板」——否则 BOM 超件。',
      ],
    },
  ];
  return { diff, decisions };
}

// ───────────────────────── 生成引擎 ─────────────────────────
class GenError extends Error {
  constructor(code, message, detail = {}) { super(message); this.code = code; this.detail = detail; }
}

/** 测试用的「只建到第 N 步」哨兵：不是错误，buildPlan 捕获后正常返回。 */
class PlanLimit extends Error {}

/**
 * 印刷步闸门：**按印刷步**停在首次失败的步骤。
 *
 * 语义（与「单件失败不中断」是两套模式，不互相顶替）：
 *   · 默认（gate=null）：一件失败只记 failures，计划继续走完，取最大诊断量 —— 这是
 *     「一次性完整重建」需要的行为，绝不能被按步停悄悄替换。
 *   · gate 打开（stopAtFirstFailedStep）：**同一步的多件先全部尝试完**（允许原子处理同一步的多件），
 *     该步结束后若已有任一失败，就记下 firstFailedStep 并抛 StepGate，后续步骤一个都不再请求。
 *     `atomic: true` 时还把该步已落位的零件整步回滚（builder.remove），使停点模型恰好是
 *     「上一个完全成功的印刷步」。回滚只发生在停点那一步，且逐件回填 trace 的 rolledBack 标记，
 *     不删除 trace 记录（失败证据必须留着）。
 *
 * 为什么按「步」而不是按「件」：说明书的错误定位单位是印刷步（页 + 步号），
 * 同一页的同一步画的是一个装配动作；按件停会把同一步里「本可一起验证」的其它件漏掉，
 * 反而拿不到「这一步到底哪几件同时不成立」的信息。
 */
class StepGate extends Error {
  constructor(step, failedParts) {
    super(`stoped at first failed print step ${step}`);
    this.step = step;
    this.failedParts = failedParts;
  }
}

/**
 * 从 builder 的**当前实例状态**读取逐件姿态（diagnosis 用）。
 * 绝不从旧模型 / trace 里抄 pose：trace 记的是「请求时以为的」，姿态是否真的挂上实例
 * 只有 builder 知道。返回 Map<id, { part, color, pose, at, rot, up, parent, stud, step }>。
 */
export function poseRowsFromTrace(builder, trace) {
  const rows = new Map();
  for (const t of trace || []) {
    if (t.status !== 'placed' || !t.actual?.id) continue;
    if (t.rolledBack === true) continue;   // 停点整步回滚的件已不在实例里，不参与姿态诊断
    const placed = builder.getPart(t.actual.id);
    rows.set(t.actual.id, {
      part: placed?.part ?? t.part,
      color: placed?.color ?? t.color,
      pose: placed?.pose ?? null,
      at: placed?.at ? [...placed.at] : null,
      rot: placed?.rot ?? 0,
      up: placed?.up ?? '+y',
      parent: placed?.snap?.on ?? t.actual.parent ?? null,
      stud: placed?.snap?.stud ?? t.actual.stud ?? null,
      step: t.step,
    });
  }
  return rows;
}

/**
 * 姿态歧义诊断（最小可验证路径）：**只从 builder 当前实例**读 pose，交给 interface-contract 的
 * poseAmbiguity 归类。generateModel 的「报告姿态」分支与本函数是同一份代码——测试可以直接用
 * 一个真实 builder fixture 覆盖这条分支，不必跑整车生成器。
 *
 * 返回 poseAmbiguity 的 findings 数组（可能为空）。
 */
export function poseAmbiguityFromBuilder(builder, trace) {
  const rows = poseRowsFromTrace(builder, trace);
  return poseAmbiguity([...rows.values()].map((r) => ({
    part: r.part, color: r.color, pose: r.pose,
    interfaceKey: r.parent ? `${r.parent}:${r.stud}` : null, step: r.step,
  })));
}

/**
 * 逐印刷步对账：把每条 placed trace 的**请求**（胜出的那档契约）与**实际**（builder 当前状态
 * + 按点名父件复算的接口/朝向/扣合数）逐项比对。
 *
 * 为什么要复算而不是信 trace：`engagedOnParent` 这类字段是落位那一刻写下的；后续步骤可能把
 * 父件删掉/换姿态、或契约里的 minEngaged 与实际扣合数并不一致。复核者需要的是
 * 「此刻文件里那台模型是否仍满足当时写下的每一句」。
 *
 * 两档判定，必须分开报（混在一起会让「契约降档」被误读成「几何坏了」）：
 *   · drift（硬错）—— 违反**胜出那档**契约：父件不在点名集合里、接口 kind 不命中、
 *     朝向与锚点不符、按该父件复算的扣合数 < minEngaged、页面页码/sha 与 constraints 不符。
 *   · fallback（契约降档）—— 胜出档 > 0，即页面首选契约不成立、实际落到了第 N 档替代契约。
 *     它不是几何错误，但正是「实际父件 / 扣合数与页面请求不符」的证据，必须逐条可见。
 *
 * 每件返回：
 *   { step, id, part, color, settledTier, fallback, checks: { parent, interfaceKinds, orientation,
 *     engagement, page }, ok, drift: [失败项] }
 */
export function auditTracePlacements({ builder, catalog, trace, constraints }) {
  const stepIndex = new Map((constraints?.steps || []).map((s) => [s.step, s]));
  const rows = [];
  for (const t of trace || []) {
    if (t.status !== 'placed' || !t.actual?.id) continue;
    if (t.rolledBack === true) continue;   // 已整步回滚：模型里没有这件，不能当作现存的落位去对账
    const drift = [];
    const checks = { parent: 'n/a', interfaceKinds: 'n/a', orientation: 'n/a', engagement: 'n/a', page: 'ok' };
    const want = stepIndex.get(t.step);
    if (want) {
      if (t.page !== want.page) drift.push(`page:${t.page}≠${want.page}`);
      if (want.pageSha256 && t.pageSha256 !== want.pageSha256) drift.push('pageSha256');
      if (drift.length) checks.page = 'drift';
    } else {
      checks.page = 'no-step';   // Step46-51（人仔链 / 路锥）不在 45 步图例里，如实标注不判失败
    }
    const placed = builder.getPart(t.actual.id);
    if (!placed) { drift.push('part-missing-in-builder'); rows.push({ step: t.step, id: t.actual.id, part: t.part, color: t.color, settledTier: null, fallback: null, checks, ok: false, drift }); continue; }

    // 胜出档：attempts[settledTier]；缺 settledTier 时退到最后一个 ok 的档（兼容旧 trace）。
    const attempts = Array.isArray(t.attempts) ? t.attempts : [];
    const settledTier = Number.isInteger(t.settledTier)
      ? t.settledTier
      : attempts.reduce((m, a, i) => (a.ok ? i : m), attempts.length ? attempts.length - 1 : null);
    const req = (settledTier !== null && attempts[settledTier]?.contract) || t.requested || {};
    let fallback = null;
    if (settledTier !== null && settledTier > 0) {
      const primary = attempts[0]?.contract ?? t.requested ?? {};
      // 逐字段列出「首选档 vs 胜出档」的差异：只写 tier 号会让复核者以为只是父件换了，
      // 实际最常见的降档是**去掉 region（页面位置约束）/ 降 minEngaged（扣合门槛）**，
      // 那正是「说明书请求被削弱」的证据，必须点名。
      const diffFields = [];
      const norm = (v) => JSON.stringify(v ?? null);
      for (const key of ['parents', 'requireStudKinds', 'requireReceptorKinds', 'minEngaged', 'region', 'anchor', 'anchorRadius', 'anyInterface', 'under', 'pinsAxis']) {
        if (norm(primary[key]) !== norm(req[key])) diffFields.push({ field: key, primary: primary[key] ?? null, actual: req[key] ?? null });
      }
      fallback = {
        tier: settledTier,
        actualParent: placed.snap?.on ?? null,
        primaryParents: primary.parents ?? t.requested?.parents ?? null,
        primaryMinEngaged: primary.minEngaged ?? null,
        actualMinEngaged: req.minEngaged ?? null,
        diffFields,
        note: '页面首选契约不成立，实际落在第 ' + settledTier + ' 档替代契约'
          + (diffFields.length ? `（差异字段：${diffFields.map((d) => d.field).join(', ')}）` : '')
          + '；几何可能仍成立，但父件/接口/门槛/区域与页面请求不同',
      };
    }

    const declared = req.parents ?? (req.parent ? [req.parent] : null);
    if (!declared && req.restSupports) {
      // 求解器派生件（人仔髋部 rest-supports）：没有 snap 父件，也没有显式 at。
      // 判据只能落在「求解请求是否仍与实例一致」：pose / rot 必须是求解出的那一套，
      // 且声明承重的那个 bearing 必须真实存在（承重件被上游改掉/删掉即漂移）。
      checks.parent = 'solver';
      checks.engagement = 'solver';
      const poseOk = (placed.pose ?? null) === (req.pose ?? null);
      const rotOk = (placed.rot ?? 0) === (req.rot ?? 0);
      const bearingId = req.restSupports.on ?? null;
      const bearingOk = !bearingId || Boolean(builder.getPart(bearingId));
      checks.orientation = poseOk && rotOk ? 'ok' : 'drift';
      if (!poseOk) drift.push(`pose:${JSON.stringify(placed.pose ?? null)}≠${JSON.stringify(req.pose ?? null)}`);
      if (!rotOk) drift.push(`rot:${placed.rot ?? 0}≠${req.rot ?? 0}`);
      if (!bearingOk) { checks.parent = 'drift'; drift.push(`bearing-missing:${bearingId}`); }
      rows.push({ step: t.step, id: t.actual.id, part: t.part, color: t.color, settledTier, fallback, checks, ok: drift.length === 0, drift });
      continue;
    }
    if (!declared) {
      // 显式 at 件：只校验实际坐标与请求一致（基座 / 车外地面件的唯一两种允许形态）。
      const wantAt = req.at;
      const sameAt = Array.isArray(wantAt) && Array.isArray(placed.at)
        && wantAt.length === 3 && wantAt.every((v, i) => Math.abs(v - placed.at[i]) <= 1e-9);
      checks.parent = 'explicit';
      checks.engagement = 'explicit';
      if (!sameAt) { drift.push(`at:${JSON.stringify(placed.at)}≠${JSON.stringify(wantAt)}`); checks.orientation = 'drift'; }
      else checks.orientation = 'ok';
      rows.push({ step: t.step, id: t.actual.id, part: t.part, color: t.color, settledTier, fallback, checks, ok: drift.length === 0, drift });
      continue;
    }
    const parentId = placed.snap?.on ?? null;
    checks.parent = parentId && declared.includes(parentId) ? 'ok' : 'drift';
    if (checks.parent !== 'ok') drift.push(`parent:${parentId}∉[${declared.join(',')}]`);
    const parent = parentId ? builder.getPart(parentId) : null;
    if (!parent) { drift.push('parent-missing-in-builder'); checks.parent = 'drift'; rows.push({ step: t.step, id: t.actual.id, part: t.part, color: t.color, settledTier, fallback, checks, ok: false, drift }); continue; }

    const under = Boolean(placed.snap?.under);
    const pDef = catalog.parts[parent.part];
    const cDef = catalog.parts[placed.part];
    const pConn = pDef ? partConnectors(parent, pDef) : null;
    const cConn = cDef ? partConnectors(placed, cDef) : null;
    const anchor = pConn ? (under ? pConn.receptors[placed.snap.stud] : pConn.studs[placed.snap.stud]) : null;
    const receptor = cConn ? (under ? cConn.studs[placed.snap.receptor] : cConn.receptors[placed.snap.receptor]) : null;
    if (!anchor || !receptor) { drift.push('connector-index-out-of-range'); checks.interfaceKinds = 'drift'; }

    // 接口 kind：requireStudKinds 约束**父件锚点**（under 时父件提供受体），
    // requireReceptorKinds 约束**子件受体**（under 时子件提供凸点）——与 builder.verifyStrictFilters 同口径。
    // anyInterface:true 是显式「不限 kind」档，只记 'explicit-any'，不判失败。
    if (req.anyInterface === true) {
      checks.interfaceKinds = 'explicit-any';
    } else {
      const parentKinds = under ? req.requireReceptorKinds : req.requireStudKinds;
      const childKinds = under ? req.requireStudKinds : req.requireReceptorKinds;
      const kindOk = (!parentKinds || (anchor && parentKinds.includes(anchor.kind)))
        && (!childKinds || (receptor && childKinds.includes(receptor.kind)));
      checks.interfaceKinds = kindOk ? 'ok' : 'drift';
      if (!kindOk) drift.push(`kinds:parent=${anchor?.kind ?? '-'}(${JSON.stringify(parentKinds)}) child=${receptor?.kind ?? '-'}(${JSON.stringify(childKinds)})`);
    }

    // 朝向：分两类，判据都来自目录连接器本身，不靠 up 的巧合。
    //   · 非轴向（top/side × antistud / minifig）：connectorPairMatches 要求 `s.dir === r.dir`，
    //     且 snapPart 把 `up` 记成锚点 dir —— 因此要求 实例.up === 锚点.dir 且 子件受体.dir === 锚点.dir。
    //   · 轴向（pin/axle/rim/tyre/bar/clip）：`up` 本来就不必等于锚点 dir（builder.findCandidates
    //     对轴向锚点遍历 6 个 up，见 src/core/builder.js:1320-1330），朝向由**同轴**判：
    //     两侧都声明 axis 时必须相等（引脚只能插进同轴孔）。
    const axial = isAxialKind(anchor?.kind) || isAxialKind(receptor?.kind);
    let orientOk;
    let orientWhy;
    if (!anchor || !receptor) {
      orientOk = false; orientWhy = 'connector-missing';
    } else if (axial) {
      const aAxis = anchor.axis ?? null, rAxis = receptor.axis ?? null;
      orientOk = aAxis === null || rAxis === null || aAxis === rAxis;
      orientWhy = `axis:${rAxis ?? '-'}≠${aAxis ?? '-'}`;
    } else {
      orientOk = placed.up === anchor.dir && receptor.dir === anchor.dir;
      orientWhy = `up:${placed.up}/rec.dir:${receptor.dir}≠anchor.dir:${anchor.dir}`;
    }
    checks.orientation = orientOk ? 'ok' : 'drift';
    if (!orientOk) drift.push(orientWhy + (under ? ' (under)' : ''));

    // 扣合数：按**点名父件**复算（interface-contract 的 expectedEngagementOnParent，单父件语义）；
    // 契约点名多个父件时逐个复算再合计，与 builder.verifyStrictFilters 的「只对声明父件计数」同口径。
    const minEngaged = Number.isInteger(req.minEngaged) && req.minEngaged > 0
      ? req.minEngaged
      : defaultMinEngaged({ under, requireStudKinds: req.requireStudKinds ?? null, requireReceptorKinds: req.requireReceptorKinds ?? null });
    let got = 0;
    let engError = null;
    for (const pid of declared) {
      const p = pid === parent.id ? parent : builder.getPart(pid);
      if (!p) continue;
      const eng = expectedEngagementOnParent({
        catalog, parent: p, part: placed.part, color: placed.color,
        candidate: { stud: placed.snap.stud, receptor: placed.snap.receptor, rot: placed.rot, up: placed.up },
        pose: placed.pose, under,
      });
      if (eng.ok) got += eng.engaged;
      else engError = eng.error || engError;
    }
    checks.engagement = got >= minEngaged ? 'ok' : 'drift';
    if (checks.engagement !== 'ok') drift.push(`engaged:${got}<${minEngaged}${engError ? ` (${engError})` : ''}`);

    rows.push({ step: t.step, id: t.actual.id, part: t.part, color: t.color, settledTier, fallback, checks, ok: drift.length === 0, drift });
  }
  // 按印刷步汇总：一步里任何一件漂移，这一步就不算「对账通过」。
  const byStep = new Map();
  for (const r of rows) {
    if (!byStep.has(r.step)) byStep.set(r.step, { step: r.step, parts: 0, drifted: 0, ok: true });
    const s = byStep.get(r.step);
    s.parts++;
    if (!r.ok) { s.drifted++; s.ok = false; }
  }
  const steps = [...byStep.values()].sort((a, b) => (a.step ?? 0) - (b.step ?? 0));
  return {
    ok: rows.every((r) => r.ok),
    parts: rows.length,
    drifted: rows.filter((r) => !r.ok).length,
    firstDriftedStep: rows.filter((r) => !r.ok).reduce((m, r) => (m === null || r.step < m ? r.step : m), null),
    rows,
    steps,
  };
}

/**
 * 整车世界包络（几何推导，不是拍脑袋）：
 *   · 底盘 28324 实体足迹 = x 0..12、z 0..6（目录 9 盒实测）。
 *   · 前/后保险杠 87609（2×6）挂在两端端面之外：沿车长再各伸 2 格 → x −2..14。
 *   · 轮轴销从底盘两端伸出（x −0.7 / +4.7 局部），轮胎外径 1.32 格 → z 再各伸 2 格 → z −2..8。
 *   · 轮拱 50745 挂在侧凸点上向外 2.5 格，同样落在 z −2..8 内。
 *   · y：轮心可低于底盘（负层），最高件（车顶 + 警灯条）不超过 40 片。
 * 除车外地面件（路锥）外，**每一件**落位都必须整体落在这个包络内：
 * 这是「扣在底盘某颗凸点上、主体却探出车外」这类几何合法但结构无意义落位的硬闸。
 */
export const CAR_BOUNDS = Object.freeze({ x: [-2, 14], z: [-2, 8], y: [-2, 40] });
/** 别名：整车包络即车体包络（历史上曾把「底盘足迹」当车体，漏掉了保险杠/轮拱的外挑）。 */
export const BODY_BOUNDS = CAR_BOUNDS;
export const WHEEL_BOUNDS = CAR_BOUNDS;

/**
 * @param {object} opts
 * @param {number} [opts.throughStep] 只建到该印刷步骤（默认 Infinity = 全建）。
 *   组件级 fixture 与 `--through-step` CLI 参数都用它，在不产出整车结论的前提下覆盖真实接口。
 * @param {boolean} [opts.stopAtFirstFailedStep=false] 按印刷步停在**首次失败的步骤**：
 *   同一步的多件先全部尝试（步内批处理），该步结束后才判停；停点之后不再请求任何落位。
 *   默认关闭：一次完整尝试仍走完全部步骤以取得最大诊断量。
 * @param {boolean} [opts.atomicSteps=false] 与 stopAtFirstFailedStep 同用：停点那一步整步回滚，
 *   使模型恰好停在「上一个完全成功的印刷步」。回滚逐件记进 trace.rolledBack，不删失败证据。
 * @param {boolean} [opts.minifigDatCalibration=true] 是否对**目录副本**应用人仔链 DAT 校准
 *   （73200 髋榫基面 ly 6→5.000、76382 壳底 0→0.860 / 肩平面 6→4.860、11303 删掉凭空写的
 *   minifig.sockets；全部**不取整**，见 src/core/minifig-dat-calibration.js）。
 *   默认开启：校准值来自官方 .dat 量测，是「用官方几何与连接面量测确定正确原点」的要求本体；
 *   传 false 可复现校准前的旧口径（用于反例对照）。
 * @param {boolean} [opts.minifigBoxProxies=false] 是否同时申请 DAT 推导的碰撞代理（默认否）。
 *   只有明确要跑「盒级零重叠」复核时才该开；开了必须在 trace 里写明理由（E.minifigCalibration.proxies）。
 */
export function makeEngine({
  catalog, constraints, throughStep = Infinity,
  stopAtFirstFailedStep = false, atomicSteps = false,
  minifigDatCalibration: useCalibration = true,
  minifigBoxProxies = false,
}) {
  // 人仔链校准：只改**目录副本**的 def.minifig，不写 catalog/parts.json。
  // 为什么不能在 makeEngine 里静默失败：校准读的是仓内官方 .dat，缺件必须直接抛错，
  // 否则会退回旧口径而让「连接原点与网格差异」悄悄复活。
  let cat = catalog;
  let minifigCalibration = null;
  if (useCalibration) {
    const applied = minifigDatCalibration(catalog, { applyBoxProxies: minifigBoxProxies });
    cat = applied.catalog;
    minifigCalibration = {
      applied: true,
      offsets: applied.offsets,
      diff: applied.diff,
      boxDiff: applied.boxDiff,
      proxies: applied.proxies.map((p) => ({ partId: p.partId, boxes: p.boxes, source: p.source, reason: p.reason })),
      residuals: applied.residuals,
      rounding: applied.rounding,
      sources: applied.measurement.sources,
      derived: applied.measurement.derived,
      official: applied.measurement.official,
      assumptions: [
        '胯榫连接面取基面(5.000)，不取榫尖(6.375)：榫插入躯干壳腔，配合面是壳底开口面',
        '头顶落座面取躯干肩平面(4.860)，不取颈柱尖(6.360)：头颈孔把整根颈柱吞进去',
        '帽配合面取头顶凸点基面(3.000)，不取凸点尖(3.500)：帽底是开口裙边，摩擦配合',
        '11303 不造 minifig.sockets：DAT 里帽底无承榫管（只有帽冠顶部附件插孔）',
        '躯干/头的 at 保持精确小数（4.14 / 9.0）：引擎支持 1/4 片粒度的小数层，不取整',
      ],
    };
  }
  const b = createBuilder({ catalog: cat, meta: { name: '60239 Police Patrol Car (manual v2)', front: '+x' } });
  const trace = [];
  const knownIssues = [];
  const stepIndex = new Map((constraints.steps || []).map((s) => [s.step, s]));

  const pageOf = (step) => {
    const s = stepIndex.get(step);
    return s ? { page: s.page, sha256: s.pageSha256, png: s.pagePng } : { page: null, sha256: null, png: null };
  };

  // ── 按印刷步的闸门（默认关闭） ──
  // 判定单位是**印刷步**，不是单件：同一步里可能有多件（14 页的 4× 轮拱、23 页的 2× 跳板…），
  // 它们必须一起被尝试完，否则「这一步哪几件同时不成立」的信息会丢。
  // 前沿 = 已请求过的**最大**步号；出现更大的步号时，把此前所有未封口的步整批封口。
  // 计划里存在 17→16 这种非单调调用（后杠垫块先于 87609 落位），所以不能按「上一步」封口；
  // 封口时取这批步里**最早失败**的步号作为停点，停点之后不再请求任何落位。
  let maxStepSeen = null;
  const sealedSteps = new Set();
  let stopStep = null;
  let stopFailedParts = null;

  /**
   * 把 < beforeExclusive 的未封口步封口；若有失败且闸门打开，记停点并抛 StepGate。
   * 关键：失败判定必须**看完整步的全部 trace 条目**再封口。逐条边遍历边标记会让
   * 「一步里前几件成功、最后一件失败」的失败条目被 sealed 短路掉（这正是旧实现的漏判：
   * Step14 第 4 件失败，却因为同一步前面已 sealed 而没被收集）。
   */
  function sealStepsBefore(beforeExclusive) {
    if (!stopAtFirstFailedStep) return;
    const failedBy = new Map();
    const stepsToSeal = new Set();
    for (const t of trace) {
      const s = t.step;
      if (!Number.isFinite(s) || s >= beforeExclusive || sealedSteps.has(s)) continue;
      stepsToSeal.add(s);
      if (t.status === 'failed') failedBy.set(s, (failedBy.get(s) ?? 0) + 1);
    }
    for (const s of stepsToSeal) sealedSteps.add(s);
    if (!failedBy.size) return;
    const earliest = Math.min(...failedBy.keys());
    const failedParts = trace.filter((t) => t.step === earliest && t.status === 'failed')
      .map((t) => ({ part: t.part, color: t.color, label: t.label ?? null, code: t.attempts?.[t.attempts.length - 1]?.code ?? null }));
    stopStep = earliest;
    stopFailedParts = failedParts;
    throw new StepGate(earliest, failedParts);
  }

  /** 每个落位请求进来先过闸门：已停 → 原样抛出；步号推进到新前沿 → 封口旧步。 */
  function enterStep(step) {
    if (!stopAtFirstFailedStep) return;
    if (stopStep !== null) throw new StepGate(stopStep, stopFailedParts ?? []);
    if (!Number.isFinite(step)) return;
    if (maxStepSeen !== null && step > maxStepSeen) sealStepsBefore(step);
    maxStepSeen = maxStepSeen === null ? step : Math.max(maxStepSeen, step);
  }

  /** 计划/阶段结束时的最终封口（Infinity 表示把剩余全部步封口）。 */
  function finishSteps() {
    if (!stopAtFirstFailedStep) return;
    sealStepsBefore(Infinity);
  }

  /**
   * 从某印刷步起整体回滚（仅 atomicSteps 使用）：删掉 step ≥ fromStep 的零件，
   * 并在 trace 上标 rolledBack（**不删记录**——失败与回滚本身都是证据）。
   * 返回 { removed:[ids], keptParts }。
   */
  function rollbackFromStep(fromStep) {
    const removed = [];
    for (const p of b.parts()) {
      if ((p.step ?? 1) < fromStep) continue;
      try { b.remove(p.id); removed.push(p.id); } catch { /* 已被上游回滚 */ }
    }
    const set = new Set(removed);
    for (const t of trace) if (t.actual?.id && set.has(t.actual.id)) t.rolledBack = true;
    return { removed, keptParts: b.parts().length };
  }

  /**
   * 严格落位：按顺序尝试 contracts，第一个成功者胜出。
   * 每条 contract 必须显式写 parent/parents + requireStudKinds/requireReceptorKinds。
   */
  function place(part, color, step, contracts, meta = {}) {
    enterStep(step);
    if (step > throughStep) throw new PlanLimit(`plan limited at step ${throughStep}`);
    const page = pageOf(step);
    const attempts = [];
    let hit = null;
    // ── 契约阶梯 = 计划里写下的契约本身，**没有任何自动放宽** ──
    // 历史实现会在契约失败后自动加档：去掉 region/anchor、把 minEngaged 降到 2、
    // 把父件从「契约点名的」扩大到 meta.carriers ∪ chassis、再退到 anyInterface。
    // 每一档都会改变说明书的装配要求（格位 / 扣合点数 / 承力父件 / 接口种类），
    // 属于「为了让零件落下去而改要求」，不是证据。现在全部删除：
    //   · 契约失败 → 该件如实失败（trace 逐条记 attempts），由 buildPlan 汇总成 blocker；
    //   · 想让某件换父件/换接口，必须在计划里写出**基于页面证据的新契约**，而不是靠兜底撞。
    // 唯一自动补的是车体包络（轮组在 meta.bounds 里显式放宽），它是硬不变量而不是放宽。
    // meta.carriers 仍可写在调用处作为文档注释，但**不参与父件扩展**（见下）。
    const B = meta.bounds ?? BODY_BOUNDS;
    const ladder = contracts.map((c) => (c.bounds === undefined ? { ...c, bounds: B } : c));
    for (const contract of ladder) {
      let res;
      try {
        res = applyStrictPlacement(b, catalog, part, color, contract, {
          step,
          id: meta.id,
          module: meta.module,
          note: meta.note ?? `${meta.label || part}@step${step}`,
          evidence: [`page-${String(page.page ?? 0).padStart(2, '0')}`],
        });
      } catch (e) {
        // 典型：父件在上一步失败而不存在。必须记进 attempts（含原文），不能静默跳过。
        res = {
          ok: false, code: 'contract-error', error: e.message,
          rejected: null, candidateCount: null,
        };
      }
      attempts.push({
        contract: {
          parents: contract.parents ?? (contract.parent ? [contract.parent] : []),
          generic: Boolean(contract.generic),
          anyInterface: Boolean(contract.anyInterface),
          under: Boolean(contract.under),
          requireStudKinds: contract.requireStudKinds ?? null,
          requireReceptorKinds: contract.requireReceptorKinds ?? null,
          minEngaged: contract.minEngaged ?? null,
          // region / anchor / bounds 是**页面位置约束**，不是噪声：降档时最先被削掉的常常
          // 就是 region（「这一件必须落在轮销端平台 x9..12」），漏记会让降档看起来只剩换父件。
          region: contract.region ?? null,
          anchor: contract.anchor ?? null,
          anchorRadius: contract.anchorRadius ?? null,
          pinsAxis: contract.pinsAxis ?? null,
        },
        ok: res.ok,
        code: res.code ?? null,
        error: res.ok ? null : (res.error || '').slice(0, 400),
        rejected: res.rejected ?? null,
        candidateCount: res.candidateCount ?? null,
      });
      if (res.ok) { hit = res; break; }
    }
    const entry = {
      step,
      page: page.page,
      pagePng: page.png,
      pageSha256: page.sha256,
      part,
      color,
      label: meta.label ?? null,
      level: meta.level ?? 'INFERENCE',
      source: meta.source ?? null,
      requested: attempts[0]?.contract ?? null,
      settledTier: hit ? attempts.findIndex((a) => a.ok) : null,
      attempts,
      status: hit ? 'placed' : 'failed',
      ...(hit ? {
        actual: {
          id: hit.partId,
          at: hit.actual.at,
          rot: hit.actual.rot,
          up: hit.actual.up,
          under: hit.actual.under,
          parent: hit.actual.snap.on,
          stud: hit.actual.snap.stud,
          receptor: hit.actual.snap.receptor,
          engagedOnParent: hit.actual.engagedOnParent,
          pinsAxis: hit.actual.pinsAxis,
        },
      } : {}),
    };
    trace.push(entry);
    if (!hit) {
      // 单件失败不中断整条计划：后续依赖它的零件会各自记「父件不存在」，
      // 最终由 blockers 汇总。这样唯一一次完整尝试也能拿到最大量的诊断。
      E.failures.push({
        step, part, color, id: meta.id ?? null,
        code: attempts[attempts.length - 1]?.code ?? 'placement-failed',
        error: `Step ${step} ${part}(c${color})：` + attempts.map((a) => a.error).filter(Boolean).slice(0, 2).join(' | '),
        attempts,
      });
      return null;
    }
    return hit;
  }

  /** 基座 / 车外地面件：唯一允许显式整数 at 的两种情形（写入 trace 的 source 里说明）。 */
  function addExplicit(part, color, at, step, meta = {}) {
    enterStep(step);
    if (step > throughStep) throw new PlanLimit(`plan limited at step ${throughStep}`);
    const res = b.tryAdd(part, color, {
      at, step, id: meta.id, note: meta.note ?? `${meta.label || part}@${step}`,
      ...(meta.allowFloat ? { allowFloat: true } : {}),
      ...(meta.pose !== undefined ? { pose: meta.pose } : {}),
    });
    const page = pageOf(step);
    const entry = {
      step, page: page.page, pagePng: page.png, pageSha256: page.sha256,
      part, color, label: meta.label ?? null, level: meta.level ?? 'FACT',
      source: meta.source ?? 'explicit integer at（基座 / 车外地面件）',
      requested: { at },
      attempts: [{ contract: { at }, ok: res.ok, code: res.error ?? null }],
      status: res.ok ? 'placed' : 'failed',
      ...(res.ok ? { actual: { id: res.part.id, at: [...res.part.at], rot: res.part.rot ?? 0, up: res.part.up ?? '+y', parent: null, engagedOnParent: null } } : {}),
    };
    trace.push(entry);
    if (!res.ok) throw new GenError('explicit-failed', res.message, entry);
    return res.part;
  }

  const E = {
    b, catalog: cat, baseCatalog: catalog, minifigCalibration, constraints,
    trace, knownIssues, failures: [], place, addExplicit, pageOf, stepIndex,
    // 按印刷步闸门（默认关闭；由 --stop-at-first-failed-step / --atomic-steps 打开）：
    finishSteps,      // 计划/阶段收尾时封口剩余步，必要时抛 StepGate
    rollbackFromStep, // atomicSteps：停点那一步整步回滚
    gate: { enabled: stopAtFirstFailedStep, atomic: atomicSteps, stopStep: () => stopStep, failedParts: () => stopFailedParts },
  };
  return E;
}

// ───────────────────────── 计划（按说明书步骤）─────────────────────────
/**
 * 布局约定（来自页面与目录几何，不含旧模型坐标）：
 *   · 车长 = x（0..12），车宽 = z（0..6），车头在 +x。
 *   · 28324 的四个角平台 = 前后轮拱区（x0..3 / x9..12 的两端）。
 *   · 座舱 = x4..8、z0..6；地板 0.5，横墙 2.5，前后低台 1.5。
 * 每个 part 的 contracts 顺序 = 「最贴近说明书接口」→「目录可实现的最接近替代」；
 * 每一级都必须仍是点名父件 + 显式接口 kind + 多点扣合。
 */
export function buildPlan(E) {
  try {
    const plan = buildPlanSteps(E);
    if (typeof E.finishSteps === 'function') E.finishSteps();
    return plan;
  } catch (e) {
    // 组件级 fixture 的「只建到第 N 步」哨兵：不是失败，按已建成部分返回。
    // 切片边界也要**先封口**再返回，否则「切片最后一步失败」会因为没有下一次请求推进前沿
    // 而被漏判（当前 place() 里 enterStep 先于 throughStep 判断，行为已正确；这里显式再封一次，
    // 让语义不依赖调用顺序，也让 finishSteps 抛出的 StepGate 走下面的统一分支）。
    if (e instanceof PlanLimit) {
      if (typeof E.finishSteps === 'function') {
        try { E.finishSteps(); } catch (gateErr) {
          if (!(gateErr instanceof StepGate)) throw gateErr;
          return closedByGate(E, gateErr);
        }
      }
      return { wheels: [], limited: true, throughStep: e.message };
    }
    // 按印刷步闸门：同样不是异常崩溃，而是「停点」——按已建成部分返回，停点信息进 gate。
    if (e instanceof StepGate) return closedByGate(E, e);
    throw e;
  }
}

/** 闸门停点统一收口：原子模式整步回滚，非原子模式保留停点步内已成功件。 */
function closedByGate(E, gateErr) {
  if (E.gate?.atomic) {
    const rb = E.rollbackFromStep(gateErr.step);
    return { wheels: [], gated: true, stopStep: gateErr.step, failedParts: gateErr.failedParts, rolledBack: rb };
  }
  return { wheels: [], gated: true, stopStep: gateErr.step, failedParts: gateErr.failedParts, rolledBack: null };
}

function buildPlanSteps(E) {
  const { place, addExplicit, b } = E;
  const must = (id) => {
    const p = b.getPart(id);
    if (!p) E.failures.push({ step: null, part: id, status: 'missing-parent', error: `计划引用的父件 ${id} 还没有落位（前一步失败或 id 改名）` });
    return p;
  };

  // 1) 底盘（唯一无父件的车体基座；整数 at [0,0,0]）
  addExplicit('28324', 15, [0, 0, 0], 1, {
    id: 'chassis', label: '底盘', level: 'FACT',
    source: 'p5 Step1 蓝框图例 1× 28324；整个模型唯一的显式车体坐标',
  });

  // 2) 两块深蓝 1×4 板：前后低台（x4..8 的 z0..1 / z5..6，顶 1.5）
  //    区域直接对应 p6 的「左右侧轨」：z=0 与 z=5 两条 1 格宽低台。
  place('3710', 272, 2, [{ parent: 'chassis', requireStudKinds: ['top'], minEngaged: 4, region: { x: [4, 8], z: [0, 1] } }],
    { id: 'railLow', label: '低台 1×4 板 1', level: 'FACT', source: 'p6 Step2 图例 2× 深蓝 1×4；BOM 深蓝 1×4 仅 3710（3 件）' });
  place('3710', 272, 2, [{ parent: 'chassis', requireStudKinds: ['top'], minEngaged: 4, region: { x: [4, 8], z: [5, 6] } }],
    { id: 'railHigh', label: '低台 1×4 板 2', level: 'FACT' });

  // 3) 红色 2×3 板 + 深蓝 1×2 板
  //    页证据（p7 Step3 左图、Step4 右图）：红 3021 在**轮销端**平台，红 52107 再压在其上；
  //    深蓝 1×2 贴在**另一侧端**（画面左下端翼板端头），与红板之间隔着整个座舱凹槽。
  //
  //    ⚠ 已知未解决偏差（2026-11 复核，**未修**）：官方 p7 页两块板的**板心距约 10 格**
  //    （红板自身 3 格长边 = 360.1 px → 120.0 px/格；两板 blob 心距 1194.0 px，
  //    按 x 向 120.0 / z 向 102.4 px/格分别换算 = 9.95 ~ 11.66 格），
  //    而本实现 redDeck 心 (10.5,3.0) 与 bluePlate 心 (9.0,2.5) 只隔 1.58 格，即两块板**相邻**。
  //    「两块板分居两端、相距约 10 格」是实测结论，量级远超判读误差；
  //    「深蓝板具体落在哪两格」在 p7 页不可唯一判定（该页相机方位与 p6 不同，单靠该页无法把
  //    像素位移唯一分解成 x/z 分量），故此处不臆改格位。
  //    另：把 3023b 挪到 x0..1（车头端）会让 Step 6 的 30414 在底盘上 0 候选（实跑 collision 136 /
  //    intrusion 13），而 p9 页又把 30414 画在车头端 —— 两页对车头端的占用存在冲突，
  //    必须先确定 30414 的真实座面（是否坐在 3023b 上、整体抬 1 片）才能定 3023b 的格位。
  place('3021', 4, 3, [{ parent: 'chassis', requireStudKinds: ['top'], minEngaged: 6, region: { x: [9, 12], z: [2, 4] } }],
    { id: 'redDeck', label: '红色 2×3 板', level: 'FACT', source: 'p7 Step3 左图：红板压在轮销端平台中央' });
  place('3023b', 272, 3, [{ parent: 'chassis', requireStudKinds: ['top'], minEngaged: 2, region: { x: [8, 9], z: [2, 4] }, rot: 90 }],
    { id: 'bluePlate', label: '深蓝 1×2 板', level: 'FACT', source: 'p7 Step3 左图：深蓝 1×2 在车身另一端（与红板分居两端）—— 本实现格位未定，见上方「已知未解决偏差」' });

  // 4) 红色四侧凸点砖：压在红色 3021 上（p7 Step4 右图：红砖正落在红板上，4 侧凸点朝外）
  place('52107', 4, 4, [{ parent: 'redDeck', requireStudKinds: ['top'], minEngaged: 2 }],
    { id: 'redKnob', label: '红色四凸点砖', level: 'FACT', source: 'p7 Step4：红色四侧凸点砖压在红 2×3 板上' });

  // 5) 方向盘台 + 带把手光板（座舱地板 0.5）
  //    p8 Step5：方向盘台在座舱地板偏车头一侧；黄色带孔斜框紧邻它前方（朝车尾）。
  //    两者都扣座舱地板（z2..4 那一排）——分别占 x4..5.5 与 x6..8 两段，避免互撞。
  place('73081', 14, 5, [{ parent: 'chassis', requireStudKinds: ['top'], minEngaged: 2, region: { x: [4, 5.5], z: [2, 4] } }],
    { id: 'steering', label: '黄色方向盘台', level: 'FACT', source: 'p8 Step5：方向盘台落座舱地板（车头一侧）' });
  // 2432 目录里只有 antistud、73081 也只有 antistud：两者互扣在目录口径下 0 候选（实跑证据）。
  // 页面 p8 Step5 的黄色带孔斜框压在方向盘台正前方——扣在座舱地板凸点上，属于「目录接口缺口」，
  // 因此**单独一条**契约（不再偷偷退档），并标 UNKNOWN 说明依据。
  place('2432', 14, 5, [{ parent: 'chassis', requireStudKinds: ['top'], minEngaged: 2, region: { x: [6, 8], z: [2, 4] } }],
    { id: 'steerGuard', label: '黄色 1×2 带把手光板', level: 'UNKNOWN', source: 'p8 Step5；2432↔73081 目录无凸点（实跑 0 候选）→ 扣座舱地板（knownIssue）' });

  // 6) 沙色 2×3 砖 + 浅灰 1×4 四侧凸点砖
  //    页面证据（p9 Step6 左图，300dpi 实读）：浅灰 1×4 四侧凸点砖**横放（长轴 ∥ 车宽 z）在
  //    车头端 x0..1 一列**，四颗侧凸点朝车头（-x，供 Step30/32 前保险杠 87609 竖贴）；
  //    沙色 2×3 紧贴它向车尾方向占 x1..4（6 颗顶凸点）。
  //    旧实现把 30414 放到 z1..2 的座舱内侧台阶（x4..8）是**方向/父接口错**：那里没有
  //    朝车头的侧凸点，且它与 22889 侧围底面受体争 z1..2 同一条带 → sideWall2 必然无解。
  //    本处的唯一依据是这一页（pid 见 constraints.steps[5].pageSha256），不引自任何旧模型。
  place('3002', 19, 6, [{ parent: 'chassis', requireStudKinds: ['top'], minEngaged: 6, region: { x: [1, 4], z: [2, 4] } }],
    { id: 'sandBrick', label: '沙色 2×3 砖', level: 'FACT', source: 'p9 Step6：沙色砖紧贴灰砖向车尾占 x1..4（6 凸点）' });
  // 30414 侧凸点朝 +z（局部）；rot=270 → 旋转后朝 -x（车头）。底盘 x0..1 段只有 2 颗顶凸点
  // （x0.5/1.5 × z2.5/3.5 的两对里，z1..5 区域实际可用 2 颗），故 minEngaged=2 是目录实测上限。
  place('30414', 71, 6, [{ parent: 'chassis', requireStudKinds: ['top'], minEngaged: 2, region: { x: [0, 1], z: [1, 5] }, rot: 270 }],
    { id: 'snotBrick', label: '浅灰 1×4 侧凸点砖', level: 'FACT', source: 'p9 Step6 左图：灰砖横放在车头端 x0..1，四侧凸点朝车头（前杠 87609 的竖直面接口）' });

  // 7) 蓝色 6×2 双倒斜砖 ×2：两块沿座舱两侧（长轴沿车长，凹槽朝内）
  place('22889', 1, 7, [
    { parent: 'chassis', requireStudKinds: ['top'], minEngaged: 4, region: { x: [2, 10], z: [4, 6] }, rot: 90 },
  ], { id: 'sideWall1', label: '侧围 6×2 倒斜 1', level: 'FACT', source: 'p9 Step7 图例 2×；凹槽朝座舱内侧' });
  place('22889', 1, 7, [
    { parent: 'chassis', requireStudKinds: ['top'], minEngaged: 4, region: { x: [2, 10], z: [0, 2] }, rot: 90 },
  ], { id: 'sideWall2', label: '侧围 6×2 倒斜 2', level: 'FACT' });

  // 8) 两块轮轴砖：底盘下方（2×2 缺口套底盘凸台；目录无 boss 连接器 → 用底盘底部受体倒扣）
  //    端点平台的下表面受体在 x≈0..2 / x≈10..12 两段（y=1.5）；座舱地板下表面在 x≈4..8（y=0.5）。
  //    轮轴必须落在端点平台下，才能把轮胎送到轮拱里，所以这里用 region 明确左/右。
  //
  //    ⚠ 已知未解决偏差（2026-11 复核）：两块轮轴砖**不等高**。实测 axleFront y0=-1.5（实体整体
  //    落在地面 y=0 以下）、axleRear y0=+0.5，差 2 片 = 0.8 格。
  //
  //    关于印刷图能证明什么：p10 是等轴测，屏幕 y 同时取决于 x、z 与高度，**不能**用「两砖屏幕
  //    下缘同线」推断「实体同高」（上一版注释正是这样写的，已作废）。仍可判的是模型侧事实：
  //    axleFront 的实体盒整体在 y<0，车会陷进地面。至于两轴是否严格等高，与
  //    constraints.focusChecks[axleHeight] 的结论一致 —— **UNKNOWN**（无正投影侧视图/底视图）。
  //
  //    根因已定位但**不能在本轮修**：28324 端点平台的底孔只有 2×2=4 格（catalog/parts.json 的
  //    antistudCells，ly 1.5 档：前端 (0,2)(0,3)(1,2)(1,3)、后端 (10,2)(10,3)(11,2)(11,3)）。
  //    把 minEngaged 从 2 提到 4 后，前端座面 [0,0.5,1] 确实存在（单件验证通过），但在完整模型里
  //    它被 Step 6 的 sandBrick（x1..4）与 snotBrick（x0..1）在 y2.5..5.5 的实体挡住 ——
  //    实测 3D 重叠（probe_axle4.mjs）：
  //      target 18892 @[0,0.5,1] extent x 0..2 y 0.5..3.5 z 1..5
  //      OVERLAP sandBrick 3002   x 1..4 y 2.5..5.5 z 2..4
  //      OVERLAP snotBrick 30414  x 0..1 y 2.5..5.5 z 1..5
  //    也就是说：**前端车体下方被 Step 6 的两件占满**，前轮轴在「贴端部平台下表面」的高度上
  //    无处可放。这不是轮轴砖自己的坐标能解决的问题，必须先判定 Step 6 两件是否真的坐在底盘顶面
  //    （若 30414 实际坐在 3023b 上，整体抬 1 片，前端下方就会空出来）。
  //    在 Step 6 座面确定之前，本处保持 minEngaged: 2 的旧口径，**不**用提高门槛把一件改成失败
  //    来「看起来修好了」。
  place('18892', 0, 8, [{ parent: 'chassis', under: true, requireStudKinds: ['top'], requireReceptorKinds: ['antistud'], minEngaged: 2, rot: 90, region: { x: [0, 3], z: [0, 6] }, bounds: WHEEL_BOUNDS }],
    { id: 'axleFront', label: '前轮轴砖', level: 'FACT', source: 'p10 Step8；两块 180° 相对 → rot 90 让销轴沿车宽（±z）。高度与 axleRear 不共面，见上方「已知未解决偏差」', bounds: WHEEL_BOUNDS });
  place('18892', 0, 8, [{ parent: 'chassis', under: true, requireStudKinds: ['top'], requireReceptorKinds: ['antistud'], minEngaged: 2, rot: 90, region: { x: [9, 12], z: [0, 6] }, bounds: WHEEL_BOUNDS }],
    { id: 'axleRear', label: '后轮轴砖', level: 'FACT', bounds: WHEEL_BOUNDS });

  // 9) 第二块红色 2×3 板：压在第一块四凸点砖顶面
  place('3021', 4, 9, [{ parent: 'redKnob', requireStudKinds: ['top'], minEngaged: 2 }],
    { id: 'redDeck2', label: '红色 2×3 板（第二块）', level: 'FACT' });

  // 10) 两块深灰薄壁护板：左右各一（各扣同一侧围的顶端凸点）
  for (const [i, wall] of [[1, 'sideWall1'], [2, 'sideWall2']]) {
    place('15207', 72, 10, [
      { parent: wall, requireStudKinds: ['top'], minEngaged: 4 },
      { parent: wall, requireStudKinds: ['top'], minEngaged: 2 },
    ], { id: `wallTop${i}`, label: `薄壁护板 ${i}`, level: 'FACT', source: 'p11 Step10：两块护板沿车长跨在左右侧围上缘' });
  }

  // 11/12) 两块 POLICE 1×4 砖（22889 无侧凸点 → 落到侧围顶面凸点，knownIssue）
  for (const [i, wall, step] of [[1, 'sideWall1', 11], [2, 'sideWall2', 12]]) {
    place('3010', 1, step, [
      { parent: wall, requireStudKinds: ['top'], minEngaged: 4 },
      { parent: wall, requireStudKinds: ['top'], minEngaged: 2 },
    ], { id: `police${i}`, label: `POLICE 1×4 砖 ${i}${i === 2 ? '（镜像）' : ''}`, level: 'INFERENCE', source: `p${step === 11 ? 12 : 13} Step${step} 贴纸 2；说明书画在侧外壁，目录 22889 无侧凸点` });
  }

  // 13) 两块蓝色 1×6 板：压在 POLICE 砖上沿（左右各一）
  for (const [i, police] of [[1, 'police1'], [2, 'police2']]) {
    place('3666', 1, 13, [
      { parent: police, requireStudKinds: ['top'], minEngaged: 4 },
      { parent: police, requireStudKinds: ['top'], minEngaged: 2 },
    ], { id: `roofRail${i}`, label: `1×6 车顶边梁 ${i}`, level: 'FACT' });
  }

  // 14) 四个白色轮拱：30414 的 4 个侧凸点 → 2 个；52107 的 2+2 侧凸点 → 2 个
  const archContracts = [
    { parent: 'snotBrick', requireStudKinds: ['side'], minEngaged: 2 },
    { parent: 'redKnob', requireStudKinds: ['side'], minEngaged: 2 },
    { parent: 'snotBrick', requireStudKinds: ['side'], minEngaged: 1 },
  ];
  for (let i = 0; i < 4; i++) {
    place('50745', 15, 14, archContracts, {
      id: `arch${i + 1}`, label: `轮拱 ${i + 1}`,
      level: i < 2 ? 'INFERENCE' : 'UNKNOWN',
      source: i < 2
        ? 'p15 Step14：4× 50745；30414 的 4 个侧凸点 → 每拱 2 点'
        : 'p15 Step14 其余两拱：说明书只说「扣在轮井外侧」；目录里 30414 仅 4 侧点 → 第三个起改扣 52107 的 2+2 侧凸点（knownIssue）',
    });
  }

  // 15) 深灰仪表台（85984 c72）
  place('85984', 72, 15, [{ parent: 'chassis', requireStudKinds: ['top'], minEngaged: 2, anchor: [4, null, 2], anchorRadius: 1.2 }],
    { id: 'dash', label: '仪表台', level: 'FACT', source: 'p15 Step15；印刷 NO.143' });

  // 16/17) 后保险杠：先垫两块 3023b，再压 87609（p16/p17 箭头同构）
  //    说明书把后杠挂在车尾竖直尾面；目录里 28324 后端没有可竖直挂 87609 的侧凸点，
  //    因此落位退到「后舱侧墙 / 底盘后段的多点扣合」，并在 trace 里逐条记 generic。
  const rearCarriers = ['sideWall1', 'sideWall2', 'redDeck', 'railHigh', 'chassis'];
  place('3023b', 15, 17, [
    { parent: 'chassis', requireStudKinds: ['top'], minEngaged: 2, region: { x: [3, 9], z: [4, 6] } },
    { parent: 'chassis', requireStudKinds: ['top'], minEngaged: 2 },
  ], { id: 'rearLift1', label: '后杠垫块 1', level: 'INFERENCE', source: 'p16 Step17 红箭头从下方顶入：先放垫块再压 87609', carriers: rearCarriers });
  place('3023b', 15, 17, [
    { parent: 'chassis', requireStudKinds: ['top'], minEngaged: 2, region: { x: [3, 9], z: [4, 6] } },
    { parent: 'chassis', requireStudKinds: ['top'], minEngaged: 2 },
  ], { id: 'rearLift2', label: '后杠垫块 2', level: 'INFERENCE', carriers: rearCarriers });
  place('87609', 15, 16, [
    { parents: ['rearLift1', 'rearLift2'], requireStudKinds: ['top'], minEngaged: 4 },
    { parents: ['rearLift1', 'rearLift2'], requireStudKinds: ['top'], minEngaged: 2 },
  ], { id: 'rearBumper', label: '白色 2×6 带 4 侧凸点板（后）', level: 'FACT', source: 'p16 Step16；4 侧凸点朝车后', carriers: rearCarriers });

  // 18) 透明红尾灯 ×2
  place('54200', 36, 18, [{ parent: 'rearBumper', requireStudKinds: ['top'], minEngaged: 1, anchor: [-2, null, 2], anchorRadius: 1.2 }],
    { id: 'tailL', label: '左尾灯', level: 'FACT', source: 'p17 Step18 图例 2× 54200 c36' });
  place('54200', 36, 18, [{ parent: 'rearBumper', requireStudKinds: ['top'], minEngaged: 1, anchor: [2, null, 2], anchorRadius: 1.2 }],
    { id: 'tailR', label: '右尾灯', level: 'FACT' });

  // 19) 白色 1×2 斜面 ×2（85984 c15）+ 浅灰圆端板 35480
  place('85984', 15, 19, [{ parent: 'rearBumper', requireStudKinds: ['top'], minEngaged: 2, anchor: [-1, null, 2], anchorRadius: 1.4 }],
    { id: 'tailHouseL', label: '白色 1×2 斜面（左）', level: 'INFERENCE', source: 'decisions.whitePlateIdentity：85984 c15 ×2（600dpi 斜面轮廓 + BOM 唯一余量）' });
  place('85984', 15, 19, [{ parent: 'rearBumper', requireStudKinds: ['top'], minEngaged: 2, anchor: [1, null, 2], anchorRadius: 1.4 }],
    { id: 'tailHouseR', label: '白色 1×2 斜面（右）', level: 'INFERENCE' });
  place('35480', 71, 19, [{ parent: 'rearBumper', requireStudKinds: ['top'], minEngaged: 2, anchor: [0, null, 2], anchorRadius: 1.2 }],
    { id: 'bumperHandle', label: '浅灰圆端双凸点板', level: 'FACT', source: 'p17 Step19 图例 1× 35480' });

  // 20) 车牌 2431 c15（贴纸 3）：贴在后杠**侧凸点**（4 点，竖直）
  place('2431', 15, 20, [
    { parent: 'rearBumper', requireStudKinds: ['side'], minEngaged: 4 },
    { parent: 'rearBumper', requireStudKinds: ['side'], minEngaged: 2 },
  ], { id: 'rearPlate', label: '白色 1×4 光板（PN60239 贴纸 3）', level: 'FACT', source: 'p18 Step20；长轴 ∥ 车宽、贴竖直尾面' });

  // 22) 蓝色 4×6 26° 斜板：座舱前缘。座舱地板的空闲凸点已不足以承 4×6（8 点），
  //     按 p19 的相邻关系，它压在沙色砖/侧凸点砖的顶面上（同为前排承力件）。
  const cowlCarriers = ['sandBrick', 'snotBrick', 'redKnob', 'railLow', 'chassis'];
  place('32059', 1, 22, [
    { parent: 'chassis', requireStudKinds: ['top'], minEngaged: 8 },
    { parent: 'sandBrick', requireStudKinds: ['top'], minEngaged: 6 },
    { parent: 'snotBrick', requireStudKinds: ['top'], minEngaged: 4 },
  ], { id: 'cowl', label: '蓝色 4×6 26° 斜板', level: 'INFERENCE', source: 'p19 Step22；座舱前缘（挡风玻璃基座）', carriers: cowlCarriers });

  // 23) 两块黑色跳线板 34103（压在挡风基座上，两块沿车宽并排）
  place('34103', 0, 23, [
    { parents: ['cowl', 'sandBrick', 'snotBrick'], requireStudKinds: ['top'], minEngaged: 2, anchor: [5, null, 1], anchorRadius: 2.0 },
    { parents: ['cowl', 'sandBrick', 'snotBrick'], requireStudKinds: ['top'], minEngaged: 2 },
  ], { id: 'jumperL', label: '黑色跳线板（左）', level: 'FACT', carriers: ['cowl', 'sandBrick', 'snotBrick'] });
  place('34103', 0, 23, [
    { parents: ['cowl', 'sandBrick', 'snotBrick'], requireStudKinds: ['top'], minEngaged: 2, anchor: [6, null, 1], anchorRadius: 2.0 },
    { parents: ['cowl', 'sandBrick', 'snotBrick'], requireStudKinds: ['top'], minEngaged: 2 },
  ], { id: 'jumperR', label: '黑色跳线板（右）', level: 'FACT', carriers: ['cowl', 'sandBrick', 'snotBrick'] });

  // 24) 左右翼板 + 两块 3023b（前保险杠翼板底座；左右成对，不可互换）
  const wingCarriers = ['cowl', 'sandBrick', 'snotBrick', 'railLow'];
  for (const [id, part, anchor, label] of [
    ['wingR', '43722a', [5, null, 0], '白色 2×3 右翼板'],
    ['wingL', '43723a', [5, null, 4], '白色 2×3 左翼板'],
  ]) {
    place(part, 15, 24, [
      { parents: ['cowl', 'sandBrick', 'snotBrick'], requireStudKinds: ['top'], minEngaged: 3, anchor, anchorRadius: 2.0 },
      { parents: ['cowl', 'sandBrick', 'snotBrick'], requireStudKinds: ['top'], minEngaged: 2 },
    ], { id, label, level: 'FACT', carriers: wingCarriers });
  }
  for (const [id, anchor] of [['wingBase1', [5, null, 2]], ['wingBase2', [6, null, 2]]]) {
    place('3023b', 15, 24, [
      { parents: ['cowl', 'sandBrick', 'snotBrick'], requireStudKinds: ['top'], minEngaged: 2, anchor, anchorRadius: 2.0 },
      { parents: ['cowl', 'sandBrick', 'snotBrick'], requireStudKinds: ['top'], minEngaged: 2 },
    ], { id, label: `翼板底座 1×2（${id}）`, level: 'FACT', carriers: wingCarriers });
  }

  // 25) 后窗：47456 + 3069b（2 凸点全扣）
  place('47456', 0, 25, [
    { parent: 'cowl', requireStudKinds: ['top'], minEngaged: 2, anchor: [5, null, 2], anchorRadius: 2.0 },
    { parents: ['cowl', 'sandBrick', 'snotBrick'], requireStudKinds: ['top'], minEngaged: 2 },
  ], { id: 'rearWindow', label: '黑色弧形斜面 2×3⅔', level: 'FACT', carriers: ['cowl', 'sandBrick', 'snotBrick'] });
  place('3069b', 43, 25, [{ parent: 'rearWindow', requireStudKinds: ['top'], minEngaged: 2 }],
    { id: 'rearGlass', label: '透明浅蓝 1×2 光板', level: 'FACT', source: 'p20 Step25 黄框两红箭头：必须同时吃住 47456 的 2 颗凸点' });

  // 26) 两块白色 18° 坡砖（60477 只有 1 颗顶凸点；轴向/单点接口在 IC 层仍按 ≥2 要求，
  //     因此这里显式声明「单点专件」例外：page 明确它靠 1 颗凸点 + 侧向贴合定位）
  for (const [id, anchor] of [['rearSlope1', [4, null, 1]], ['rearSlope2', [7, null, 1]]]) {
    place('60477', 15, 26, [
      { parents: ['cowl', 'sandBrick'], requireStudKinds: ['top'], minEngaged: 1, anchor, anchorRadius: 2.0 },
      { parents: ['cowl', 'sandBrick'], anyInterface: true, minEngaged: 1, anchor, anchorRadius: 2.5 },
    ], { id, label: `白色 18° 坡砖（${id}）`, level: 'UNKNOWN', source: 'p21 Step26；60477 目录只有 1 颗顶凸点（单点接口，knownIssue）', carriers: ['cowl', 'sandBrick'] });
  }

  // 28) 两块白色 1×8 光板（说明书写压 15207；15207 无凸点 → 退到 3666）
  place('4162', 15, 28, [
    { parent: 'roofRail1', requireStudKinds: ['top'], minEngaged: 4 },
    { parent: 'roofRail1', requireStudKinds: ['top'], minEngaged: 2 },
  ], { id: 'roofTile1', label: '1×8 车顶边板 1', level: 'INFERENCE', source: 'p22 Step28：说明书写压 15207；15207 目录无凸点（仅 4 底孔）→ 扣 3666（knownIssue）', carriers: ['roofRail1', 'wallTop1', 'wallTop2'] });
  place('4162', 15, 28, [
    { parent: 'wallTop1', requireStudKinds: ['top'], minEngaged: 2 },
    { parents: ['wallTop1', 'wallTop2', 'roofRail1'], anyInterface: true, minEngaged: 2 },
  ], { id: 'roofTile2', label: '1×8 车顶边板 2', level: 'INFERENCE', carriers: ['roofRail1', 'wallTop1', 'wallTop2'] });

  // 29) 挡风玻璃 + 深蓝 1×2 板
  place('3023b', 272, 29, [{ parent: 'jumperL', requireStudKinds: ['top'], minEngaged: 2 }], { id: 'windBase', label: '深蓝 1×2 板（挡风基座）', level: 'FACT' });
  place('57783', 43, 29, [{ parent: 'windBase', requireStudKinds: ['top'], minEngaged: 2 }], { id: 'windshield', label: '透明浅蓝 4×3×1⅓ 挡风玻璃', level: 'INFERENCE' });

  // 30/32–36) 前保险杠（与后杠同构；另 2 块 3023b 消解 BOM 差额）
  const frontCarriers = ['redDeck', 'railLow', 'bluePlate', 'chassis'];
  place('3023b', 15, 30, [
    { parent: 'chassis', requireStudKinds: ['top'], minEngaged: 2, region: { x: [3, 9], z: [0, 2] } },
    { parent: 'chassis', requireStudKinds: ['top'], minEngaged: 2 },
  ], { id: 'frontLift1', label: '前杠垫块 1', level: 'INFERENCE', source: 'decisions.frontBumperLift', carriers: frontCarriers });
  place('3023b', 15, 30, [
    { parent: 'chassis', requireStudKinds: ['top'], minEngaged: 2, region: { x: [3, 9], z: [0, 2] } },
    { parent: 'chassis', requireStudKinds: ['top'], minEngaged: 2 },
  ], { id: 'frontLift2', label: '前杠垫块 2', level: 'INFERENCE', carriers: frontCarriers });
  place('87609', 15, 30, [
    { parents: ['frontLift1', 'frontLift2'], requireStudKinds: ['top'], minEngaged: 4 },
    { parents: ['frontLift1', 'frontLift2'], requireStudKinds: ['top'], minEngaged: 2 },
  ], { id: 'frontBumper', label: '白色 2×6 带 4 侧凸点板（前）', level: 'FACT', carriers: frontCarriers });
  place('3710', 272, 32, [{ parent: 'frontBumper', requireStudKinds: ['top'], minEngaged: 4 }], { id: 'frontRail', label: '深蓝 1×4 板（前杠顶面）', level: 'FACT' });
  place('54200', 15, 33, [{ parent: 'frontRail', requireStudKinds: ['top'], minEngaged: 1, anchor: [0, null, 2], anchorRadius: 1.2 }], { id: 'lampWL', label: '白色斜坡（左）', level: 'FACT' });
  place('54200', 47, 33, [{ parent: 'frontRail', requireStudKinds: ['top'], minEngaged: 1, anchor: [0, null, 2], anchorRadius: 1.2 }], { id: 'lampTL', label: '透明斜坡（左）', level: 'FACT' });
  place('54200', 15, 33, [{ parent: 'frontRail', requireStudKinds: ['top'], minEngaged: 1, anchor: [4, null, 2], anchorRadius: 1.2 }], { id: 'lampWR', label: '白色斜坡（右）', level: 'FACT' });
  place('54200', 47, 33, [{ parent: 'frontRail', requireStudKinds: ['top'], minEngaged: 1, anchor: [4, null, 2], anchorRadius: 1.2 }], { id: 'lampTR', label: '透明斜坡（右）', level: 'FACT' });
  place('3020', 71, 34, [
    { parent: 'frontBumper', requireStudKinds: ['side'], minEngaged: 4 },
    { parent: 'frontBumper', requireStudKinds: ['side'], minEngaged: 2 },
  ], { id: 'frontFace', label: '浅灰 2×4 板（前脸竖直面）', level: 'INFERENCE', source: 'p25 Step34；说明书写 3020 压前杠总成，目录里只有 87609 的 4 侧凸点可竖直挂装' });
  place('3023b', 272, 35, [{ parent: 'frontFace', requireStudKinds: ['top'], minEngaged: 2 }], { id: 'nosePlate', label: '深蓝 1×2 板（前脸）', level: 'FACT' });
  place('98138', 33, 35, [{ parent: 'frontFace', requireStudKinds: ['top'], minEngaged: 1, anchor: [0, null, 2], anchorRadius: 1.2 }], { id: 'headlampL', label: '透明蓝圆头灯（左）', level: 'FACT' });
  place('98138', 33, 35, [{ parent: 'frontFace', requireStudKinds: ['top'], minEngaged: 1, anchor: [3, null, 2], anchorRadius: 1.2 }], { id: 'headlampR', label: '透明蓝圆头灯（右）', level: 'FACT' });
  place('2412a', 0, 36, [{ parent: 'frontFace', requireStudKinds: ['top'], minEngaged: 2 }], { id: 'grille', label: '黑色 1×2 散热格栅', level: 'FACT' });
  place('93273', 15, 36, [{ parent: 'frontFace', requireStudKinds: ['top'], minEngaged: 2 }], { id: 'noseBow', label: '白色双弧 1×4 坡板', level: 'FACT' });

  // 39) 引擎盖 93606（贴纸 1）
  place('93606', 15, 39, [
    { parent: 'frontBumper', requireStudKinds: ['top'], minEngaged: 4 },
    { parent: 'frontBumper', requireStudKinds: ['top'], minEngaged: 2 },
  ], { id: 'hood', label: '白色弧形 4×2 砖（引擎盖）', level: 'FACT' });

  // 40) 蓝色 2×2 L 形转角板 ×2
  place('2420', 1, 40, [{ parent: 'chassis', requireStudKinds: ['top'], minEngaged: 2, anchor: [8, null, 0], anchorRadius: 1.2 }], { id: 'cornerL', label: '蓝色 L 形转角板（左）', level: 'FACT' });
  place('2420', 1, 40, [{ parent: 'chassis', requireStudKinds: ['top'], minEngaged: 2, anchor: [8, null, 5], anchorRadius: 1.2 }], { id: 'cornerR', label: '蓝色 L 形转角板（右）', level: 'FACT' });

  // 41) 白色 2×2 90° 切角光板 ×2
  place('27263', 15, 41, [{ parent: 'cornerL', requireStudKinds: ['top'], minEngaged: 2 }], { id: 'cornerCapL', label: '白色切角光板（左）', level: 'FACT' });
  place('27263', 15, 41, [{ parent: 'cornerR', requireStudKinds: ['top'], minEngaged: 2 }], { id: 'cornerCapR', label: '白色切角光板（右）', level: 'FACT' });

  // 42) 29119/29120：说明书写扣 27263（两者都只有底孔，目录不可实现）→ 退到 2420 剩余顶面凸点
  const bowContracts = (a, bAnchor) => ([
    { parent: a, requireStudKinds: ['top'], minEngaged: 1, anchor: bAnchor, anchorRadius: 1.4 },
    { parent: a === 'cornerL' ? 'cornerR' : 'cornerL', requireStudKinds: ['top'], minEngaged: 1, anchor: bAnchor, anchorRadius: 2.5 },
  ]);
  place('29119', 15, 42, bowContracts('cornerL', [8, null, 1]), { id: 'bowL1', label: '白色右切角弧面斜坡 1', level: 'UNKNOWN', source: 'p31 Step42；27263 无凸点 → 改扣 2420 剩余凸点（1 点，knownIssue）' });
  place('29119', 15, 42, bowContracts('cornerL', [8, null, 1]), { id: 'bowL2', label: '白色右切角弧面斜坡 2', level: 'UNKNOWN' });
  place('29120', 15, 42, bowContracts('cornerR', [8, null, 4]), { id: 'bowR1', label: '白色左切角弧面斜坡 1', level: 'UNKNOWN' });
  place('29120', 15, 42, bowContracts('cornerR', [8, null, 4]), { id: 'bowR2', label: '白色左切角弧面斜坡 2', level: 'UNKNOWN' });

  // 43) 车顶 98281：压在后舱上沿（可拆展示件，不写 mechanisms）
  place('98281', 15, 43, [
    { parents: ['rearSlope1', 'rearSlope2'], requireStudKinds: ['top'], minEngaged: 1 },
    { parents: ['cowl', 'roofTile1', 'roofTile2'], requireStudKinds: ['top'], minEngaged: 4 },
    { parents: ['cowl', 'roofTile1', 'roofTile2', 'rearBumper'], anyInterface: true, minEngaged: 2 },
  ], { id: 'roof', label: '白色 4×6 四弧车顶', level: 'FACT', source: 'p31 Step43；p33 掀顶 → 普通堆叠件，不写 mechanisms', carriers: ['cowl', 'roofTile1', 'roofTile2', 'rearBumper', 'snotBrick'] });

  // 44) 透明蓝警灯条 2431 c33
  place('2431', 33, 44, [{ parent: 'roof', requireStudKinds: ['top'], minEngaged: 2 }], { id: 'lightbar', label: '透明蓝 1×4 光板（警灯条）', level: 'FACT', carriers: ['roof'] });

  // 45) 四个轮辋 + 四条轮胎：逐销套装（轮辋 axle ↔ 轮销；轮胎 tyre ↔ 轮辋 rim）
  const wheels = [];
  for (const [axleName, tag] of [['axleFront', 'F'], ['axleRear', 'R']]) {
    const axle = must(axleName);
    if (!axle) continue;
    const pins = partConnectors(axle, E.catalog.parts['18892']).studs.filter((s) => s.kind === 'pin');
    if (pins.length !== 2) { E.failures.push({ part: axleName, status: 'pin-count', error: `${axleName} 的 pin 数 ${pins.length} ≠ 2` }); continue; }
    for (const pin of pins) {
      const rimId = `rim${tag}${pin.index}`;
      const tyreId = `tyre${tag}${pin.index}`;
      place('11208', 71, 45, [{
        parent: axleName, requireStudKinds: ['pin'], requireReceptorKinds: ['axle'], minEngaged: 1,
        anchor: [pin.pos[0], null, pin.pos[2]], anchorRadius: 0.8, bounds: WHEEL_BOUNDS,
      }], { id: rimId, label: `轮辋 ${rimId}`, level: 'FACT', source: 'p32 Step45 图例 4×/4×', bounds: WHEEL_BOUNDS });
      place('11209', 0, 45, [{ parent: rimId, requireStudKinds: ['rim'], requireReceptorKinds: ['tyre'], minEngaged: 1, bounds: WHEEL_BOUNDS }],
        { id: tyreId, label: `轮胎 ${tyreId}`, level: 'FACT', bounds: WHEEL_BOUNDS });
      wheels.push({ id: rimId, tyreId });
    }
  }
  return { wheels };
}

// ───────────────────────── 人仔入舱 + 路锥 ─────────────────────────
export const MINIFIG_IDS = Object.freeze(['minifig', 'minifigTorso', 'minifigHead', 'minifigHat']);

/**
 * 人仔入舱：先用 contact-solver 在**真实座舱**（车顶必须在 obstacles 里）找搁置候选，
 * 再按目录真实榫位补齐上身/头/帽，最后用 partBoxes 复核
 * 「足迹 ⊆ 车顶足迹」且「链顶 ≤ 车顶底面」。
 * 找不到候选 → { ok:false }，**不**把人仔摆到车外充数。
 */
export function placeMinifig(E, { roofId = 'roof' } = {}) {
  const { b, catalog } = E;
  const roof = b.getPart(roofId);
  if (!roof) {
    return {
      ok: false, code: 'roof-missing',
      error: `车顶 ${roofId} 未落位，无法证明人仔在舱内（这是前置缺失，不是「人仔已入舱」）`,
      measured: { roofPresent: false, roofId, candidates: 0, bearings: 0 },
    };
  }
  const roofBoxes = partBoxes(roof, catalog.parts[roof.part]);
  if (!roofBoxes.length) {
    return { ok: false, code: 'roof-no-boxes', error: '车顶无实体盒', measured: { roofPresent: true, roofId, boxes: 0, candidates: 0, bearings: 0 } };
  }
  const containment = {
    x: [Math.min(...roofBoxes.map((q) => q.x0)), Math.max(...roofBoxes.map((q) => q.x1))],
    z: [Math.min(...roofBoxes.map((q) => q.z0)), Math.max(...roofBoxes.map((q) => q.z1))],
  };
  const def = (n) => catalog.parts[n];
  const boxesFor = (part, pose, at, rot) => partBoxes({ id: 'probe', part, at, rot, pose }, def(part));
  const connectorsFor = (part, pose, at, rot) => partConnectors({ id: 'probe', part, at, rot, pose }, def(part));
  const model0 = b.model();
  const memberIds = new Set(MINIFIG_IDS);
  // 车顶底面 = 座舱天花。任何**高于这条线**的顶面都不是座舱内的承重面：
  // 旧实现把 roof 的顶面（9.5 片）也当 bearing，求解器于是把人仔放到车顶**上面**
  // （实测 minifig at y=10.125，然后被 minifig-through-roof 拦下）。
  // 车顶自身是障碍（ceiling），不能同时当座子。
  const roofUnder = Math.min(...roofBoxes.map((q) => q.y0));

  const bearings = [];
  for (const p of model0.parts) {
    if (memberIds.has(p.id)) continue;
    if (p.id === roofId) continue;                 // 车顶是天花，不是座面
    const bx = partBoxes(p, def(p.part));
    if (!bx.length) continue;
    const conn = partConnectors(p, def(p.part));
    for (const q of bx) {
      // 只接受座舱内的承重面：顶面必须严格低于车顶底面
      if (q.y1 > roofUnder - 1e-6) continue;
      const inside = q.x0 < containment.x[1] && q.x1 > containment.x[0] && q.z0 < containment.z[1] && q.z1 > containment.z[0];
      if (inside && q.y1 > 0.1) bearings.push({ id: p.id, top: q.y1, boxes: bx, def: def(p.part), conn });
    }
  }
  const obstacles = model0.parts
    .filter((p) => !memberIds.has(p.id))
    .map((p) => ({ id: p.id, boxes: partBoxes(p, def(p.part)), def: def(p.part), conn: partConnectors(p, def(p.part)) }));

  // 组件：坐姿腿 + 上身 + 头 + 帽。
  // offset **不再手写**：由 E.minifigCalibration.offsets 给出，全部是官方 DAT 面的精确差：
  //   torso = 髋榫基面(5.000) − 躯干壳底(0.860) = 4.140
  //   head  = 4.140 + 躯干肩平面(4.860) − 头颈孔(0) = 9.000
  //   hat   = 9.000 + 头顶凸点基面(3.000) − 帽底开口面(0) = 12.000
  // 旧实现写死 +6/+12/+15，那是「目录 ly=6 / 全身高 3 片」的旧约定，会让躯干壳底与胯顶面
  // 之间留 1.86 片空隙 —— 网格上有缝、碰撞盒却「扣上了」。
  // 帽没有承榫管（11303 DAT 只有帽冠顶部附件插孔），因此 k-head→k-hat 是
  // 「头顶 top 凸点 ↔ 帽底 antistud」摩擦配合，不是 minifig peg↔socket。
  const OFF = E.minifigCalibration?.offsets || { torso: 6, head: 12, hat: 15 };
  if (E.minifigCalibration) {
    // knownIssues 是 E 上的共享数组（makeEngine 创建；测试自建 E 时可能没有 → 补一个）。
    const issues = Array.isArray(E.knownIssues) ? E.knownIssues : (E.knownIssues = []);
    issues.push({
      id: 'minifigDatCalibration', level: 'FACT',
      resolved: E.minifigCalibration.residuals.every((r) => !r.rounded),
      note: `人仔链连接原点按官方 .dat 量测校准（未取整）：髋榫基面 ${E.minifigCalibration.derived.hipStudBasePlates} 片、`
        + `躯干壳底 ${E.minifigCalibration.derived.torsoShellBottomPlates} 片、肩平面 ${E.minifigCalibration.derived.torsoShoulderPlates} 片、`
        + `头顶凸点基面 ${E.minifigCalibration.derived.headStudBasePlates} 片；`
        + `offset torso/head/hat = ${OFF.torso}/${OFF.head}/${OFF.hat}；rounding=${E.minifigCalibration.rounding}；`
        + `residuals=${JSON.stringify(E.minifigCalibration.residuals)}`,
      diff: E.minifigCalibration.diff,
      boxDiff: E.minifigCalibration.boxDiff,
      proxies: E.minifigCalibration.proxies,
      residuals: E.minifigCalibration.residuals,
      rounding: E.minifigCalibration.rounding,
      assumptions: E.minifigCalibration.assumptions,
      sources: E.minifigCalibration.sources,
    });
  }
  const COMPONENT = {
    id: 'minifig-seated-chain',
    members: [
      { key: 'k-hips', part: '73200', pose: 'seated-v1', poseRequired: true, offset: [0, 0, 0] },
      { key: 'k-torso', part: '76382', offset: [0, OFF.torso, 0] },
      { key: 'k-head', part: '3626b', offset: [1, OFF.head, 1] },
      { key: 'k-hat', part: '11303', offset: [1, OFF.hat, 1] },
    ],
    links: [['k-hips', 'k-torso'], ['k-torso', 'k-head'], ['k-head', 'k-hat']],
  };
  const probe = buildComponentProbe(COMPONENT, { boxesFor, connectorsFor, defFor: def });
  let result = null, err = null;
  try {
    result = solveRestContacts({
      component: COMPONENT, boxesFor, connectorsFor, defFor: def, partsConnected,
      bearings, obstacles, containment,
      clearance: { roofIds: [roofId] },
      studIntrusionFindings,
      opts: { rots: [0, 90, 180, 270], step: 0.25 },
    });
  } catch (e) { err = e.message; }
  const measured = {
    containment,
    roofUnderside: Math.min(...roofBoxes.map((q) => q.y0)),
    bearings: bearings.length,
    candidates: result ? result.candidates.length : 0,
    rejected: result ? result.rejected : null,
    chainTopOffset: probe.topOffsetAt([0, 0, 0], 0),
    fatal: result ? (result.config?.fatal ?? null) : null,
    error: err,
  };
  if (!result || !result.candidates.length) {
    return {
      ok: false,
      code: err ? 'minifig-solver-error' : 'minifig-no-rest-candidate',
      error: err || `关闭车顶下几何可行候选为 0（承重面 ${bearings.length} 个，链顶偏移 ${measured.chainTopOffset} 片，车顶底面 ${measured.roofUnderside} 片）`,
      measured,
    };
  }
  const plan = serializeRestSupportPlan(result.candidates, { idPrefix: 'seat', minContact: 0.25 });
  if (!plan.restSupports.length) {
    return { ok: false, code: 'minifig-not-serializable', error: '候选存在，但没有一个满足可序列化阈值（minContact 0.25）', measured, plan };
  }
  const decl = plan.restSupports[0];
  const cand = result.candidates.find((c) => c.bearing === decl.on) || result.candidates[0];
  // 候选人 at 是**组件**原点；hips 成员的组件内 offset=[0,0,0] → at 就是 hips 的 at。
  // rot 必须一起带上：求解器按 rot 算的盒/触面，落位若用 rot=0 会得到另一套几何。
  const hips = b.tryAdd('73200', 272, {
    at: [cand.at[0], cand.at[1], cand.at[2]],
    rot: cand.rot ?? 0,
    pose: 'seated-v1',
    allowFloat: true,
    step: 46,
    id: 'minifig',
    note: `restSupports ${decl.id ?? 'seat'}：${decl.part} on ${decl.on}（planeY ${decl.contact.planeY}）`,
  });
  const hipsEntry = {
    step: 46, page: 33, pagePng: 'page-33.png',
    pageSha256: (E.constraints.focusChecks?.find?.((f) => f.id === 'minifigInsertion')?.pageSha256s || [null])[0],
    part: '73200', color: 272, label: '人仔下肢（坐姿，重力搁置）', level: 'INFERENCE',
    source: `rest-supports 反解：bearing ${decl.on}，contact plane ${decl.contact.planeY}，patch ${JSON.stringify(decl.contact.patch)}；at 为求解器输出（非手算小数）`,
    requested: { restSupports: { part: decl.part, on: decl.on, face: '+y', contact: decl.contact }, rot: cand.rot ?? 0, pose: 'seated-v1' },
    attempts: [{ ok: hips.ok, code: hips.error ?? null, error: hips.ok ? null : hips.message }],
    status: hips.ok ? 'placed' : 'failed',
    ...(hips.ok ? { actual: { id: hips.part.id, at: [...hips.part.at], rot: hips.part.rot ?? 0, up: hips.part.up ?? '+y', parent: null, engagedOnParent: null } } : {}),
  };
  E.trace.push(hipsEntry);
  if (!hips.ok) return { ok: false, code: 'minifig-hips-failed', error: hips.message, measured, plan };
  E.restSupports = [decl];
  const chain = [];
  // 链内三跳的接口来源（全部来自官方 DAT / 目录 connector 表，不手写）：
  //   ① 76382 ← 73200：髋榫(peg, ly 5.000) ↔ 躯干壳底插孔(socket, ly 0.860)
  //   ② 3626b ← 76382：躯干颈柱(peg, ly 4.860) ↔ 头颈孔(socket, ly 0)
  //   ③ 11303 ← 3626b：头顶凸点(top, ly 3.000) ↔ 帽底反凸点(antistud, ly 0)
  // ③ 不是 minifig peg↔socket：11303 的 DAT 里帽底没有承榫管，只有帽冠顶部附件插孔；
  // 目录旧值 minifig.sockets=[[-0.5,0,-0.5]] 是凭空写的，本校准已删除。
  // 三跳都必须给 mount：躯干 at=4.14 是非整数层，validate 用 mount 表示
  // 「与父件的真实扣合」，并会复核 adj 里确有这条边（伪造即 mount-disconnected）。
  const steps = [['76382', 212, 'minifigTorso', 'minifig', ['minifig'], ['minifig'], 47],
    ['3626b', 14, 'minifigHead', 'minifigTorso', ['minifig'], ['minifig'], 48],
    ['11303', 272, 'minifigHat', 'minifigHead', ['top'], ['antistud'], 49]];
  for (const [part, color, id, parent, sk, rk, step] of steps) {
    const r = b.tryAdd(part, color, {
      on: parent, requireStudKinds: sk, requireReceptorKinds: rk, minEngagedConnectors: 1,
      mount: parent, step, id, note: `minifig chain @step${step}`,
    });
    E.trace.push({
      step, page: 33, pagePng: 'page-33.png', pageSha256: (E.constraints.focusChecks?.find?.((f) => f.id === 'minifigInsertion')?.pageSha256s || [null])[0],
      part, color, label: id, level: 'INFERENCE',
      source: id === 'minifigHat'
        ? 'p33 终页：掀顶 → 从上方放入 → 合顶；帽↔头 = 头顶凸点(top) ↔ 帽底反凸点(antistud)，11303 无承榫管'
        : 'p33 终页：掀顶 → 从上方放入 → 合顶；链内榫位由校准后的目录 partConnectors 决定（未取整）',
      requested: { parents: [parent], requireStudKinds: sk, requireReceptorKinds: rk, minEngaged: 1 },
      attempts: [{ ok: r.ok, code: r.error ?? null, error: r.ok ? null : r.message }],
      status: r.ok ? 'placed' : 'failed',
      ...(r.ok ? { actual: { id: r.part.id, at: [...r.part.at], rot: r.part.rot ?? 0, up: r.part.up ?? '+y', parent, engagedOnParent: 1 } } : {}),
      calibration: E.minifigCalibration ? {
        rounding: E.minifigCalibration.rounding,
        residuals: E.minifigCalibration.residuals,
        assumptions: E.minifigCalibration.assumptions,
      } : null,
    });
    if (!r.ok) return { ok: false, code: 'minifig-chain-failed', error: r.message, measured, plan, chain };
    chain.push(id);
  }
  const modelNow = (() => {
    const m = b.model();
    m.restSupports = E.restSupports;
    return m;
  })();
  // 必须用**校准后的目录**（E.catalog）复核：用基础目录会把躯干盒当成从 y0 起，
  // 于是同一份几何在「求解用校准、验收用旧口径」之间分叉。
  const mic = minifigInCabin(modelNow, E.catalog);
  return {
    ok: mic.ok,
    code: mic.ok ? null : mic.code,
    error: mic.ok ? null : `人仔足迹/高度门未通过：${JSON.stringify(mic)}`,
    measured: { ...measured, ...mic },
    plan,
    declaration: decl,
    ids: MINIFIG_IDS,
    hips: hips.part.id,
  };
}

/** 人仔链足迹在车顶范围内，并逐实体盒核对局部净空（不把低边框当作整片天花）。 */
export function minifigInCabin(model, catalog, { roofId = 'roof', ids = MINIFIG_IDS } = {}) {
  const byId = new Map((model.parts || []).map((p) => [p.id, p]));
  const roof = byId.get(roofId);
  if (!roof) return { ok: false, code: 'roof-missing' };
  const roofBoxes = partBoxes(roof, catalog.parts[roof.part]);
  if (!roofBoxes.length) return { ok: false, code: 'roof-no-boxes' };
  const chain = ids.map((id) => byId.get(id)).filter(Boolean);
  if (chain.length !== ids.length) return { ok: false, code: 'chain-missing', missing: ids.filter((id) => !byId.has(id)) };
  const foot = [];
  for (const p of chain) for (const q of partBoxes(p, catalog.parts[p.part])) foot.push(q);
  const box = {
    x: [Math.min(...foot.map((q) => q.x0)), Math.max(...foot.map((q) => q.x1))],
    z: [Math.min(...foot.map((q) => q.z0)), Math.max(...foot.map((q) => q.z1))],
  };
  const top = Math.max(...foot.map((q) => q.y1));
  const cabin = {
    x: [Math.min(...roofBoxes.map((q) => q.x0)), Math.max(...roofBoxes.map((q) => q.x1))],
    z: [Math.min(...roofBoxes.map((q) => q.z0)), Math.max(...roofBoxes.map((q) => q.z1))],
  };
  const roofUnder = Math.min(...roofBoxes.map((q) => q.y0));
  const inside = box.x[0] >= cabin.x[0] - 0.01 && box.x[1] <= cabin.x[1] + 0.01
    && box.z[0] >= cabin.z[0] - 0.01 && box.z[1] <= cabin.z[1] + 0.01;
  // A curved roof has low side rails and a higher central underside. Compare
  // each member box only with roof material above its own XZ projection.
  // This also rejects figures resting above the roof, even without overlap.
  let roofClearance = Infinity;
  for (const q of foot) for (const r of roofBoxes) {
    const ox = Math.min(q.x1, r.x1) - Math.max(q.x0, r.x0);
    const oz = Math.min(q.z1, r.z1) - Math.max(q.z0, r.z0);
    if (ox > 1e-7 && oz > 1e-7) roofClearance = Math.min(roofClearance, r.y0 - q.y1);
  }
  const underRoof = Number.isFinite(roofClearance) && roofClearance >= -0.01;
  return {
    ok: inside && underRoof,
    code: inside && underRoof ? null : (!inside ? 'minifig-outside-cabin' : 'minifig-through-roof'),
    box, cabin, top, roofUnder, roofClearance: Number.isFinite(roofClearance) ? roofClearance : null,
  };
}

/** 路锥：可独立摆放（不要求在车内），底座落 y=0 地面、锥体扣底座。 */
export function placeCones(E) {
  const { b, catalog } = E;
  const out = [];
  for (let i = 0; i < 2; i++) {
    const base = b.tryAdd('4740', 72, {
      at: [13 + i * 2, 0, 0], step: 50, id: `coneBase${i + 1}`,
      note: '路锥可独立：底座落车外地面 y=0（整数），不参与车体结构',
      accessory: true,
    });
    if (!base.ok) return { ok: false, code: 'cone-base-failed', error: base.message };
    const cone = b.tryAdd('59900', 25, {
      on: base.part.id, requireStudKinds: ['top'], requireReceptorKinds: ['antistud'],
      minEngagedConnectors: 1, step: 51, id: `cone${i + 1}`, accessory: true,
    });
    if (!cone.ok) return { ok: false, code: 'cone-failed', error: cone.message };
    // 锥体也是配件（与底座同属「车外道具」；两者是两块独立零件，已在上方 accessory:true）
    for (const [p, obj] of [['4740', base.part], ['59900', cone.part]]) {
      E.trace.push({
        step: p === '4740' ? 50 : 51, page: 4, pagePng: 'page-04.png',
        pageSha256: null, part: p, color: p === '4740' ? 72 : 25,
        label: obj.id, level: 'FACT', source: 'p4 预备页：路锥 2x（59900×2 + 4740×2），车外独立',
        requested: p === '4740' ? { at: obj.at } : { parents: [base.part.id], requireStudKinds: ['top'], requireReceptorKinds: ['antistud'], minEngaged: 1 },
        attempts: [{ ok: true }], status: 'placed',
        actual: { id: obj.id, at: [...obj.at], rot: obj.rot ?? 0, up: obj.up ?? '+y', parent: p === '4740' ? null : base.part.id, engagedOnParent: p === '4740' ? null : 1 },
      });
    }
    out.push({ base: base.part.id, cone: cone.part.id });
  }
  return { ok: true, cones: out };
}

// ───────────────────────── 自检 ─────────────────────────
export function modelPartCounts(model) {
  const m = new Map();
  for (const p of model.parts || []) m.set(`${p.part}|${p.color}`, (m.get(`${p.part}|${p.color}`) || 0) + 1);
  return m;
}

export function reconcileAgainstBom(model, bom) {
  const want = bomCounts(bom), got = modelPartCounts(model);
  const missing = [], extra = [];
  for (const k of new Set([...want.keys(), ...got.keys()])) {
    const a = got.get(k) || 0, b = want.get(k) || 0;
    if (a < b) missing.push({ key: k, expected: b, actual: a, short: b - a });
    if (a > b) extra.push({ key: k, expected: b, actual: a, over: a - b });
  }
  return {
    pass: missing.length === 0 && extra.length === 0,
    expectedInstances: [...want.values()].reduce((x, y) => x + y, 0),
    modelInstances: (model.parts || []).length,
    missing, extra,
  };
}

/** 四轮共面（真实圆柱接地口径）。缺 wheel 件时如实报 executed=false。 */
export function wheelAudit(model, catalog) {
  const wheels = [], nonWheel = [];
  for (const p of model.parts || []) {
    const def = catalog.parts[p.part];
    if (!def) continue;
    (def.wheel ? wheels : nonWheel).push({ p, def });
  }
  if (!wheels.length) return { executed: false, reason: '模型里没有带 wheel 字段的零件' };
  let chassisY = Infinity;
  for (const { p, def } of nonWheel) for (const q of partBoxes(p, def)) chassisY = Math.min(chassisY, q.y0);
  if (!Number.isFinite(chassisY)) chassisY = null;
  const f = wheelGroundFindings(wheels.map((w) => ({ p: w.p, def: w.def })), chassisY, { wheelCylinder, PLATE });
  return {
    executed: true,
    wheelPlane: f.wheelPlane, chassisY: f.chassisY, groundY: f.groundY,
    coplanar: f.coplanar, spread: f.maxSpread, chassisDrags: f.chassisDrags,
    grounded: f.groundedIds, floating: f.floatingIds, below: f.belowIds,
    nested: f.nested.map((n) => ({ id: n.id, nestedIn: n.nestedIn ?? null })),
    findings: f.findings,
  };
}

// ───────────────────────── 主流程 ─────────────────────────
/**
 * @param {object} opts
 * @param {string} opts.constraintsPath  说明书约束 JSON
 * @param {string} opts.outPath          模型落盘路径
 * @param {string} opts.tracePath        build-trace 落盘路径
 * @param {object} opts.catalog          目录（会被人仔校准复制，不改原对象）
 * @param {object} opts.bom              官方 BOM
 * @param {number} [opts.throughStep]    只建到第 N 印刷步（对齐 CLI --through-step）
 * @param {boolean} [opts.stopAtFirstFailedStep] 按印刷步停在首次失败（同一步多件先全部尝试）
 * @param {boolean} [opts.atomicSteps]   停点那一步整步回滚（同一步多件原子处理）
 */
export function generateModel({
  constraintsPath, outPath, tracePath, catalog, bom, log = () => {},
  throughStep = Infinity, stopAtFirstFailedStep = false, atomicSteps = false,
} = {}) {
  const constraints = readJson(constraintsPath);
  const decisions = resolveBomDecisions(constraints, bom);
  const E = makeEngine({ catalog, constraints, throughStep, stopAtFirstFailedStep, atomicSteps });
  const report = {
    ok: false,
    stage: 'start',
    parts: 0,
    steps: 0,
    phases: [],
    decisions: decisions.decisions,
    bomDiff: decisions.diff,
    knownIssues: [],
    blockers: [],
    fallbacks: [],
    gate: { stopAtFirstFailedStep: Boolean(stopAtFirstFailedStep), atomicSteps: Boolean(atomicSteps), stopped: false, stopStep: null, failedParts: [], rolledBack: null },
    stepReconciliation: null,
  };
  const mark = (phase, extra = {}) => {
    report.stage = phase;
    report.phases.push({ phase, ...extra });
    log(`[phase] ${phase}`);
  };

  try {
    mark('plan');
    const plan = buildPlan(E);
    if (plan?.gated) {
      // 按印刷步停在首次失败：停点、该步失败件、回滚结果全部进报告（不沉默）。
      report.gate.stopped = true;
      report.gate.stopStep = plan.stopStep ?? null;
      report.gate.failedParts = plan.failedParts ?? [];
      report.gate.rolledBack = plan.rolledBack ?? null;
      report.blockers.push({
        id: 'stepGate', code: 'stopped-at-failed-step',
        step: plan.stopStep ?? null, failedParts: plan.failedParts ?? [],
        rolledBack: plan.rolledBack ? { removed: plan.rolledBack.removed, keptParts: plan.rolledBack.keptParts } : null,
        note: '按印刷步停在首次失败的步骤；停点之后不再请求任何落位，后续步骤缺席不是「本步通过」',
      });
    }
    mark('plan-done', { parts: E.b.parts().length, limited: Boolean(plan?.limited), gated: Boolean(plan?.gated) });

    // 局部切片（--through-step N）：人仔（Step46-49）与路锥（Step50-51）都在 N 之后，
    // 一律不请求。否则「只建到第 N 步」的切片会夹带 4 件人仔 + 4 件路锥，
    // 让 BOM 对账 / validate 的结论对不上切片范围。
    const gated = Boolean(report.gate.stopped);
    const beyondSlice = throughStep < 46;
    let minifig = {
      ok: false,
      code: beyondSlice ? 'beyond-through-step' : 'not-executed',
      error: beyondSlice
        ? `--through-step ${throughStep} < 46：人仔链（Step46-49）在切片之外，未请求落位`
        : '按印刷步闸门已停在更早的步骤，未请求人仔落位',
    };
    if (!gated && !beyondSlice) {
      minifig = placeMinifig(E);
      if (minifig.ok) {
        report.knownIssues.push({ id: 'minifigInsertion', level: 'INFERENCE', resolved: true, evidence: minifig.measured, declaration: minifig.declaration });
      } else {
        report.blockers.push({ id: 'minifigInsertion', code: minifig.code, message: minifig.error, measured: minifig.measured });
        report.knownIssues.push({ id: 'minifigInsertion', level: 'UNKNOWN', resolved: false, measured: minifig.measured, reason: minifig.error });
      }
    }
    mark('minifig', { ok: minifig.ok, code: minifig.code ?? null, skipped: gated || beyondSlice });

    let cones = {
      ok: false,
      code: beyondSlice ? 'beyond-through-step' : 'not-executed',
      error: beyondSlice
        ? `--through-step ${throughStep} < 50：路锥（Step50-51）在切片之外，未请求落位`
        : '按印刷步闸门已停在更早的步骤，未请求路锥落位',
    };
    if (!gated && !beyondSlice) {
      cones = placeCones(E);
      if (!cones.ok) report.blockers.push({ id: 'cones', code: cones.code, message: cones.error });
    }
    mark('cones', { ok: cones.ok, skipped: gated || beyondSlice });

    let model = E.b.model();
    if (E.restSupports) model.restSupports = E.restSupports;
    // provenance：生成器只消费「说明书约束 + 官方 BOM + 目录 + 官方 .dat」，
    // 不读任何旧模型。把这条约束与校准证据写进 meta，供后续审计核对。
    const minifigProv = E.minifigCalibration ? {
      applied: true,
      rounding: E.minifigCalibration.rounding,
      residuals: E.minifigCalibration.residuals,
      diff: E.minifigCalibration.diff,
      boxDiff: E.minifigCalibration.boxDiff,
      proxies: E.minifigCalibration.proxies,
      assumptions: E.minifigCalibration.assumptions,
      derived: E.minifigCalibration.derived,
      official: E.minifigCalibration.official,
      sources: E.minifigCalibration.sources,
    } : null;
    model.meta = {
      ...model.meta,
      name: '60239 Police Patrol Car（说明书驱动 v2）',
      front: '+x',
      buildTrace: E.trace,
      decisions: decisions.decisions,
      knownIssues: report.knownIssues,
      unresolved: report.blockers,
      generator: 'scripts/gen-60239-manual-v2.mjs',
      constraints: { path: rel(constraintsPath), sha256: fileSha(constraintsPath) },
      inputs: {
        constraints: { path: rel(constraintsPath), sha256: fileSha(constraintsPath) },
        catalog: {
          curated: 'catalog/parts.json',
          extended: 'catalog/parts-ldraw.json',
          calibratedInProcess: Boolean(E.minifigCalibration?.applied),
          note: '目录校准只作用于进程内副本；catalog/parts.json 未被改写（目录迁移是独立 blocker）',
        },
        ldraw: { dir: 'catalog/ldraw', sources: minifigProv?.sources ?? null },
      },
      excludedInputs: [
        { path: 'examples/60239.brick.json', why: '历史两轮冻结模型；本生成器不读其 at / note / PLACEMENTS，也不把它当官方尺寸依据' },
        { path: 'examples/60239.plan.json', why: '由旧模型反向提取的 even-split 计划，页码已证伪' },
      ],
      minifigDatCalibration: minifigProv,
    };

    mark('self-check');
    // 校验必须用**本模型实际构建所用的**目录（E.catalog = 校准后的副本）：
    // 用基础目录会得到另一套 partBoxes / 连接器，等于「按 A 建、按 B 验」。
    // 目录迁移（把校准写回 catalog/parts.json）仍是独立 blocker，不影响这里的一致性。
    const v = validate(model, E.catalog, { seamAudit: true, motionAudit: true, assemblyAudit: true });
    const bomCheck = reconcileAgainstBom(model, bom);
    const wg = wheelAudit(model, E.catalog);
    // 人仔门用**与求解同一份**校准后目录复核（否则「求解按精确壳底、验收按旧盒」会分叉）
    const mic = minifigInCabin(model, E.catalog);
    report.selfCheck = {
      validate: {
        ok: v.ok, errors: v.errors.length, warnings: v.warnings.length,
        codes: [...new Set([...v.errors, ...v.warnings].map((x) => x.code).filter(Boolean))],
        errorSample: v.errors.slice(0, 12),
        warningSample: v.warnings.slice(0, 12),
      },
      bom: bomCheck,
      wheels: wg,
      minifig: mic,
    };
    report.parts = model.parts.length;
    report.steps = new Set(model.parts.map((p) => p.step)).size;

    if (!bomCheck.pass) report.blockers.push({ id: 'bom', code: 'bom-mismatch', missing: bomCheck.missing, extra: bomCheck.extra });
    if (!v.ok) report.blockers.push({ id: 'validate', code: 'validate-errors', count: v.errors.length, sample: v.errors.slice(0, 6) });
    if (v.warnings.length) report.blockers.push({ id: 'validate-warnings', code: 'validate-warnings', count: v.warnings.length, codes: [...new Set(v.warnings.map((x) => x.code))] });
    if (wg.executed && (!wg.coplanar || wg.chassisDrags || wg.floating.length || wg.below.length)) {
      report.blockers.push({ id: 'wheels', code: 'wheel-not-coplanar', measured: { coplanar: wg.coplanar, spread: wg.spread, floating: wg.floating, below: wg.below, drags: wg.chassisDrags } });
    }
    // 人仔门与「人仔求解」是同一个根因（缺车顶 / 无搁置候选）时不重复记两条 blocker，
    // 只把 3D 复核结果挂到已知问题里，避免同一缺陷被计两次。
    if (!mic.ok) {
      const sameRoot = report.blockers.some((x) => x.id === 'minifigInsertion');
      if (!sameRoot) report.blockers.push({ id: 'minifigInCabin', code: mic.code, measured: mic });
      else report.knownIssues.push({ id: 'minifigInCabin', level: 'UNKNOWN', resolved: false, measured: mic, note: '与 minifigInsertion 同根因，未重复计 blocker' });
    }

    // 姿态歧义：必须按**真实落位姿态**诊断（旧实现硬编码 pose:null，等于什么都没检查）。
    // 同一 (part,color) 出现多于一种姿态且接口不同 → ambiguous:true，并作为 blocker 让本次失败：
    // 「先试站姿、不行再试坐姿」这类兜底会让同一件人仔在不同步骤有两套几何，属于必须由页面证据裁决的歧义。
    //
    // 姿态来源铁律：只读 **builder 当前实例**（E.b.getPart），不读旧模型、也不信 trace 里抄下来的值
    // —— trace 记的是请求时的意图，实例上的 pose 才是实际挂上去的几何。
    // （历史 bug：此处在 generateModel 作用域直接写 `b.getPart(...)`，而 `b` 只存在于 makeEngine
    //   内部，于是自检阶段抛 ReferenceError，整条正常落盘路径走 catch 分支。）
    report.poseAmbiguity = poseAmbiguityFromBuilder(E.b, E.trace);
    for (const amb of report.poseAmbiguity.filter((x) => x.ambiguous)) {
      report.blockers.push({ id: 'poseAmbiguity', code: 'pose-ambiguous', key: amb.key, poses: amb.poses, steps: amb.steps, note: amb.note });
    }

    // 逐印刷步对账：请求（requested 契约）↔ 实际（builder 当前状态 + 按点名父件复算的
    // 接口 kind / 朝向 / 扣合数 / 页面 sha256）。任何一项漂移都进 blockers，且给出**首个**
    // 漂移步号——这就是「停在最早错误」的可复算定位，而不是靠人眼翻 trace。
    report.stepReconciliation = auditTracePlacements({
      builder: E.b, catalog: E.catalog, trace: E.trace, constraints,
    });
    if (!report.stepReconciliation.ok) {
      report.blockers.push({
        id: 'stepReconciliation', code: 'trace-drift',
        parts: report.stepReconciliation.drifted,
        firstDriftedStep: report.stepReconciliation.firstDriftedStep,
        sample: report.stepReconciliation.rows.filter((r) => !r.ok).slice(0, 8),
      });
    }
    // 契约降档单独一栏：几何对账通过 ≠ 说明书请求被满足。凡是实际落在第 >0 档的件，
    // 父件 / 扣合门槛都与页面首选契约不同，必须逐条可见（这是「对账落实到实际路径」的核心）。
    report.fallbacks = report.stepReconciliation.rows.filter((r) => r.fallback).map((r) => ({
      step: r.step, id: r.id, part: r.part, color: r.color, ...r.fallback,
    }));
    report.ok = report.blockers.length === 0;
    report.stage = report.ok ? 'done' : 'done-with-blockers';

    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(model, null, 2) + '\n', 'utf8');
    const traceDoc = {
      format: 'brickkit-build-trace',
      version: '1.0.0',
      generator: 'scripts/gen-60239-manual-v2.mjs',
      constraints: { path: rel(constraintsPath), sha256: fileSha(constraintsPath) },
      generatedAt: new Date().toISOString(),
      decisions: decisions.decisions,
      entries: E.trace,
      knownIssues: report.knownIssues,
      blockers: report.blockers,
      poseAmbiguity: report.poseAmbiguity,
      // 逐印刷步对账结果随 trace 一起落盘：复核者不必重新跑一遍生成器就能看到
      // 「每条 placed 的请求↔实际比对项」与首个漂移步。
      stepReconciliation: report.stepReconciliation,
      fallbacks: report.fallbacks,
      gate: report.gate,
      // 校准 provenance：逐条残差 / 假设 / 源 hash 必须跟着 trace 一起落盘，
      // 复核者才能判断「这条链是按哪套配合面推出来的」，而不是只看结论。
      minifigDatCalibration: E.minifigCalibration ? {
        applied: true,
        rounding: E.minifigCalibration.rounding,
        residuals: E.minifigCalibration.residuals,
        diff: E.minifigCalibration.diff,
        boxDiff: E.minifigCalibration.boxDiff,
        proxies: E.minifigCalibration.proxies,
        assumptions: E.minifigCalibration.assumptions,
        derived: E.minifigCalibration.derived,
        official: E.minifigCalibration.official,
        sources: E.minifigCalibration.sources,
      } : { applied: false, note: 'makeEngine({ minifigDatCalibration: false })：本 trace 使用旧口径，仅用于反例对照' },
      inputs: {
        constraints: { path: rel(constraintsPath), sha256: fileSha(constraintsPath) },
        excluded: ['examples/60239.brick.json', 'examples/60239.fixed.brick.json', 'examples/60239.plan.json'],
      },
      summary: {
        placements: E.trace.length,
        failed: E.trace.filter((t) => t.status === 'failed').length,
        parts: model.parts.length,
        steps: report.steps,
        bomPass: bomCheck.pass,
        validateOk: v.ok,
        reconciliationOk: report.stepReconciliation.ok,
        firstDriftedStep: report.stepReconciliation.firstDriftedStep,
        gateStoppedAtStep: report.gate.stopped ? report.gate.stopStep : null,
      },
    };
    fs.mkdirSync(path.dirname(tracePath), { recursive: true });
    fs.writeFileSync(tracePath, JSON.stringify(traceDoc, null, 2) + '\n', 'utf8');
    return { model, report, trace: traceDoc, paths: { model: rel(outPath), trace: rel(tracePath) } };
  } catch (e) {
    report.ok = false;
    report.error = e.message;
    report.code = e.code || 'generator-exception';
    report.detail = e.detail || null;
    report.stage = 'failed';
    report.blockers.push({ id: 'exception', code: report.code, message: e.message, detail: e.detail || null });
    try {
      const partial = E.b.model();
      if (E.restSupports) partial.restSupports = E.restSupports;
      partial.meta = {
        ...partial.meta,
        name: '60239 Police Patrol Car（说明书驱动 v2，未完成）',
        buildTrace: E.trace,
        decisions: decisions.decisions,
        knownIssues: report.knownIssues,
        unresolved: report.blockers,
        incomplete: true,
        generator: 'scripts/gen-60239-manual-v2.mjs',
        constraints: { path: rel(constraintsPath), sha256: fileSha(constraintsPath) },
      };
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, JSON.stringify(partial, null, 2) + '\n', 'utf8');
      fs.mkdirSync(path.dirname(tracePath), { recursive: true });
      fs.writeFileSync(tracePath, JSON.stringify({
        format: 'brickkit-build-trace', version: '1.0.0', generator: 'scripts/gen-60239-manual-v2.mjs',
        incomplete: true, error: report.error, decisions: decisions.decisions,
        entries: E.trace, knownIssues: report.knownIssues, blockers: report.blockers,
        summary: { placements: E.trace.length, failed: E.trace.filter((t) => t.status === 'failed').length, parts: partial.parts.length },
      }, null, 2) + '\n', 'utf8');
      report.partial = { model: rel(outPath), trace: rel(tracePath), parts: partial.parts.length };
    } catch (e2) {
      report.partial = { error: e2.message };
    }
    return { model: null, report, trace: null, paths: { model: rel(outPath), trace: rel(tracePath) } };
  }
}

// 主入口（只有直接执行时才跑；被测试 import 时不执行）
const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  const top = async () => {
    let args;
    try { args = parseArgs(process.argv.slice(2)); }
    catch (e) {
      process.stdout.write(JSON.stringify({ ok: false, code: 'bad-args', error: e.message, usage: USAGE }, null, 2) + '\n');
      return 2;
    }
    if (args.help) { process.stdout.write(JSON.stringify({ ok: true, usage: USAGE }, null, 2) + '\n'); return 0; }
    const constraintsPath = path.resolve(args.constraints);
    const outPath = path.resolve(args.out);
    const tracePath = path.resolve(args.traceOut);
    const log = (m) => process.stderr.write(`[60239-gen] ${m}\n`);
    try {
      const catalog = loadCatalog();
      const bom = readJson(path.join(ROOT, 'examples/60239.bom.json'));
      const res = generateModel({
        constraintsPath, outPath, tracePath, catalog, bom, log,
        ...(args.throughStep !== null ? { throughStep: args.throughStep } : {}),
        stopAtFirstFailedStep: args.stopAtFirstFailedStep,
        atomicSteps: args.atomicSteps,
      });
      const r = res.report;
      process.stdout.write(JSON.stringify({
        ok: r.ok === true,
        stage: r.stage,
        code: r.code ?? null,
        parts: r.parts ?? (res.model ? res.model.parts.length : (r.partial?.parts ?? null)),
        steps: r.steps ?? null,
        modelPath: res.paths.model,
        tracePath: res.paths.trace,
        selfCheck: r.selfCheck ?? null,
        decisions: (r.decisions || []).map((d) => ({ id: d.id, choice: d.choice })),
        blockers: r.blockers,
        knownIssues: r.knownIssues,
        gate: r.gate,
        fallbacks: r.fallbacks,
        stepReconciliation: r.stepReconciliation ? {
          ok: r.stepReconciliation.ok,
          parts: r.stepReconciliation.parts,
          drifted: r.stepReconciliation.drifted,
          firstDriftedStep: r.stepReconciliation.firstDriftedStep,
        } : null,
        error: r.error ?? null,
      }, null, 2) + '\n');
      return r.ok ? 0 : 1;
    } catch (e) {
      process.stdout.write(JSON.stringify({ ok: false, code: 'fatal', error: e.stack || String(e) }, null, 2) + '\n');
      return 1;
    }
  };
  top().then((code) => { process.exitCode = code; }).catch((e) => {
    process.stdout.write(JSON.stringify({ ok: false, code: 'fatal', error: e.stack || String(e) }, null, 2) + '\n');
    process.exitCode = 1;
  });
}
