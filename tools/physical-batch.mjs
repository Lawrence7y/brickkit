#!/usr/bin/env node
/**
 * Phase 49C：实物批次双人盲录核对与开发准入（只读）。
 *
 * 只按照仓库固定公开计划 bench/fixtures/physical-plan.v1.json 对照采集包根目录
 * （plan.json + dev/D01..D20）。只检查固定开发槽里的 capture.json / count-a.json /
 * count-b.json，绝不递归扫描，也绝不打开隔离目录。每个开发槽：
 *   1) 由 49B 的真实 checkCapture({slotDir}) 做照片预检并产出单对象 manifest；
 *   2) 由 47D 的真实 auditIntake() 只用该 manifest 做双人盲录审计（不传 fixtureMode、
 *      不传预测、不改输入）；只有两份盲录、证据独立性和公开证据闸门全部成立才计入准入。
 *
 * 本工具不读取缓冲区/照片字节（照片由 49B 校验），不写回任何记录，不输出原始 BOM、
 * 人员别名、图片信息、真值或文件路径；只在脱敏报告中给出槽状态、缺口码与下一步。
 *
 * 命令：
 *   node tools/physical-batch.mjs audit --root <采集包根>
 *   node tools/physical-batch.mjs digest --record <单份清点表>
 *   node tools/physical-batch.mjs --help
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { computeEvidenceDigest, auditIntake } from './structure-intake.mjs';
import { validatePlan } from './physical-kit.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLAN_PATH = path.join(HERE, '..', 'bench', 'fixtures', 'physical-plan.v1.json');
const PLAN_SCHEMA = 'brickkit-physical-plan/1';
const CAPTURE_SCHEMA = 'brickkit-physical-capture/1';
const REPORT_SCHEMA = 'brickkit-physical-batch-audit/1';
const DIGEST_SCHEMA = 'brickkit-physical-evidence-digest/1';
const SLOT_DIR = /^D(?:0[1-9]|1\d|20)$/;
const SAFE_META = /^[A-Za-z0-9._-]{1,128}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const SLOT_FILE_LIMIT = 1 << 20;
const MAX_ROOT_ENTRIES = 50;
const MAX_DEV_ENTRIES = 50;

const PENDING_LIKE = /(?:pending|empty|partial|missing|not-collected|incomplete|unfilled|blank|placeholder)/i;
const TAINT_RE = /(?:holdout|隔离|留出)/i;

const NEXT_STEP = Object.freeze({
  fillCapture: '按 docs/eval-dataset-collection-checklist.md §1-§2 在单个开发槽的 photos 子目录放入自拍照片、实测机位、实测尺度与真实草稿字段后，先运行 physical-capture.mjs check 预检。',
  fillCounts: '按 docs/phase47-intake.md 让两名匿名清点者分别独立填写 count-a.json 与 count-b.json（各用独立 recordId/counterAlias/evidence 与独立照片引用），不要互看结果。',
  resolve: '先由保管人核对双录分歧、身份复用、证据不独立或非法元数据，再重填受影响的清点表，禁止改写工具或输入去规避闸门。',
  holdout: '隔离组只按计划保留建议配额，不打开、不创建、不核对任何隔离记录；配额与不可见性不作为验收依据。',
});

const isRecord = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v) && !ArrayBuffer.isView(v);
const nonEmpty = (v) => typeof v === 'string' && v.trim() !== '';
const byString = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const issue = (code, msg, extra = {}) => ({ code, msg, ...extra });

/** 凭"计划槽号"判断，不依赖外部输入：D01..D20 之外一律不读取。 */
function isFixedSlotId(v) {
  return typeof v === 'string' && SLOT_DIR.test(v);
}

/** 只做计划结构校验的落地读取（仅读仓库固定公开计划文件）。 */
function loadFixedPlan() {
  let plan;
  try {
    plan = JSON.parse(fs.readFileSync(PLAN_PATH, 'utf8'));
  } catch {
    return { ok: false, errors: [issue('plan-unreadable', '固定计划文件无法读取或解析')] };
  }
  const check = validatePlan(plan);
  if (!check.ok) return { ok: false, errors: check.errors.map((e) => issue(e.code, e.msg)) };
  return { ok: true, plan };
}

/** 从固定计划取得 20 个开发槽（顺序固定 D01..D20）。 */
function slotListOf(plan) {
  return plan.slots.map((slot) => ({ id: slot.id, category: slot.category }));
}

/** 采集包根与 plan.json：只能对照仓库固定计划，不信包内可改的配额/槽位。 */
function validateRoot(rootAbs) {
  const errors = [];
  if (typeof rootAbs !== 'string' || rootAbs === '') return { ok: false, errors: [issue('root-invalid', '缺少采集包根目录')] };
  let rootSt;
  try {
    rootSt = fs.lstatSync(rootAbs);
  } catch {
    return { ok: false, errors: [issue('root-missing', '采集包根目录不存在或不可访问')] };
  }
  if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
    return { ok: false, errors: [issue('root-not-directory', '采集包根必须是普通目录，拒绝链接/文件')] };
  }
  let rootReal;
  try {
    rootReal = fs.realpathSync(rootAbs);
  } catch {
    return { ok: false, errors: [issue('root-unreadable', '采集包根无法解析为真实路径')] };
  }

  // 根目录有意列出的文件只允许固定集合；不递归、不跟随链接。
  let top;
  try {
    top = fs.readdirSync(rootAbs, { withFileTypes: true });
  } catch {
    return { ok: false, errors: [issue('root-unreadable', '采集包根目录无法列出')] };
  }
  if (top.length > MAX_ROOT_ENTRIES) errors.push(issue('root-too-many-entries', '采集包根条目过多'));
  const allowed = new Set(['plan.json', 'dev', 'README.md']);
  for (const entry of top) {
    if (entry.isSymbolicLink()) {
      errors.push(issue('root-link', '采集包根不允许符号链接/联接'));
    } else if (!allowed.has(entry.name)) {
      errors.push(issue('root-unexpected-entry', '采集包根存在未约定条目'));
    }
  }

  let planEntry = null;
  try {
    planEntry = top.find((e) => e.name === 'plan.json');
  } catch {
    planEntry = null;
  }
  if (!planEntry) {
    errors.push(issue('plan-missing', '采集包根缺少 plan.json'));
  } else if (planEntry.isSymbolicLink() || !planEntry.isFile()) {
    errors.push(issue('plan-not-regular', 'plan.json 必须是普通文件，拒绝链接/目录'));
  }

  let pkgPlan = null;
  if (errors.length === 0) {
    try {
      const p = path.join(rootAbs, 'plan.json');
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink() || !st.isFile() || st.size > SLOT_FILE_LIMIT) {
        errors.push(issue('plan-not-regular', 'plan.json 形状非法或过大'));
      } else {
        pkgPlan = JSON.parse(fs.readFileSync(p, 'utf8'));
      }
    } catch {
      errors.push(issue('plan-unreadable', '包内 plan.json 无法读取或解析'));
    }
  }

  // dev/ 必须是普通目录。
  let devEntry = null;
  try {
    devEntry = top.find((e) => e.name === 'dev');
  } catch {
    devEntry = null;
  }
  if (!devEntry) {
    errors.push(issue('dev-missing', '采集包根缺少 dev 目录'));
  } else if (devEntry.isSymbolicLink() || !devEntry.isDirectory()) {
    errors.push(issue('dev-link', 'dev 必须是普通目录，拒绝链接'));
  }

  return {
    ok: errors.length === 0,
    rootReal,
    pkgPlan,
    errors,
  };
}

function comparePlanToFixed(pkgPlan, fixedPlan) {
  // 拒绝包内篡改的类别/配额/槽位；只做结构比较，不回显包内内容。
  if (!isRecord(pkgPlan) || pkgPlan.schema !== PLAN_SCHEMA) {
    return [issue('plan-tampered', '包内 plan.json 的 schema 或结构被篡改')];
  }
  if (JSON.stringify(pkgPlan) === JSON.stringify(fixedPlan)) return [];
  return [issue('plan-tampered', '包内 plan.json 与仓库固定计划不一致（配额/槽位/类别被改动）')];
}

function listDevSlots(rootAbs) {
  const errors = [];
  let entries;
  try {
    entries = fs.readdirSync(path.join(rootAbs, 'dev'), { withFileTypes: true });
  } catch {
    return { ok: false, errors: [issue('dev-unreadable', 'dev 目录无法列出')] };
  }
  if (entries.length > MAX_DEV_ENTRIES) errors.push(issue('dev-too-many-entries', 'dev 条目过多'));
  const present = new Map();
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      errors.push(issue('dev-entry-link', 'dev 下不允许符号链接/联接'));
      continue;
    }
    if (!entry.isDirectory()) {
      errors.push(issue('dev-entry-not-directory', 'dev 下只允许 D01..D20 目录'));
      continue;
    }
    if (!isFixedSlotId(entry.name)) {
      errors.push(issue('dev-entry-unexpected', 'dev 下存在固定 20 个槽号之外的目录（不读取其中内容）'));
      continue;
    }
    present.set(entry.name, entry);
  }
  return { ok: errors.length === 0, present, errors };
}

function scanSlot(slotDir) {
  const errors = [];
  const warnings = [];
  let entries;
  try {
    entries = fs.readdirSync(slotDir, { withFileTypes: true });
  } catch {
    return { ok: false, errors: [issue('slot-unreadable', '开发槽无法列出')], warnings };
  }
  const photosEntry = entries.find((e) => e.name === 'photos');
  if (!photosEntry) {
    errors.push(issue('slot-photos-missing', '开发槽缺少空 photos/ 目录'));
  } else if (photosEntry.isSymbolicLink() || !photosEntry.isDirectory()) {
    errors.push(issue('slot-link', 'photos 必须是普通目录，拒绝链接'));
  } else {
    // 只确认 photos/ 是普通目录；不递归、不打开照片（照片由 49B 校验）。
    try {
      const st = fs.lstatSync(path.join(slotDir, 'photos'));
      if (st.isSymbolicLink() || !st.isDirectory()) errors.push(issue('slot-link', 'photos 形状非法'));
    } catch {
      errors.push(issue('slot-unreadable', 'photos 目录无法访问'));
    }
  }
  for (const entry of entries) {
    if (entry.name !== 'capture.json' && entry.name !== 'count-a.json' && entry.name !== 'count-b.json' && entry.name !== 'photos') {
      if (entry.isSymbolicLink()) errors.push(issue('slot-link', '开发槽内不允许符号链接/联接'));
      else warnings.push(issue('slot-extra-entry', '开发槽存在约定之外的条目（未读取）'));
    }
  }
  const data = readSlotJson(slotDir, errors, warnings);
  return { ok: errors.length === 0, errors, warnings, data };
}

function readSlotJson(slotDir, errors, warnings) {
  const out = { capture: null, capturePresent: false, countA: null, countAPresent: false, countB: null, countBPresent: false };
  const files = [
    ['capture.json', 'capture'],
    ['count-a.json', 'countA'],
    ['count-b.json', 'countB'],
  ];
  for (const [name, key] of files) {
    const file = path.join(slotDir, name);
    let st;
    try {
      st = fs.lstatSync(file);
    } catch {
      if (name === 'capture.json') errors.push(issue('slot-missing-capture', '开发槽缺少 capture.json'));
      else errors.push(issue(`slot-missing-${key === 'countA' ? 'count-a' : 'count-b'}`, '开发槽缺少清点表'));
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      errors.push(issue('slot-file-not-regular', `开发槽 ${name} 必须是普通文件，拒绝链接/目录`));
      continue;
    }
    if (st.size > SLOT_FILE_LIMIT) {
      errors.push(issue('slot-file-too-large', `开发槽 ${name} 超过单文件限额`));
      continue;
    }
    try {
      out[key] = JSON.parse(fs.readFileSync(file, 'utf8'));
      out[`${key}Present`] = true;
    } catch {
      errors.push(issue('slot-file-unreadable', `开发槽 ${name} 无法读取或解析`));
    }
  }
  return out;
}

/**
 * 采集声明所处阶段：
 *   pre  = truth.level === 'none'（清点前，B 预检可过但不得计入准入）
 *   post = truth.level === 'part-bom' 且 truth.source === 'manual-count-from-physical-object'（清点后手工声明）
 *   bad  = 其他组合（由 B 拒绝，或按非法/缺口处理）
 */
const POST_COUNT_TRUTH_SOURCE = 'manual-count-from-physical-object';
function captureTruthStage(capture) {
  const truth = isRecord(capture) ? capture.truth : null;
  if (!isRecord(truth)) return 'bad';
  if (truth.level === 'none') return 'pre';
  if (truth.level === 'part-bom' && truth.source === POST_COUNT_TRUTH_SOURCE) return 'post';
  return 'bad';
}

/**
 * 单份清点表填写程度（只判“空模板/半填/完整”，不复制 47D 准入逻辑）。
 * 空模板：全部占位为空串、items 为空、refs 为空，或直接是 47D createIntakeTemplate() 原样。
 */
function isEmptyTemplateRecord(raw) {
  if (!isRecord(raw)) return false;
  if (!Array.isArray(raw.evidence?.refs) || raw.evidence.refs.length > 0) return false;
  if (!Array.isArray(raw.truth?.items) || raw.truth.items.length > 0) return false;
  const blank = (v) => v === undefined || v === null || v === '';
  return blank(raw.recordId) && blank(raw.counterAlias) && blank(raw.objectId)
    && blank(raw.batchId) && blank(raw.source)
    && blank(raw.evidence?.digest)
    && blank(raw.truth?.level) && blank(raw.truth?.annotatedAt);
}

/** 47D 原样空模板（含占位符字符串）也视为未填写，优先交给 pending。 */
function isPlaceholderTemplateRecord(raw) {
  if (!isRecord(raw)) return false;
  const hasPlaceholders = ['recordId', 'counterAlias', 'objectId', 'batchId'].some((k) => typeof raw[k] === 'string' && /^<.*>$/.test(raw[k]));
  if (!hasPlaceholders) return false;
  if (Array.isArray(raw.truth?.items) && raw.truth.items.length > 0) return false;
  if (Array.isArray(raw.evidence?.refs) && raw.evidence.refs.length > 0) return false;
  return true;
}

function countTableProgress(raw) {
  if (!isRecord(raw)) return { blank: false, partial: false, complete: false, missing: ['record-shape'] };
  if (isEmptyTemplateRecord(raw) || isPlaceholderTemplateRecord(raw)) {
    return { blank: true, partial: false, complete: false, missing: [], template: true };
  }
  const missing = [];
  const str = (v) => (typeof v === 'string' ? v : '');
  const recordId = str(raw.recordId);
  const counterAlias = str(raw.counterAlias);
  const objectId = str(raw.objectId);
  const batchId = str(raw.batchId);
  const source = str(raw.source);
  const truth = isRecord(raw.truth) ? raw.truth : {};
  const level = str(truth.level);
  const annotatedAt = str(truth.annotatedAt);
  const items = Array.isArray(truth.items) ? truth.items : null;
  const ev = isRecord(raw.evidence) ? raw.evidence : {};
  const refs = Array.isArray(ev.refs) ? ev.refs : null;
  const digest = str(ev.digest);
  if (!nonEmpty(recordId)) missing.push('recordId');
  if (!nonEmpty(counterAlias)) missing.push('counterAlias');
  if (!nonEmpty(objectId)) missing.push('objectId');
  if (!nonEmpty(batchId)) missing.push('batchId');
  if (!nonEmpty(source)) missing.push('source');
  if (!nonEmpty(level)) missing.push('truth.level');
  if (!nonEmpty(annotatedAt)) missing.push('truth.annotatedAt');
  if (!items || items.length === 0) missing.push('truth.items');
  if (!refs || refs.length === 0) missing.push('evidence.refs');
  if (!nonEmpty(digest)) missing.push('evidence.digest');
  const complete = missing.length === 0;
  return { blank: false, partial: !complete, complete, missing };
}

/** 本地日历日 YYYY-MM-DD（与 49B 的 todayLocal 同口径：当天允许）。 */
function localToday() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 严格 YYYY-MM-DD 真实日历日（不接受 2026-02-30）。 */
function isCalendarDate(v) {
  if (typeof v !== 'string') return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (!m) return false;
  const y = Number(m[1]); const mo = Number(m[2]); const day = Number(m[3]);
  const date = new Date(Date.UTC(y, mo - 1, day));
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === day;
}

/**
 * 数量确定度扫描（批次级补强，不改 47D）：
 *   - countUncertain 可选标记只允许缺省或明确布尔；伪布尔（字符串/数字/null）→ 非法标记，必须 invalid。
 *   - countUncertain:true（任一侧任一行）→ 数量只是区间下限，不能计入精确 BOM 准入；按未完成 pending 要求独立复点。
 *   - 缺 count（行无 count 或 count 为 undefined/null，47D 会默认为 1）→ 同样不得当精确数：pending。
 *   - countUncertain:false 且 count 明确合法（1..1000 整数）→ 不影响既有准入。
 * 只返回脱敏缺口码（不含 partNo/颜色/数量等原始行值）。
 */
function countCertaintyIssues(record, label) {
  const out = { invalidCodes: [], pendingCodes: [] };
  const truth = isRecord(record) ? record.truth : null;
  const items = isRecord(truth) && Array.isArray(truth.items) ? truth.items : [];
  for (const item of items) {
    if (!isRecord(item)) continue; // 非对象行交 47D 判 invalid
    const hasFlag = Object.prototype.hasOwnProperty.call(item, 'countUncertain');
    const flag = item.countUncertain;
    if (hasFlag && typeof flag !== 'boolean') {
      out.invalidCodes.push('count-' + label + '-uncertain-flag-invalid');
      continue;
    }
    if (flag === true) {
      out.pendingCodes.push('count-' + label + '-uncertain-lower-bound');
      continue;
    }
    const hasCount = Object.prototype.hasOwnProperty.call(item, 'count');
    if (!hasCount || item.count === undefined || item.count === null) {
      out.pendingCodes.push('count-' + label + '-missing-count');
    }
  }
  return out;
}

/**
 * 日期先后核对（47D auditIntake 只查格式与两份一致，不能排除两人同时填未来或早于拍摄）。
 * 返回 [{code,msg}]；不输出具体日期值。
 */
function dateOrderIssues(capture, a, b, manifestObject) {
  const out = [];
  const capturedAt = isRecord(capture) && typeof capture.capturedAt === 'string' ? capture.capturedAt : '';
  const capturedOk = isCalendarDate(capturedAt);
  if (!capturedOk) {
    out.push(issue('capture-date-invalid', 'capturedAt 必须是真实存在的 YYYY-MM-DD 采集日期'));
    return out;
  }
  const today = localToday();
  if (capturedAt > today) out.push(issue('capture-date-future', 'capturedAt 不晚于本地日历今天（不得预填未来日期）'));
  const annotated = [a, b].map((r) => (isRecord(r) && isRecord(r.truth) && typeof r.truth.annotatedAt === 'string' ? r.truth.annotatedAt : ''));
  for (const value of annotated) {
    if (!isCalendarDate(value)) {
      out.push(issue('annotated-at-invalid', 'truth.annotatedAt 必须是真实存在的 YYYY-MM-DD 复核日期'));
      continue;
    }
    if (value > today) out.push(issue('annotated-at-future', 'truth.annotatedAt 不晚于本地日历今天（当天允许，不得预填未来）'));
    if (value < capturedAt) out.push(issue('annotated-before-captured', 'truth.annotatedAt 不得早于 capturedAt 采集日期（复核不可能发生在拍摄之前）'));
  }
  return out;
}

function captureProgress(capture) {
  if (!isRecord(capture)) return { blank: false, partial: true };
  const photos = Array.isArray(capture.photos) ? capture.photos : [];
  const truth = isRecord(capture.truth) ? capture.truth : {};
  const dims = isRecord(capture.expectedDims) ? capture.expectedDims : {};
  const dimsFilled = (typeof dims.xStuds === 'number') || (typeof dims.zStuds === 'number') || (typeof dims.yPlates === 'number');
  const photosAny = photos.some((p) => isRecord(p) && (nonEmpty(p.file) || nonEmpty(p.sha256) || nonEmpty(p.poseSource)
    || (p.azimuth !== null && p.azimuth !== undefined) || (p.elevation !== null && p.elevation !== undefined)
    || p.maskReviewed === true));
  const filled = nonEmpty(capture.objectId) || nonEmpty(capture.familyId) || nonEmpty(capture.capturedAt)
    || nonEmpty(capture.scaleReferenceNote) || nonEmpty(capture.bottomMissingReason) || dimsFilled || photosAny
    || (nonEmpty(truth.level) && truth.level !== 'none');
  if (!filled) return { blank: true, partial: false };
  const hasPhotos = photos.length > 0 && photos.every((p) => isRecord(p) && nonEmpty(p.file) && nonEmpty(p.sha256));
  return { blank: false, partial: !hasPhotos, hasPhotos };
}

/**
 * 对单个开发槽做全链路判定。调用方保证 slotDir 是固定 D01..D20 的真实路径。
 * 返回值只包含安全元数据（槽号、类别、状态、缺口码与下一步），不含原始 BOM/照片/人员/路径。
 */
function auditSlot({ slot, slotDir, checkCapture }) {
  const scanned = scanSlot(slotDir);
  const errors = [...scanned.errors];
  const warnings = [...scanned.warnings];

  // 1) capture.json 基本形状与 slot/category 绑定。
  const capture = scanned.data.capture;
  let captureProg = { blank: false, partial: false };
  if (isRecord(capture)) {
    captureProg = captureProgress(capture);
    if (capture.schema !== CAPTURE_SCHEMA) errors.push(issue('capture-schema', 'capture.json schema 不是约定版本'));
    if (capture.slotId !== slot.id) errors.push(issue('capture-slot-mismatch', 'capture.json slotId 与所在固定开发槽不符'));
    if (capture.category !== slot.category) errors.push(issue('capture-category-mismatch', 'capture.json category 与固定计划不符'));
    if (capture.split !== 'dev') errors.push(issue('capture-split-not-dev', 'capture.json split 必须为 dev'));
    if (capture.sourceType !== 'real-photo') errors.push(issue('capture-source-type', 'capture.json sourceType 必须为 real-photo'));
    if (TAINT_RE.test(JSON.stringify(capture))) errors.push(issue('holdout-not-allowed', 'capture.json 出现隔离/留出语义（不打开隔离内容）'));
  } else if (scanned.data.capturePresent && capture !== null) {
    errors.push(issue('capture-not-object', 'capture.json 必须是 JSON 对象'));
  }

  if (errors.length > 0) {
    return finishSlot({
      slot, state: 'invalid',
      gaps: uniqueCodes([...errors.map((e) => e.code), 'capture-invalid']),
      detail: '开发槽文件结构/绑定不合法',
      errors, warnings, bReady: false, aReady: false,
      nextStep: NEXT_STEP.resolve,
    });
  }

  // 2) 全部空白草稿：直接 pending，不调用 B/A 把正常未开工误判成 invalid。
  const a = scanned.data.countA;
  const b = scanned.data.countB;
  const aProg = countTableProgress(a);
  const bProg = countTableProgress(b);
  // 双录 recordId 收集（供跨槽复用诊断；不进入报告输出，诊断只给槽号和错误码）。
  const recordIds = [a, b]
    .map((r) => (isRecord(r) && typeof r.recordId === 'string' ? r.recordId : ''))
    .filter((x) => x !== '' && SAFE_META.test(x) && !x.includes('..'));

  if (captureProg.blank) {
    const gaps = ['capture-empty', 'capture-marker', 'photos-not-collected'];
    if (aProg.blank) gaps.push('count-a-empty'); else gaps.push('count-a-partial');
    if (bProg.blank) gaps.push('count-b-empty'); else gaps.push('count-b-partial');
    return finishSlot({
      slot, state: 'pending', gaps: uniqueCodes(gaps),
      detail: '空草稿，尚未实测填写',
      errors, warnings, bReady: false, aReady: false,
      nextStep: NEXT_STEP.fillCapture,
    });
  }

  // 3) 调 B 的真实 checkCapture（延迟导入的模块；不传 fixtureMode、不预测）。
  if (typeof checkCapture !== 'function') {
    return finishSlot({
      slot, state: 'invalid', gaps: ['capture-check-unavailable'],
      detail: '49B 的 checkCapture 不可用（联调缺失，非待填）',
      errors: [...errors, issue('capture-check-unavailable', '照片预检模块缺失，无法确认照片')],
      warnings, bReady: false, aReady: false, nextStep: NEXT_STEP.resolve,
    });
  }
  let check;
  try {
    check = checkCapture({ slotDir });
  } catch {
    return finishSlot({
      slot, state: 'invalid', gaps: ['capture-check-failed'],
      detail: '照片预检异常（非待填）',
      errors: [...errors, issue('capture-check-failed', 'checkCapture 抛出异常，按非预期故障处理')],
      warnings, bReady: false, aReady: false, nextStep: NEXT_STEP.resolve,
    });
  }
  if (!isRecord(check) || !Array.isArray(check.errors) || !(check.manifest === null || isRecord(check.manifest))) {
    return finishSlot({
      slot, state: 'invalid', gaps: ['capture-check-malformed'],
      detail: '照片预检返回结构非法',
      errors: [...errors, issue('capture-check-malformed', 'checkCapture 返回结构不符合约定')],
      warnings, bReady: false, aReady: false, nextStep: NEXT_STEP.resolve,
    });
  }
  // ok=true 但 manifest 缺失/畸形：按 capture-check-malformed 失败关闭（不可当 pending）。
  if (check.ok === true && !isRecord(check.manifest)) {
    return finishSlot({
      slot, state: 'invalid', gaps: ['capture-check-malformed'],
      detail: '照片预检声称通过但未给出可核验的单对象 manifest',
      errors: [...errors, issue('capture-check-malformed', 'checkCapture ok=true 但 manifest 缺失/不是对象')],
      warnings, bReady: false, aReady: false, nextStep: NEXT_STEP.resolve,
    });
  }
  if (check.ok !== true) {
    const codes = check.errors.map((e) => (isRecord(e) && typeof e.code === 'string' ? e.code : 'capture-check-error'));
    const gaps = uniqueCodes([...codes, 'capture-invalid']);
    // 未填草稿的照片缺失属于“未采集完成”（pending）；其余拒绝一律 invalid。
    const onlyPending = codes.length > 0 && codes.every((c) => PENDING_LIKE.test(c));
    if (onlyPending && captureProg.partial) {
      return finishSlot({
        slot, state: 'pending', gaps: uniqueCodes([...gaps, 'capture-partial']),
        detail: '照片尚未采集完成（照片预检未通过，但草稿属未填状态）',
        errors: check.errors.map((e) => issue(isRecord(e) ? e.code : 'capture-check-error', '照片预检未通过')),
        warnings, bReady: false, aReady: false, nextStep: NEXT_STEP.fillCapture,
      });
    }
    return finishSlot({
      slot, state: 'invalid', gaps,
      detail: '照片预检拒绝：采集草稿不合法或存在篡改/冲突',
      errors: check.errors.map((e) => issue(isRecord(e) && typeof e.code === 'string' ? e.code : 'capture-check-error', '照片预检拒绝')),
      warnings, bReady: false, aReady: false, nextStep: NEXT_STEP.resolve,
    });
  }

  // 4) 校验 B 产出的单对象 manifest 与固定槽/类别/对象绑定，并核对与同一份 capture 的绑定一致。
  const manifest = check.manifest;
  const manifestIssues = validateManifest(manifest, slot, capture);
  if (manifestIssues.length > 0) {
    return finishSlot({
      slot, state: 'invalid', gaps: uniqueCodes(manifestIssues.map((e) => e.code)),
      detail: '照片预检通过的 manifest 与固定槽/采集草稿绑定不一致',
      errors: [...errors, ...manifestIssues], warnings, bReady: false, aReady: false, nextStep: NEXT_STEP.resolve,
    });
  }
  const manifestObject = manifest.objects[0];
  const objectId = typeof manifestObject.objectId === 'string' ? manifestObject.objectId : '';
  const manifestFamilyId = typeof manifestObject.familyId === 'string' ? manifestObject.familyId : '';
  const photoShas = (Array.isArray(manifestObject.photos) ? manifestObject.photos : [])
    .map((p) => (isRecord(p) && typeof p.sha256 === 'string' ? p.sha256 : null))
    .filter((x) => typeof x === 'string');

  // 5) 采集阶段：清点前（truth.level=none）不得计入准入，只能是 pending 并提示手动确认 truth 与两人清点。
  const captureStage = captureTruthStage(capture);
  if (captureStage !== 'post') {
    const gaps = ['capture-truth-pending'];
    const pushSide = (label, prog) => {
      if (prog.blank) gaps.push('count-' + label + '-empty');
      else if (prog.partial) gaps.push('count-' + label + '-partial');
      else gaps.push('count-' + label + '-unverified');
    };
    pushSide('a', aProg);
    pushSide('b', bProg);
    return finishSlot({
      slot, state: 'pending', gaps: uniqueCodes(gaps),
      detail: '照片预检通过，但 capture 仍是清点前状态：须两名清点者独立填写并手动确认 truth（level=part-bom, source=manual-count-from-physical-object）后才可准入',
      errors, warnings, bReady: true, aReady: false, nextStep: NEXT_STEP.fillCounts,
      objectId: safeId(objectId), familyId: safeId(manifestFamilyId),
      photoShas, truthStage: captureStage, recordIds,
    });
  }

  // 6) 清点表两份：空/半填 -> pending（列出具体缺口）；完整才交给 47D auditIntake。
  if (!aProg.complete || !bProg.complete) {
    const gaps = [];
    const pushSide = (label, prog) => {
      if (prog.blank) { gaps.push('count-' + label + '-empty'); return; }
      if (prog.complete) return;
      gaps.push('count-' + label + '-partial');
      for (const field of prog.missing) gaps.push('count-' + label + '-missing:' + field);
    };
    pushSide('a', aProg);
    pushSide('b', bProg);
    return finishSlot({
      slot, state: 'pending', gaps: uniqueCodes(gaps),
      detail: '采集预检通过且已手动声明清点后 truth，但双录清点表尚未填写齐全',
      errors, warnings, bReady: true, aReady: false, nextStep: NEXT_STEP.fillCounts,
      objectId: safeId(objectId), familyId: safeId(manifestFamilyId),
      photoShas, truthStage: captureStage, recordIds,
    });
  }

  // 6b) 纸表与盲录日期先后：两份 truth.annotatedAt 均不得早于 capturedAt、不得晚于本地日历今天（当天允许）。
  const dateIssues = dateOrderIssues(capture, a, b, manifestObject);
  if (dateIssues.length > 0) {
    return finishSlot({
      slot, state: 'invalid', gaps: uniqueCodes([...dateIssues.map((e) => e.code), 'admission-rejected']),
      detail: '两份盲录的复核日期不早于采集日期且不晚于今天：先后关系不成立',
      errors: [...errors, ...dateIssues], warnings, bReady: true, aReady: true,
      nextStep: NEXT_STEP.fillCounts,
      objectId: safeId(objectId), familyId: safeId(manifestFamilyId),
      photoShas, truthStage: captureStage, recordIds,
    });
  }

  // 7) A/B 真实 auditIntake（无 fixtureMode、无预测、不修改输入）。
  const result = auditIntake({
    manifest,
    recordA: a,
    recordB: b,
    predictions: null,
    fixtureMode: false,
    expectedModelSha: null,
  });
  const auditErrors = Array.isArray(result.errors) ? result.errors : [];
  const codes = uniqueCodes(auditErrors.map((e) => (isRecord(e) && typeof e.code === 'string' ? e.code : 'audit-error')));
  const admitted = result.ok === true && result.admission?.eligible === true;

  // 6c) 数量确定度：下限/漏 count 不得当精确 BOM 准入（47D 忽略 countUncertain 且缺 count 默认 1）。
  //      伪布尔标记是非法值；且既有 47D 拒绝（非法 count/明确冲突/身份复用等）不得被 pending 掩盖。
  const certA = countCertaintyIssues(a, 'a');
  const certB = countCertaintyIssues(b, 'b');
  const certInvalid = uniqueCodes([...certA.invalidCodes, ...certB.invalidCodes]);
  const certPending = uniqueCodes([...certA.pendingCodes, ...certB.pendingCodes]);
  if (certInvalid.length > 0) {
    return finishSlot({
      slot, state: 'invalid', gaps: uniqueCodes([...codes, ...certInvalid, ...certPending, 'admission-rejected']),
      detail: 'countUncertain 标记不是明确布尔（伪布尔）或与其它非法值/冲突并存：按非法处理',
      errors: [...auditErrors.map((e) => issue(isRecord(e) && typeof e.code === 'string' ? e.code : 'audit-error', '双人盲录审计拒绝')),
        ...certInvalid.map((c) => issue(c, 'countUncertain 标记伪布尔/非法'))],
      warnings, bReady: true, aReady: true,
      nextStep: NEXT_STEP.fillCounts,
      admission: false,
      objectId: safeId(objectId), familyId: safeId(manifestFamilyId),
      photoShas, truthStage: captureStage, recordIds,
    });
  }
  if (certPending.length > 0) {
    // 有其它明确 47D 拒绝（如 items-disagree、record-id-reuse、count-invalid）时保持 invalid，不能借此 pending。
    if (auditErrors.length > 0) {
      return finishSlot({
        slot, state: 'invalid', gaps: uniqueCodes([...codes, ...certPending, 'admission-rejected']),
        detail: '存在 countUncertain 下限/漏 count 的同时另有明确 47D 拒绝：维持 invalid，不得按 pending 掩盖',
        errors: auditErrors.map((e) => issue(isRecord(e) && typeof e.code === 'string' ? e.code : 'audit-error', '双人盲录审计拒绝')),
        warnings, bReady: true, aReady: true,
        nextStep: NEXT_STEP.resolve,
        admission: false,
        objectId: safeId(objectId), familyId: safeId(manifestFamilyId),
        photoShas, truthStage: captureStage, recordIds,
      });
    }
    return finishSlot({
      slot, state: 'pending', gaps: uniqueCodes([...certPending, 'count-uncertain-recount']),
      detail: '存在标记为下限（countUncertain:true）或缺少 count 的清点行：不得作为精确 BOM 计入准入，须重新独立清点到明确数',
      errors: [], warnings, bReady: true, aReady: true,
      nextStep: NEXT_STEP.fillCounts,
      admission: false,
      objectId: safeId(objectId), familyId: safeId(manifestFamilyId),
      photoShas, truthStage: captureStage, recordIds,
    });
  }

  if (!admitted) {
    return finishSlot({
      slot, state: 'invalid', gaps: codes.length ? [...codes, 'admission-rejected'] : ['admission-rejected'],
      detail: '双人盲录审计未通过（存在矛盾/身份复用/证据不独立/绑定错误）',
      errors: auditErrors.map((e) => issue(isRecord(e) && typeof e.code === 'string' ? e.code : 'audit-error', '双人盲录审计拒绝')),
      warnings, bReady: true, aReady: true,
      nextStep: NEXT_STEP.resolve,
      admission: false,
      objectId: safeId(objectId),
      familyId: safeId(manifestFamilyId),
      photoShas, truthStage: captureStage, recordIds,
    });
  }

  return finishSlot({
    slot, state: 'admitted', gaps: [],
    detail: '照片预检通过、双人盲录独立且一致、47D 公开证据闸门通过',
    errors: [], warnings, bReady: true, aReady: true, nextStep: null,
    admission: true,
    objectId: safeId(objectId),
    familyId: safeId(manifestFamilyId),
    photoShas, truthStage: captureStage, recordIds,
  });
}

function safeId(v) {
  if (typeof v !== 'string') return null;
  if (!SAFE_META.test(v) || v.includes('..')) return null;
  return v;
}

const PHOTO_PATH_SHAPE = /^photos\/[A-Za-z0-9][A-Za-z0-9._-]{0,95}\.(?:png|jpe?g)$/i;
const HEX64_RE = /^[0-9a-f]{64}$/;

/** manifest 单对象必须与同一份 capture 一致：slot/category、objectId/familyId、照片摘要。 */
function validateManifest(manifest, slot, capture) {
  const errors = [];
  if (!isRecord(manifest)) {
    errors.push(issue('manifest-malformed', 'manifest 必须是对象'));
    return errors;
  }
  if (manifest.schema !== 'brickkit-eval-dataset/1') errors.push(issue('manifest-schema', 'manifest schema 不是约定版本'));
  if (!Array.isArray(manifest.objects) || manifest.objects.length !== 1) {
    errors.push(issue('manifest-objects', 'manifest 必须恰好含一个对象'));
    return errors;
  }
  const obj = manifest.objects[0];
  if (!isRecord(obj)) {
    errors.push(issue('manifest-object-invalid', 'manifest 对象必须是对象'));
    return errors;
  }
  if (obj.slotId !== slot.id) errors.push(issue('manifest-slot-mismatch', 'manifest 单对象的 slotId 与固定槽不符'));
  if (obj.category !== slot.category) errors.push(issue('manifest-category-mismatch', 'manifest 单对象的 category 与固定计划不符'));
  if (obj.split !== 'dev') errors.push(issue('manifest-split-not-dev', 'manifest 单对象必须是 dev'));
  if (obj.sourceType !== 'real-photo') errors.push(issue('manifest-source-type', 'manifest 单对象来源必须是 real-photo'));
  if (typeof obj.objectId !== 'string' || !SAFE_META.test(obj.objectId) || obj.objectId.includes('..')) {
    errors.push(issue('manifest-object-id', 'manifest 单对象缺少安全 objectId'));
  }
  if (typeof obj.familyId !== 'string' || !SAFE_META.test(obj.familyId) || obj.familyId.includes('..')) {
    errors.push(issue('manifest-family-id', 'manifest 单对象缺少安全 familyId'));
  }
  if (!Array.isArray(obj.photos) || obj.photos.length === 0) {
    errors.push(issue('manifest-photos', 'manifest 单对象缺少通过核验的照片'));
  }
  if (isRecord(obj.truth) && typeof obj.truth.source === 'string' && TAINT_RE.test(obj.truth.source)) {
    errors.push(issue('holdout-not-allowed', 'manifest 单对象出现隔离/留出语义'));
  }

  // 与同一份 capture.json 的绑定核对（防止 B 返回值或输入被串改/串槽）。
  if (isRecord(capture)) {
    if (obj.objectId !== capture.objectId) errors.push(issue('manifest-capture-object-mismatch', 'manifest objectId 与 capture 不一致'));
    if (obj.familyId !== capture.familyId) errors.push(issue('manifest-capture-family-mismatch', 'manifest familyId 与 capture 不一致'));
    if (obj.sourceType !== capture.sourceType) errors.push(issue('manifest-capture-source-mismatch', 'manifest sourceType 与 capture 不一致'));
    const capPhotos = Array.isArray(capture.photos) ? capture.photos : [];
    if (!Array.isArray(obj.photos) || obj.photos.length !== capPhotos.length) {
      errors.push(issue('manifest-capture-photo-count', 'manifest 照片数量与 capture 不一致'));
    } else {
      const byId = new Map();
      for (const p of obj.photos) {
        if (!isRecord(p) || typeof p.id !== 'string' || byId.has(p.id)) {
          errors.push(issue('manifest-photo-shape', 'manifest 照片 id 缺失或重复'));
          continue;
        }
        byId.set(p.id, p);
      }
      for (const p of capPhotos) {
        if (!isRecord(p) || typeof p.id !== 'string') continue;
        const m = byId.get(p.id);
        if (!m) {
          errors.push(issue('manifest-photo-mismatch', 'manifest 缺少 capture 中登记的照片'));
          continue;
        }
        if (typeof m.file !== 'string' || !PHOTO_PATH_SHAPE.test(m.file)) {
          errors.push(issue('manifest-photo-path', 'manifest 照片 file 必须是 photos/<单层文件名>'));
        }
        if (p.file !== '' && p.file !== undefined) {
          const expectedPrefix = typeof p.file === 'string' && p.file.startsWith('photos/') ? p.file : 'photos/' + p.file;
          if (m.file !== expectedPrefix && m.file !== p.file) {
            errors.push(issue('manifest-photo-path-mismatch', 'manifest 照片 file 与 capture 登记不一致'));
          }
        }
        if (typeof p.sha256 === 'string' && p.sha256 !== '' && m.sha256 !== p.sha256) {
          errors.push(issue('manifest-photo-sha-mismatch', 'manifest 照片 sha256 与 capture 声明不一致'));
        }
        if (typeof m.sha256 !== 'string' || !HEX64_RE.test(m.sha256)) {
          errors.push(issue('manifest-photo-sha-invalid', 'manifest 照片缺少 64 位小写 sha256'));
        }
      }
    }
    if (isRecord(obj.truth) && isRecord(capture.truth) && obj.truth.level !== capture.truth.level) {
      errors.push(issue('manifest-capture-truth-level', 'manifest truth.level 与 capture 不一致'));
    }
    if (isRecord(obj.truth) && isRecord(capture.truth)
        && capture.truth.level === 'part-bom'
        && obj.truth.source !== capture.truth.source) {
      errors.push(issue('manifest-capture-truth-source', 'manifest truth.source 与 capture 不一致'));
    }
  }
  return errors;
}

function uniqueCodes(codes) {
  const seen = new Set();
  const out = [];
  for (const code of codes) {
    if (typeof code !== 'string' || code === '' || seen.has(code)) continue;
    seen.add(code);
    out.push(code);
  }
  return out.sort(byString);
}

function finishSlot({ slot, state, gaps, detail, errors, warnings, bReady, aReady, nextStep, admission, objectId, familyId, photoShas, truthStage, recordIds }) {
  return {
    id: slot.id,
    category: slot.category,
    state,
    gaps: uniqueCodes(gaps || []),
    nextStep: nextStep ?? null,
    detail,
    channels: {
      captureReady: Boolean(bReady),
      blindReady: Boolean(aReady),
      admitted: admission === true,
      ...(truthStage ? { captureStage: truthStage } : {}),
    },
    ...(typeof objectId === 'string' && objectId ? { objectId } : {}),
    ...(typeof familyId === 'string' && familyId ? { familyId } : {}),
    // 只暴露错误码，不暴露 msg/路径/原始值。
    errorCodes: uniqueCodes((errors || []).map((e) => (isRecord(e) && typeof e.code === 'string' ? e.code : 'error'))),
    warningCodes: uniqueCodes((warnings || []).map((e) => (isRecord(e) && typeof e.code === 'string' ? e.code : 'warning'))),
    // 内部字段：只用于跨槽诊断，绝不进入报告输出（auditBatch 输出时按白名单重建）。
    _photoShas: Array.isArray(photoShas) ? photoShas.filter((x) => typeof x === 'string') : [],
    _recordIds: Array.isArray(recordIds) ? recordIds.filter((x) => typeof x === 'string') : [],
  };
}

/** 只使用固定计划与固定 dev/Dxx 槽位检查采集包；不递归、不打隔离组。 */
export function auditBatch({ root, checkCapture } = {}) {
  const fixedPlan = loadFixedPlan();
  if (!fixedPlan.ok) {
    return { schema: REPORT_SCHEMA, ok: false, errors: fixedPlan.errors, plan: null, categories: [], slots: [], summary: null, isolation: null, policy: null };
  }
  const plan = fixedPlan.plan;
  const slots = slotListOf(plan);
  const categories = plan.categories.map((c) => ({ id: c.id, label: c.label, dev: c.dev, holdout: c.holdout }));

  const rootAbs = typeof root === 'string' ? path.resolve(root) : null;
  const rootCheck = validateRoot(rootAbs);
  const rootErrors = [...rootCheck.errors];
  if (rootCheck.ok) {
    const tampered = comparePlanToFixed(rootCheck.pkgPlan, plan);
    if (tampered.length > 0) rootErrors.push(...tampered);
  }
  const devCheck = rootCheck.ok && rootErrors.length === 0 ? listDevSlots(rootCheck.rootReal) : { ok: false, present: new Map(), errors: [] };
  if (rootCheck.ok && rootErrors.length === 0 && !devCheck.ok) rootErrors.push(...devCheck.errors);

  if (rootErrors.length > 0 || !devCheck.ok) {
    // 统一口径：根/计划无效时每个槽都是 invalid，分组进度与 summary 均按同一批 rows 汇总（之和恒等于 summary）。
    const invalidRows = slots.map((s) => ({ id: s.id, category: s.category, state: 'invalid' }));
    const invalidSlots = slots.map((s) => finishSlot({
      slot: s, state: 'invalid', gaps: ['batch-root-invalid'],
      detail: '采集包根目录/计划校验未通过，未进入槽检查',
      errors: [], warnings: [], bReady: false, aReady: false, nextStep: NEXT_STEP.resolve,
    }));
    return {
      schema: REPORT_SCHEMA,
      ok: false,
      errors: rootErrors.length > 0 ? mergeIssues(rootErrors) : mergeIssues(devCheck.errors),
      plan: { schema: PLAN_SCHEMA, devSlots: plan.slots.length, categories: plan.categories.length, holdoutQuota: plan.categories.reduce((s, c) => s + c.holdout, 0) },
      categories: categories.map((c) => {
        const own = invalidRows.filter((r) => r.category === c.id);
        return {
          id: c.id, label: c.label,
          planned: { dev: c.dev, holdout: c.holdout },
          progress: {
            pending: own.filter((r) => r.state === 'pending').length,
            invalid: own.filter((r) => r.state === 'invalid').length,
            admitted: own.filter((r) => r.state === 'admitted').length,
          },
          holdout: c.holdout,
        };
      }),
      slots: invalidSlots.map((r) => ({
        id: r.id, category: r.category, state: r.state, gaps: r.gaps,
        nextStep: r.nextStep, errorCodes: r.errorCodes, warningCodes: r.warningCodes,
        channels: r.channels,
        ...(r.objectId ? { objectId: r.objectId } : {}),
        ...(r.familyId ? { familyId: r.familyId } : {}),
      })),
      diagnostics: [],
      summary: summarize(plan, invalidRows),
      isolation: isolationSection(plan),
      policy: POLICY,
    };
  }

  const rows = [];
  for (const slot of slots) {
    const info = devCheck.present.get(slot.id);
    const slotDir = path.join(rootCheck.rootReal, 'dev', slot.id);
    let row;
    if (!info) {
      row = finishSlot({
        slot, state: 'pending', gaps: ['slot-missing', 'capture-empty', 'capture-marker', 'count-a-empty', 'count-b-empty', 'photos-not-collected'],
        detail: '固定开发槽目录缺失（待采集）',
        errors: [], warnings: [], bReady: false, aReady: false, nextStep: NEXT_STEP.fillCapture,
      });
    } else {
      const st = fs.lstatSync(slotDir);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        row = finishSlot({
          slot, state: 'invalid', gaps: ['slot-link'],
          detail: '开发槽是链接或非目录',
          errors: [issue('slot-link', '开发槽必须是普通目录')],
          warnings: [], bReady: false, aReady: false, nextStep: NEXT_STEP.resolve,
        });
      } else {
        row = auditSlot({ slot, slotDir, checkCapture });
      }
    }
    rows.push(row);
  }

  // 跨槽诊断：同一 family 多次拍摄（多个槽共用 familyId）、跨槽重复 objectId、相同照片字节。
  // 冲突的双方都从 admitted/准入门槛排除，并明确列出诊断。
  const diagnostics = dedupeAcrossSlots(rows);
  const finalRows = rows.map((row) => {
    const related = diagnostics.filter((d) => (d.slots || []).includes(row.id));
    if (related.length === 0) return row;
    const codes = uniqueCodes([...row.gaps, ...related.map((d) => d.code), 'slot-excluded-conflict']);
    return {
      ...row,
      state: 'invalid',
      gaps: codes,
      nextStep: NEXT_STEP.resolve,
      detail: '跨槽冲突：同族多次拍摄/跨槽重复对象/相同照片字节，冲突双方均排除，不得多计',
      channels: { ...row.channels, admitted: false },
      errorCodes: uniqueCodes([...row.errorCodes, ...related.map((d) => d.code)]),
    };
  });

  const errors = mergeIssues(finalRows.flatMap((r) => r.errorCodes.map((code) => issue(code, '槽错误码'))));
  const summary = summarize(plan, finalRows);
  const ok = summary.status === 'dev-ready' && errors.length === 0;
  return {
    schema: REPORT_SCHEMA,
    ok,
    errors,
    plan: { schema: PLAN_SCHEMA, devSlots: plan.slots.length, categories: plan.categories.length, holdoutQuota: plan.categories.reduce((s, c) => s + c.holdout, 0) },
    categories: categories.map((c) => {
      const own = finalRows.filter((r) => r.category === c.id);
      return {
        id: c.id, label: c.label,
        planned: { dev: c.dev, holdout: c.holdout },
        progress: {
          pending: own.filter((r) => r.state === 'pending').length,
          invalid: own.filter((r) => r.state === 'invalid').length,
          admitted: own.filter((r) => r.state === 'admitted').length,
        },
        holdout: c.holdout,
      };
    }),
    slots: finalRows.map((r) => ({
      id: r.id, category: r.category, state: r.state, gaps: r.gaps,
      nextStep: r.nextStep, errorCodes: r.errorCodes, warningCodes: r.warningCodes,
      channels: r.channels,
      ...(r.objectId ? { objectId: r.objectId } : {}),
      ...(r.familyId ? { familyId: r.familyId } : {}),
    })),
    diagnostics,
    summary,
    isolation: isolationSection(plan),
    policy: POLICY,
  };
}

/** 跨槽诊断：重复 family、重复 objectId、重复照片字节、重复 recordId。只输出槽号/错误码/哈希摘要前缀，不含 recordId/objectId 原值/路径。 */
function dedupeAcrossSlots(rows) {
  const out = [];
  // 1) 同一 familyId 出现在多个槽（同一实物的多次拍摄/近似变体不得多计）。
  const byFamily = new Map();
  for (const row of rows) {
    if (typeof row.familyId === 'string' && row.familyId !== '') {
      if (!byFamily.has(row.familyId)) byFamily.set(row.familyId, []);
      byFamily.get(row.familyId).push(row.id);
    }
  }
  for (const [familyId, list] of byFamily) {
    if (list.length > 1) {
      out.push({ code: 'duplicate-family-multi-shot', slots: [...list].sort(byString), detail: '同一 familyId 出现在多个开发槽：同一 family 多次拍摄不得多计，相关槽均排除准入' });
    }
  }
  // 2) 同一 objectId 出现在多个槽（身份复用）。
  const byObject = new Map();
  for (const row of rows) {
    if (typeof row.objectId === 'string' && row.objectId !== '') {
      if (!byObject.has(row.objectId)) byObject.set(row.objectId, []);
      byObject.get(row.objectId).push(row.id);
    }
  }
  for (const [objectId, list] of byObject) {
    if (list.length > 1) {
      out.push({ code: 'cross-slot-objectId-duplicate', slots: [...list].sort(byString), detail: '同一 objectId 出现在多个开发槽：对象身份复用，相关槽均排除准入' });
    }
  }
  // 3) 跨槽相同照片字节（sha256 重复）：冲突双方都排除。
  const bySha = new Map();
  for (const row of rows) {
    for (const sha of row._photoShas || []) {
      if (typeof sha !== 'string' || !HEX64_RE.test(sha)) continue;
      if (!bySha.has(sha)) bySha.set(sha, []);
      const slots = bySha.get(sha);
      if (!slots.includes(row.id)) slots.push(row.id);
    }
  }
  for (const [sha, slots] of bySha) {
    if (slots.length > 1) {
      out.push({ code: 'cross-slot-photo-duplicate', photoSha256Prefix: sha.slice(0, 12), slots: [...slots].sort(byString), detail: '相同照片字节出现在多个开发槽：跨槽重复，冲突双方均排除' });
    }
  }
  // 4) 同一 recordId 跨槽复用（包括 A/B 跨不同侧）：记录身份复用，冲突双方均排除。
  //    允许同一位清点者（counterAlias）参与不同实物的清点；不强制跨槽别名唯一。
  const byRecord = new Map();
  for (const row of rows) {
    for (const rid of row._recordIds || []) {
      if (typeof rid !== 'string' || rid === '') continue;
      if (!byRecord.has(rid)) byRecord.set(rid, []);
      const owners = byRecord.get(rid);
      if (!owners.includes(row.id)) owners.push(row.id);
    }
  }
  for (const [, slots] of byRecord) {
    if (slots.length > 1) {
      out.push({ code: 'cross-slot-recordId-reuse', slots: [...slots].sort(byString), detail: '同一 recordId 在多个开发槽复用（含 A/B 跨侧）：记录身份复用，相关槽均排除准入' });
    }
  }
  return out.sort((x, y) => byString(x.code, y.code) || byString(JSON.stringify(x.slots), JSON.stringify(y.slots)));
}

function mergeIssues(issues) {
  const seen = new Map();
  for (const e of issues) {
    if (!isRecord(e)) continue;
    const key = `${e.code}|${e.msg}`;
    if (!seen.has(key)) seen.set(key, { code: e.code, msg: e.msg });
  }
  return [...seen.values()].sort((a, b) => byString(a.code, b.code) || byString(a.msg, b.msg));
}

function summarize(plan, rows) {
  const byState = { pending: 0, invalid: 0, admitted: 0 };
  for (const r of rows) byState[r.state] = (byState[r.state] || 0) + 1;
  const devTotal = plan.slots.length;
  const holdoutQuota = plan.categories.reduce((s, c) => s + c.holdout, 0);
  let status = 'in-progress';
  if (byState.invalid > 0) status = 'invalid';
  else if (byState.admitted === devTotal) status = 'dev-ready';
  else status = 'dev-pending';
  return {
    devTotal,
    holdoutQuota,
    pending: byState.pending,
    invalid: byState.invalid,
    admitted: byState.admitted,
    remaining: devTotal - byState.admitted,
    status,
    holdoutStatus: 'unknown',
    realPhotoRestoration: null,
  };
}

function isolationSection(plan) {
  const quota = plan.categories.reduce((s, c) => s + c.holdout, 0);
  return {
    holdoutQuota: quota,
    status: 'unknown',
    visible: false,
    reason: '隔离组不打开、不计数、不立记录；配额仅来自固定计划，评分为 null，不宣称整体验收或还原率。',
    byCategory: plan.categories.map((c) => ({ id: c.id, label: c.label, holdoutQuota: c.holdout })),
  };
}

const POLICY = Object.freeze({
  readsPhotos: false,
  readsHoldout: false,
  writesFiles: false,
  fixtureModeAllowed: false,
  predicts: false,
  fixedPlanOnly: true,
  noAlwaysPass: true,
  note: '只复用 49B checkCapture 与 47D auditIntake；不复制准入逻辑，不传 fixtureMode，不生成/使用预测，不写回任何记录。',
});

const USAGE = `用法：
  node tools/physical-batch.mjs audit --root <采集包根>
  node tools/physical-batch.mjs digest --record <单份清点表>
  node tools/physical-batch.mjs --help

只读：按仓库固定公开计划对照采集包，不打开隔离组，不写回，不输出原始 BOM/照片/人员/路径。
退出码：0=20 个开发槽全部准入就绪；4=仍有待采集/未齐；2=输入错误、冲突或文件缺失/篡改。`;

const USAGE_CODES = Object.freeze({
  'usage-unknown-command': '未知命令：只接受 audit 或 digest（输入值不回显）',
  'usage-option-not-allowed': '参数不被该命令接受（输入值不回显）',
  'usage-option-missing': '缺少必需参数（输入值不回显）',
  'usage-option-duplicate': '参数重复（输入值不回显）',
  'usage-help-mixed': '--help 必须单独使用，不能与其他参数混用',
});

/** 结构化用法错误：只给通用 code/msg，不回显未知参数值、输入路径或命令原文。 */
function usageError(code = 'usage-invalid', msg = '参数不合法') {
  const safeCode = Object.hasOwn(USAGE_CODES, code) ? code : 'usage-invalid';
  const safeMsg = Object.hasOwn(USAGE_CODES, safeCode) ? USAGE_CODES[safeCode] : '参数不合法（输入值不回显）';
  console.error(JSON.stringify({ ok: false, schema: 'brickkit-physical-batch-error/1', errors: [issue(safeCode, safeMsg)] }));
  return 2;
}

function parse(argv) {
  // 顶层 --help/-h 与 `audit --help`/`digest --help` 都视为 help；其余位置按参数解析。
  const first = argv[0];
  if (first === '--help' || first === '-h') {
    return { command: null, root: null, record: null, flags: [], unknown: [], duplicate: [], help: true, positional: [], rawCount: argv.length };
  }
  const [command, ...rest] = argv;
  const options = { command: command || null, root: null, record: null, flags: [], unknown: [], duplicate: [], help: false, positional: [], rawCount: argv.length };
  const valueFlags = new Map([['--root', 'root'], ['--record', 'record']]);
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }
    if (valueFlags.has(arg)) {
      const key = valueFlags.get(arg);
      options.flags.push(key);
      if (options[key] !== null) options.duplicate.push(codeFor(arg));
      const value = rest[++i];
      if (value === undefined || value === '' || value.startsWith('--')) {
        if (options[key] === null) options.unknown.push(`missing:${codeFor(arg)}`);
        continue;
      }
      options[key] = value;
    } else if (arg.startsWith('-')) {
      options.unknown.push(`unknown-option:${codeFor(arg)}`);
    } else {
      options.positional.push('value');
    }
  }
  return options;
}

/** 把参数名映射为固定安全码，绝不回显原始参数文本。 */
function codeFor(flag) {
  if (flag === '--root') return 'root';
  if (flag === '--record') return 'record';
  if (flag === '--help' || flag === '-h') return 'help';
  return 'other';
}

/** 只读单份清点表，输出可回填的 evidence.digest；不写回、不回显路径/人员/原始内容。 */
export function digestRecord(record) {
  const errors = [];
  if (!isRecord(record)) {
    return { schema: DIGEST_SCHEMA, ok: false, errors: [issue('record-not-object', '清点表必须是 JSON 对象')], digest: null };
  }
  const objectId = record.objectId;
  const batchId = record.batchId;
  const refs = isRecord(record.evidence) ? record.evidence.refs : undefined;
  const objectIdOk = typeof objectId === 'string' && SAFE_META.test(objectId) && !objectId.includes('..');
  const batchIdOk = typeof batchId === 'string' && SAFE_META.test(batchId) && !batchId.includes('..');
  if (!objectIdOk) errors.push(issue('object-id-invalid', 'objectId 必须是非空安全标识符'));
  if (!batchIdOk) errors.push(issue('batch-id-invalid', 'batchId 必须是非空安全标识符（=familyId）'));
  if (!Array.isArray(refs) || refs.length === 0) {
    errors.push(issue('evidence-refs-missing', 'evidence.refs 必须是非空数组'));
  } else {
    const seenIds = new Set();
    const seenSha = new Set();
    for (const ref of refs) {
      if (!isRecord(ref)) {
        errors.push(issue('evidence-ref-invalid', 'evidence.refs[] 必须是对象（photoId + sha256）'));
        continue;
      }
      if (typeof ref.photoId !== 'string' || ref.photoId === '') {
        errors.push(issue('evidence-ref-missing', 'evidence.refs[].photoId 不能为空'));
        continue;
      }
      if (!SAFE_META.test(ref.photoId) || ref.photoId.includes('..')) {
        errors.push(issue('evidence-ref-invalid', 'photoId 必须是安全标识符'));
        continue;
      }
      if (typeof ref.sha256 !== 'string' || !HEX64.test(ref.sha256)) {
        errors.push(issue('evidence-ref-sha-invalid', 'sha256 必须是 64 位小写 SHA-256'));
        continue;
      }
      if (seenIds.has(ref.photoId)) errors.push(issue('evidence-ref-duplicate', '同一 photoId 重复'));
      if (seenSha.has(ref.sha256)) errors.push(issue('evidence-sha-duplicate', '同一 sha256 重复（换名/重复不构成独立证据）'));
      seenIds.add(ref.photoId);
      seenSha.add(ref.sha256);
    }
  }
  if (errors.length > 0) {
    return { schema: DIGEST_SCHEMA, ok: false, errors: mergeIssues(errors), digest: null };
  }
  const digest = computeEvidenceDigest({ objectId, batchId, refs });
  if (typeof digest !== 'string' || !HEX64.test(digest)) {
    return { schema: DIGEST_SCHEMA, ok: false, errors: [issue('digest-unavailable', '引用集合不合法，无法生成摘要')], digest: null };
  }
  return {
    schema: DIGEST_SCHEMA,
    ok: true,
    errors: [],
    digest,
    refCount: refs.length,
    note: '该摘要只绑定记录内 objectId/batchId 与公开引用；哈希自洽不等于外部真实性。',
  };
}

function readJsonFile(file, limit = SLOT_FILE_LIMIT) {
  const abs = path.resolve(file);
  const st = fs.lstatSync(abs);
  if (st.isSymbolicLink() || !st.isFile()) throw new Error('not-regular');
  if (st.size > limit) throw new Error('too-large');
  return JSON.parse(fs.readFileSync(abs, 'utf8'));
}

async function loadCheckCapture() {
  const mod = await import('./physical-capture.mjs');
  return mod.checkCapture;
}

function output(value, exitCode) {
  console.log(JSON.stringify(value, null, 2));
  return exitCode;
}

/** 任何非预期/程序错误都包装成脱敏 JSON（不打印堆栈、路径、输入值）。 */
function safeError(err) {
  const code = err === null || err === undefined ? 'unexpected-error' : 'unexpected-error';
  return { ok: false, schema: REPORT_SCHEMA, errors: [issue(code, '程序或输入处理异常（不显示堆栈、路径或输入值）')] };
}

async function main() {
  const rawArgs = process.argv.slice(2);
  const options = parse(rawArgs);
  // 单独 --help（无其它参数/选项）退出 0；与其它任何参数混用一律按用法错误，且不泄漏真实参数值。
  if (options.help) {
    const alone = (rawArgs.length === 1 && (rawArgs[0] === '--help' || rawArgs[0] === '-h'))
      || (rawArgs.length === 2 && (rawArgs[0] === 'audit' || rawArgs[0] === 'digest') && (rawArgs[1] === '--help' || rawArgs[1] === '-h'));
    if (alone) {
      console.log(USAGE);
      return 0;
    }
    return usageError(options.unknown.length ? 'usage-invalid' : 'usage-help-mixed');
  }
  if (options.command === null || (options.command !== 'audit' && options.command !== 'digest')) {
    return usageError('usage-unknown-command');
  }
  if (options.duplicate.length) return usageError('usage-option-duplicate');
  if (options.positional.length || options.unknown.length) {
    return usageError(options.unknown.some((u) => u.startsWith('missing:')) ? 'usage-option-missing' : 'usage-invalid');
  }
  if (options.command === 'digest') {
    if (options.flags.includes('root')) return usageError('usage-option-not-allowed');
    if (options.record === null) return usageError('usage-option-missing');
    try {
      const record = readJsonFile(options.record);
      const result = digestRecord(record);
      return output(result, result.ok ? 0 : 2);
    } catch {
      return output({ schema: DIGEST_SCHEMA, ok: false, errors: [issue('record-unreadable', '清点表无法读取或解析（不回显路径）')], digest: null }, 2);
    }
  }
  // audit
  if (options.flags.includes('record')) return usageError('usage-option-not-allowed');
  if (options.root === null) return usageError('usage-option-missing');
  let checkCapture;
  try {
    checkCapture = await loadCheckCapture();
  } catch {
    return output({
      schema: REPORT_SCHEMA, ok: false,
      errors: [issue('batch-check-unavailable', '49B checkCapture 模块不可用（不可当作待采集）')],
      plan: null, categories: [], slots: [], summary: null, isolation: null, policy: null,
    }, 2);
  }
  if (typeof checkCapture !== 'function') {
    return output({
      schema: REPORT_SCHEMA, ok: false,
      errors: [issue('batch-check-unavailable', '49B checkCapture 未导出 checkCapture（不可当作待采集）')],
      plan: null, categories: [], slots: [], summary: null, isolation: null, policy: null,
    }, 2);
  }
  let report;
  try {
    report = auditBatch({ root: options.root, checkCapture });
  } catch {
    return output(safeError(), 2);
  }
  let exit = 2;
  if (report && report.summary !== null && Array.isArray(report.errors)) {
    if (report.errors.length > 0) exit = 2;
    else if (report.summary.status === 'dev-ready') exit = 0;
    else if (report.summary.invalid > 0) exit = 2;
    else exit = 4;
  }
  return output(report, exit);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // 程序级错误不吞掉：以脱敏 JSON + exit 2 报告，不打印堆栈。
  Promise.resolve(main()).then((code) => { process.exitCode = code; }).catch(() => {
    try {
      console.log(JSON.stringify(safeError(), null, 2));
    } catch {
      // 输出失败时也保持脱敏
    }
    process.exitCode = 2;
  });
}
