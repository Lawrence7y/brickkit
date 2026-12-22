#!/usr/bin/env node
/**
 * Phase 49A：首批实物采集计划与空白采集包生成器。
 *
 * 只从 import.meta.url 定位计划文件与既有 createIntakeTemplate；
 * 只创建用户指定的一个全新目录，不读照片/留出/账本，不覆盖或填补既有路径。
 *
 * 命令：
 *   node tools/physical-kit.mjs init --out <不存在的新目录>
 *   node tools/physical-kit.mjs --help
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createIntakeTemplate } from './structure-intake.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLAN_PATH = path.join(HERE, '..', 'bench', 'fixtures', 'physical-plan.v1.json');
const PLAN_SCHEMA = 'brickkit-physical-plan/1';
const CAPTURE_SCHEMA = 'brickkit-physical-capture/1';
const INIT_SCHEMA = 'brickkit-physical-kit-init/1';

// 类别顺序与配额固定：dev 合计 20、holdout 建议合计 10。
const CATEGORY_ORDER = ['stack', 'building', 'vehicle', 'figure', 'snot', 'mechanism'];
const CATEGORY_LABELS = {
  stack: '简单堆叠与对称结构',
  building: '房屋与建筑',
  vehicle: '汽车与飞机',
  figure: '动物与人物',
  snot: '侧装结构与机甲',
  mechanism: '复杂可动机构',
};
const EXPECTED_DEV = { stack: 4, building: 3, vehicle: 4, figure: 3, snot: 3, mechanism: 3 };
const EXPECTED_HOLDOUT = { stack: 2, building: 2, vehicle: 2, figure: 1, snot: 2, mechanism: 1 };
const DEV_TOTAL = 20;
const HOLDOUT_TOTAL = 10;

// 默认照片行：id / kind / role。机制类另加机关开合两行。
const BASE_PHOTOS = [
  { id: 'flat_0', kind: 'exterior', role: 'appearance' },
  { id: 'flat_90', kind: 'exterior', role: 'appearance' },
  { id: 'flat_180', kind: 'exterior', role: 'appearance' },
  { id: 'flat_270', kind: 'exterior', role: 'appearance' },
  { id: 'top', kind: 'exterior', role: 'appearance' },
  { id: 'bottom', kind: 'bottom', role: 'appearance' },
  { id: 'explode_01', kind: 'detail', role: 'exploded' },
  { id: 'spread', kind: 'detail', role: 'exploded' },
];
const MECHANISM_PHOTOS = [
  { id: 'closed', kind: 'detail', role: 'detail' },
  { id: 'open', kind: 'detail', role: 'detail' },
];

const isRecord = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v) && !ArrayBuffer.isView(v);
const issue = (code, msg) => ({ code, msg });

/** 严格校验计划：schema、类别顺序/标签/配额、20 个开发槽的连续一致性。 */
export function validatePlan(plan) {
  const errors = [];
  if (!isRecord(plan)) return { ok: false, errors: [issue('plan-not-object', '计划不是对象')] };
  if (plan.schema !== PLAN_SCHEMA) errors.push(issue('plan-schema', '计划 schema 不匹配'));
  if (!Array.isArray(plan.categories)) {
    errors.push(issue('plan-categories', '计划缺少 categories 数组'));
  } else {
    if (plan.categories.length !== CATEGORY_ORDER.length) {
      errors.push(issue('plan-category-count', '类别数量不是 6'));
    }
    plan.categories.forEach((cat, i) => {
      if (!isRecord(cat)) { errors.push(issue('plan-category-shape', `第 ${i + 1} 个类别不是对象`)); return; }
      const expectedId = CATEGORY_ORDER[i];
      if (cat.id !== expectedId) errors.push(issue('plan-category-id', `第 ${i + 1} 个类别 id/顺序不符`));
      if (cat.label !== CATEGORY_LABELS[cat.id]) errors.push(issue('plan-category-label', `类别 ${cat.id} 的 label 不符`));
      if (cat.dev !== EXPECTED_DEV[cat.id]) errors.push(issue('plan-category-dev', `类别 ${cat.id} 的 dev 配额不符`));
      if (cat.holdout !== EXPECTED_HOLDOUT[cat.id]) errors.push(issue('plan-category-holdout', `类别 ${cat.id} 的 holdout 配额不符`));
    });
    const devSum = plan.categories.reduce((sum, cat) => sum + (isRecord(cat) && Number.isInteger(cat.dev) ? cat.dev : 0), 0);
    const holdoutSum = plan.categories.reduce((sum, cat) => sum + (isRecord(cat) && Number.isInteger(cat.holdout) ? cat.holdout : 0), 0);
    if (devSum !== DEV_TOTAL) errors.push(issue('plan-dev-total', `dev 配额合计不是 ${DEV_TOTAL}`));
    if (holdoutSum !== HOLDOUT_TOTAL) errors.push(issue('plan-holdout-total', `holdout 配额合计不是 ${HOLDOUT_TOTAL}`));
  }
  if (!Array.isArray(plan.slots)) {
    errors.push(issue('plan-slots', '计划缺少 slots 数组'));
  } else {
    if (plan.slots.length !== DEV_TOTAL) errors.push(issue('plan-slot-count', `开发槽数量不是 ${DEV_TOTAL}`));
    const counts = Object.fromEntries(CATEGORY_ORDER.map((id) => [id, 0]));
    let contiguous = true;
    let lastCategory = null;
    plan.slots.forEach((slot, i) => {
      if (!isRecord(slot)) { errors.push(issue('plan-slot-shape', `第 ${i + 1} 个槽不是对象`)); contiguous = false; return; }
      const expectedId = `D${String(i + 1).padStart(2, '0')}`;
      if (slot.id !== expectedId) errors.push(issue('plan-slot-id', `第 ${i + 1} 个槽 id 不连续`));
      if (!Object.hasOwn(counts, slot.category)) {
        errors.push(issue('plan-slot-category', `槽 ${slot.id} 的 category 非法`));
        contiguous = false;
        return;
      }
      counts[slot.category] += 1;
      if (lastCategory !== null && slot.category !== lastCategory && counts[lastCategory] !== EXPECTED_DEV[lastCategory]) {
        contiguous = false;
      }
      lastCategory = slot.category;
    });
    if (contiguous && lastCategory !== null && counts[lastCategory] !== EXPECTED_DEV[lastCategory]) contiguous = false;
    if (!contiguous) errors.push(issue('plan-slots-not-contiguous', '开发槽未按类别连续分配'));
    for (const id of CATEGORY_ORDER) {
      if (counts[id] !== EXPECTED_DEV[id]) errors.push(issue('plan-slot-quota', `类别 ${id} 的槽数与 dev 配额不符`));
    }
  }
  return { ok: errors.length === 0, errors };
}

function loadPlan() {
  const plan = JSON.parse(fs.readFileSync(PLAN_PATH, 'utf8'));
  const check = validatePlan(plan);
  if (!check.ok) {
    const err = new Error('plan-invalid');
    err.code = 'plan-invalid';
    err.details = check.errors;
    throw err;
  }
  return plan;
}

/** 照片行：所有实测角度/哈希/审核默认空或 false，不得默认已核验。 */
function photoRow({ id, kind, role }) {
  return {
    id,
    file: '',
    kind,
    role,
    azimuth: null,
    elevation: null,
    roll: null,
    poseSource: '',
    sha256: '',
    maskReviewed: false,
    review: { reviewer: '', date: '', subject: false, background: false, details: false, scale: false },
  };
}

/** 单开发槽采集草稿：真值等级 none，无对象身份、无日期、无默认通过标记。 */
function captureFor(slot) {
  const rows = [...BASE_PHOTOS];
  if (slot.category === 'mechanism') rows.push(...MECHANISM_PHOTOS);
  return {
    schema: CAPTURE_SCHEMA,
    slotId: slot.id,
    category: slot.category,
    split: 'dev',
    sourceType: 'real-photo',
    objectId: '',
    familyId: '',
    capturedAt: '',
    expectedDims: { xStuds: null, zStuds: null, yPlates: null },
    scaleReferenceNote: '',
    bottomMissingReason: '',
    truth: { level: 'none', source: '' },
    photos: rows.map(photoRow),
  };
}

/** 从既有 createIntakeTemplate 生成空白清点表；清空占位值、来源/等级与 digest。 */
function blankIntake() {
  const t = createIntakeTemplate();
  t.recordId = '';
  t.counterAlias = '';
  t.objectId = '';
  t.batchId = '';
  t.source = '';
  t.evidence.digest = '';
  t.truth.level = '';
  t.truth.annotatedAt = '';
  return t;
}

const README = `# 首批实物采集包（开发组）

本包只含开发组 20 个工作槽 \`dev/D01/\` 至 \`dev/D20/\`。D01 等只是工作槽编号，
不是 objectId / familyId。每个槽内 \`photos/\` 为空，\`capture.json\` 与两份
\`count-*.json\` 均为空白草稿，所有实测值、真值与审核均未填写。

以下命令均从项目根目录执行；示例把采集包放在项目根下的 \`physical-collection/\` 目录。

## 四个操作命令

1. \`node tools/physical-kit.mjs init --out physical-collection\`
   ——生成空采集包（本包已按此方式生成）。

2. 先算哈希再检查（顺序不可颠倒）：
   \`node tools/physical-capture.mjs hashes --slot physical-collection/dev/D01\`
   \`node tools/physical-capture.mjs check --slot physical-collection/dev/D01\`
   照片放进槽的 \`photos/\` 目录，\`capture.json\` 中每行的 \`file\` 填相对槽目录的路径，
   例如 \`photos/flat_0.jpg\`；哈希由 \`hashes\` 输出后人工回填，不得猜机位或默认通过。

3. \`node tools/physical-batch.mjs audit --root physical-collection\`
   ——审计 20 套开发批次是否齐备。另可用
   \`node tools/physical-batch.mjs digest --record physical-collection/dev/D01/count-a.json\`
   取得 evidence.digest 供人工回填。

4. \`node tools/structure-intake.mjs template\`
   ——取得空白盲录表，供两名清点者各自复制填写。

以上检查工具均只读，不写回任何既有记录。

## 清点者分工与管理员确认

两名清点者独立盲录：各自复制一份空白清点表，不共用 recordId / counterAlias /
evidence.digest，不互相查看结果。双录完成后，由管理员手动核对并确认每个采集草稿的
\`truth\` 字段，再运行第 3 步的批次 \`audit\`；工具不得自动抬级或自动确认任何真值。

## 隔离组（10 个名额）

隔离组的 10 个名额不包含在本包内，也不生成任何留出记录或存放照片的目录。
由保管人整族隔离封存：同一实物的所有拍摄批次与近似变体必须在采集前划入同一族，
保管人不得向开发组提供留出内容（照片、真值、清单、familyId 等）。
封存信息与留出清单按 docs/holdout-run-protocol.md 及
docs/eval-dataset-collection-checklist.md §5.1 另行登记，本包不打开也不据此宣称任何验收结果。
`;

const writeJson = (file, value) => fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');

/** 校验 --out：必须是不存在的新路径、无 '..' 穿越、且各已存在父级不是符号链接。 */
function validateOut(raw) {
  if (!raw || typeof raw !== 'string') return { ok: false, error: issue('out-missing', '缺少 --out') };
  if (raw.includes('..')) return { ok: false, error: issue('out-traversal', '--out 不能包含 .. 目录穿越') };
  const abs = path.resolve(raw);
  // 逐段检查已存在的父目录，拒绝符号链接（不读取链接目标）。
  let cur = path.parse(abs).root;
  const parts = abs.slice(cur.length).split(path.sep).filter(Boolean);
  for (const part of parts) {
    cur = path.join(cur, part);
    let st;
    try { st = fs.lstatSync(cur); } catch (err) {
      if (err.code === 'ENOENT') continue;
      return { ok: false, error: issue('out-unreadable', '--out 路径不可判定') };
    }
    if (st.isSymbolicLink()) return { ok: false, error: issue('out-symlink', '--out 路径含符号链接') };
  }
  // 目标本身无论文件、目录还是悬空链接都必须不存在。
  try {
    fs.lstatSync(abs);
    return { ok: false, error: issue('out-exists', '--out 目标已存在') };
  } catch (err) {
    if (err.code !== 'ENOENT') return { ok: false, error: issue('out-unreadable', '--out 目标不可判定') };
  }
  return { ok: true, abs };
}

/** 创建完整空包。只写自建的新目录，不覆盖或填补任何既有路径。 */
export function initPackage(rawOut) {
  const check = validateOut(rawOut);
  if (!check.ok) return { ok: false, errors: [check.error] };
  let plan;
  try { plan = loadPlan(); } catch (err) {
    return { ok: false, errors: [issue(err.code || 'plan-invalid', '计划文件不可用')] };
  }
  const root = check.abs;
  try {
    // 用递归关闭的 mkdir 保证目标必须新建；若竞态已存在则失败退出。
    fs.mkdirSync(root, { recursive: false });
    try {
      // 计划文件内容逐字节取自 fixture，保证精确一致。
      fs.copyFileSync(PLAN_PATH, path.join(root, 'plan.json'));
      fs.writeFileSync(path.join(root, 'README.md'), README, 'utf8');
      const devRoot = path.join(root, 'dev');
      fs.mkdirSync(devRoot, { recursive: false });
      for (const slot of plan.slots) {
        const slotDir = path.join(devRoot, slot.id);
        fs.mkdirSync(slotDir, { recursive: false });
        fs.mkdirSync(path.join(slotDir, 'photos'), { recursive: false });
        writeJson(path.join(slotDir, 'capture.json'), captureFor(slot));
        const blank = blankIntake();
        writeJson(path.join(slotDir, 'count-a.json'), blank);
        writeJson(path.join(slotDir, 'count-b.json'), blank);
      }
    } catch (err) {
      // 仅在本次自建目录内发生写入错误时清理，不触碰其他路径。
      fs.rmSync(root, { recursive: true, force: true });
      throw err;
    }
  } catch {
    return { ok: false, errors: [issue('init-failed', '采集包创建失败（目标须为不存在的新目录）')] };
  }
  return {
    schema: INIT_SCHEMA,
    ok: true,
    slots: plan.slots.length,
    categories: plan.categories.length,
    holdoutQuota: HOLDOUT_TOTAL,
  };
}

const USAGE = `用法：
  node tools/physical-kit.mjs init --out <不存在的新目录>
  node tools/physical-kit.mjs --help

只创建指定的全新采集包；不覆盖既有路径，不读照片/留出/账本。`;

function parse(argv) {
  const [command, ...rest] = argv;
  const options = { command: command || 'help', out: null, unknown: [], duplicate: [] };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === '--out') {
      if (options.out !== null) options.duplicate.push(arg);
      const value = rest[++i];
      if (!value || value.startsWith('--')) { options.unknown.push(arg); continue; }
      options.out = value;
    } else {
      options.unknown.push(arg);
    }
  }
  return options;
}

function output(value) {
  console.log(JSON.stringify(value, null, 2));
  return value.ok === false ? 2 : 0;
}

/** 用法错误统一输出通用 JSON，绝不回显命令、参数、值或路径。 */
function usageError() {
  console.log(JSON.stringify({ ok: false, errors: [{ code: 'usage-error', msg: '用法错误' }] }, null, 2));
  return 2;
}

function main() {
  const argv = process.argv.slice(2);
  const options = parse(argv);
  const isHelp = options.command === 'help' || options.command === '--help' || options.command === '-h';
  // 任何未知/重复/多余参数（含 help 加无关参数）都先按用法错误处理。
  if (options.unknown.length || options.duplicate.length || (isHelp && options.out !== null)) {
    return usageError();
  }
  if (isHelp) {
    console.log(USAGE);
    return 0;
  }
  if (options.command === 'init') {
    if (options.out === null) return usageError();
    return output(initPackage(options.out));
  }
  return usageError();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
