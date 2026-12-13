/**
 * 17-E 可行替换题（mode:'feasible'）的题面装配与答案编译。
 *
 * 本模块是纯函数：不读盘、不拟合、不渲染，也不相信任何外部传入的三维事实。
 * 输入只有 A（`detectFeasibleChoices`）的私有候选和引擎自己算出的照片身份；
 * 输出是公开题面（二维视图 + A/B/?）、渲染任务（B 用）和 setId。
 *
 * 三条硬约束：
 *   1. 公开题面不出现 region、坐标、件号、真实 parts、来源身份或基线标记；
 *   2. A/B 顺序由内容摘要 deterministically 打散，A 不是固定答案，但同样输入必然同样顺序；
 *   3. 选择替换才生成 `scope:'local-surfaces'` 的 v2 观察清单；选择原件只进 `kept`，绝不写成改变原件的观察。
 */
import { hashOf } from '../../diff-provenance.js';
import { normalizeObservationRegion } from '../vlm/observation-priors.js';
import { compileChoiceAnswers } from './questions.js';

export const FEASIBLE_FORMAT = 'brickkit-photo-choices';
export const FEASIBLE_VERSION = '3.0';
export const FEASIBLE_MODE = 'feasible';
/** 只有普通件：逐件、同层同高同颜色、无斜面/拱/台阶等特殊轮廓。 */
export const FEASIBLE_KINDS = Object.freeze(['box', 'round', 'plate', 'tile']);
export const UNSURE_OPTION = Object.freeze({ id: '?', kind: null, label: '不确定' });

const LABELS = Object.freeze({ box: '长方体砖', round: '圆形件', plate: '凸点薄板', tile: '光面板' });
const AXES = ['x', 'y', 'z'];
const KIND_SET = new Set(FEASIBLE_KINDS);
const SIDE_FIELDS = ['kind', 'parts'];
const CANDIDATE_FIELDS = ['region', 'views', 'original', 'alternative'];
const VIEW_FIELDS = ['photoId', 'rectNorm', 'targetRectNorm', 'az', 'el', 'roll'];
const MAX_PARTS = 64;
const MAX_VIEWS = 3;
const EPS = 1e-9;

const isInt = (value) => Number.isSafeInteger(value);
const isFiniteNumber = (value) => typeof value === 'number' && Number.isFinite(value);
const nonEmpty = (value) => typeof value === 'string' && value.trim() !== '';
const fail = (code, error, warnings = []) => ({ ok: false, code, error, warnings });
const invalid = (error) => ({ ok: false, code: 'choice-answer-invalid', error });

function gridOf(dims) {
  const grid = { x: dims?.xStuds, y: dims?.yPlates, z: dims?.zStuds };
  return AXES.every((axis) => isInt(grid[axis]) && grid[axis] >= 1) ? grid : null;
}

/** 归一化到 v2 口径：单格轴写标量，多格轴写闭区间。越界、缺轴、多余字段一律判非法。 */
function canonicalRegion(region, grid) {
  if (!region || typeof region !== 'object' || Array.isArray(region)) return null;
  if (Object.keys(region).some((key) => !AXES.includes(key))) return null;
  const normalized = normalizeObservationRegion(region);
  if (!normalized?.bounded || !normalized.box) return null;
  const out = {};
  for (const axis of AXES) {
    const lo = normalized.box[`${axis}0`];
    const hi = normalized.box[`${axis}1`];
    if (!isInt(lo) || !isInt(hi) || lo < 0 || hi > grid[axis] || hi <= lo) return null;
    out[axis] = hi - lo === 1 ? lo : [lo, hi - 1];
  }
  return out;
}

function halfOpen(region) {
  const box = {};
  for (const axis of AXES) {
    const value = region[axis];
    box[`${axis}0`] = isInt(value) ? value : value[0];
    box[`${axis}1`] = isInt(value) ? value + 1 : value[1] + 1;
  }
  return box;
}

const intersects = (a, b) => AXES.every((axis) => a[`${axis}0`] < b[`${axis}1`] && b[`${axis}0`] < a[`${axis}1`]);

/** 原照片未旋转画面里的归一化 [左, 上, 宽, 高]；与 V3 视图同口径。 */
function canonicalRect(rect) {
  if (!Array.isArray(rect) || rect.length !== 4 || !rect.every(isFiniteNumber)) return null;
  const [x, y, w, h] = rect;
  if (x < 0 || x >= 1 || y < 0 || y >= 1 || w <= 0 || w > 1 || h <= 0 || h > 1) return null;
  if (x + w > 1 + EPS || y + h > 1 + EPS) return null;
  return [x, y, w, h];
}

const overlapWidth = (a, b) => Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0]);
const overlapHeight = (a, b) => Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1]);

/** 角标框必须真的落在裁切画面内，否则渲染出来的题面看不出被问的是哪块表面。 */
function viewsOf(views, photoById) {
  if (!Array.isArray(views) || views.length < 1 || views.length > MAX_VIEWS) return null;
  const out = [];
  const seen = new Set();
  for (const view of views) {
    if (!view || typeof view !== 'object' || Array.isArray(view)) return null;
    if (Object.keys(view).some((key) => !VIEW_FIELDS.includes(key))) return null;
    const photo = photoById.get(view.photoId);
    if (!photo || seen.has(view.photoId)) return null;
    seen.add(view.photoId);
    const rectNorm = canonicalRect(view.rectNorm);
    const targetRectNorm = canonicalRect(view.targetRectNorm);
    if (!rectNorm || !targetRectNorm) return null;
    if (overlapWidth(rectNorm, targetRectNorm) <= 0 || overlapHeight(rectNorm, targetRectNorm) <= 0) return null;
    const { az, el, roll } = view;
    if (![az, el, roll].every(isFiniteNumber) || az < 0 || az > 360 || Math.abs(el) > 90) return null;
    // az/el/roll 是该视角**实际采用**的机位（网格里可能是滚转共识/标定后的 adoptedPose），
    // 不必逐位等于清单声明值；渲染回原片就靠这里的 roll 逆旋，因此只校验数值范围。
    out.push({ photoId: view.photoId, rectNorm, targetRectNorm, az, el, roll });
  }
  return out;
}

/** 侧边只留 {kind, parts}：候选里的其它字段一律不信任、不进摘要、不进题面。 */
function sideOf(side) {
  if (!side || typeof side !== 'object' || Array.isArray(side)) return null;
  if (Object.keys(side).some((key) => !SIDE_FIELDS.includes(key))) return null;
  if (!KIND_SET.has(side.kind)) return null;
  if (!Array.isArray(side.parts) || !side.parts.length || side.parts.length > MAX_PARTS) return null;
  const parts = [];
  for (const part of side.parts) {
    if (!part || typeof part !== 'object' || Array.isArray(part)) return null;
    if (!nonEmpty(part.part)) return null;
    if (!Array.isArray(part.at) || part.at.length !== 3 || !part.at.every(isFiniteNumber)) return null;
    parts.push(structuredClone(part));
  }
  return { kind: side.kind, parts };
}

const partKey = (part) => hashOf([part.part, part.at, part.rot ?? 0, part.color ?? null]);

/**
 * A/B 顺序的确定性打散：摘要绑定题号与整道题的内容（区域、视图、两侧零件），
 * 因此同一题永远同序，但基线不会固定落在 A。
 */
export function feasibleOptionOrder(candidate, taskId) {
  const digest = hashOf({
    scope: 'feasible-option-order',
    taskId,
    region: candidate.region,
    views: candidate.views,
    original: candidate.original,
    alternative: candidate.alternative,
  });
  return parseInt(digest.slice(0, 8), 16) % 2 === 1 ? 'alternative-first' : 'original-first';
}

/**
 * 装配题面。失败返回 {ok:false,code,error,warnings}，成功返回
 * {ok:true,setId,warnings,publicSet,privateSet,renderTasks}。
 * 单个候选不合法时只跳过该题并记一条警告，绝不放宽条件补题数。
 */
export function assembleFeasibleTasks({ candidates, dims, photos, maxTasks = 6 } = {}) {
  const warnings = [];
  const grid = gridOf(dims);
  if (!grid) return fail('choice-dims-invalid', '生成可行替换题需要已标定的三轴尺寸', warnings);
  if (!isInt(maxTasks) || maxTasks < 1 || maxTasks > 12) {
    return fail('choice-max-tasks-invalid', 'maxTasks 必须是 1 到 12 的整数', warnings);
  }
  const photoById = new Map();
  for (const photo of Array.isArray(photos) ? photos : []) {
    const sha256 = typeof photo?.sha256 === 'string' ? photo.sha256.toLowerCase() : '';
    if (!nonEmpty(photo?.id) || photoById.has(photo.id) || !/^[0-9a-f]{64}$/.test(sha256)) {
      return fail('choice-photos-invalid', '照片必须有唯一 id 和图像 SHA-256', warnings);
    }
    photoById.set(photo.id, {
      id: photo.id,
      sha256,
      azimuth: photo.azimuth ?? null,
      elevation: photo.elevation ?? null,
      roll: photo.roll ?? 0,
    });
  }
  if (!photoById.size) return fail('choice-photos-invalid', '需要至少一张有图像摘要的照片', warnings);
  // 照片列表顺序、路径和备注都不影响摘要。
  const photoList = [...photoById.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const chosen = [];
  const usedParts = new Set();
  const boxes = [];
  const drop = (index, msg) => warnings.push({
    code: 'choice-feasible-candidate-invalid', msg: `第 ${index + 1} 个候选已跳过：${msg}`,
  });
  for (const [index, candidate] of (Array.isArray(candidates) ? candidates : []).entries()) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
      drop(index, '候选不是对象');
      continue;
    }
    if (Object.keys(candidate).some((key) => !CANDIDATE_FIELDS.includes(key))) {
      drop(index, '候选含协议外的私有字段');
      continue;
    }
    const region = canonicalRegion(candidate.region, grid);
    if (!region) {
      drop(index, 'region 不是网格内的三轴 v2 闭区间');
      continue;
    }
    const views = viewsOf(candidate.views, photoById);
    if (!views) {
      drop(index, 'views 缺少真实照片、有效归一化矩形或与照片一致的机位');
      continue;
    }
    const original = sideOf(candidate.original);
    const alternative = sideOf(candidate.alternative);
    if (!original || !alternative || original.kind === alternative.kind) {
      drop(index, 'original/alternative 必须是两种不同的普通件家族且带真实坐标零件');
      continue;
    }
    const box = halfOpen(region);
    if (boxes.some((other) => intersects(other, box))) {
      drop(index, '区域与其他题重叠');
      continue;
    }
    const keys = [...original.parts, ...alternative.parts].map(partKey);
    if (keys.some((key) => usedParts.has(key))) {
      drop(index, '重复使用同一原件');
      continue;
    }
    keys.forEach((key) => usedParts.add(key));
    boxes.push(box);
    chosen.push({ region, views, original, alternative });
    if (chosen.length >= maxTasks) break;
  }
  if (!chosen.length) return fail('choice-no-feasible-options', '没有同时满足基线、替换与照片证据的可行题', warnings);

  const tasks = chosen.map((candidate, index) => {
    const taskId = `Q${index + 1}`;
    const order = feasibleOptionOrder(candidate, taskId);
    const sides = order === 'alternative-first'
      ? [['alternative', candidate.alternative], ['original', candidate.original]]
      : [['original', candidate.original], ['alternative', candidate.alternative]];
    const options = sides.map(([side, value], i) => ({ id: 'AB'[i], side, kind: value.kind, parts: value.parts }));
    return { taskId, ...candidate, options };
  });

  // 私有题集只在服务端流转：region、视图和两侧真实零件各只构造一次（sideOf 里已复制），
  // 公开题面与渲染任务都从同一份对象派生，不再重复拷贝。
  const privateTasks = tasks.map(({ taskId, region, views, options }) => ({ taskId, region, views, options }));
  const setId = hashOf({
    format: FEASIBLE_FORMAT,
    version: FEASIBLE_VERSION,
    mode: FEASIBLE_MODE,
    dims: { xStuds: grid.x, yPlates: grid.y, zStuds: grid.z },
    maxTasks,
    photos: photoList,
    tasks: privateTasks,
  });
  const base = { format: FEASIBLE_FORMAT, version: FEASIBLE_VERSION, mode: FEASIBLE_MODE, setId };
  return {
    ok: true,
    setId,
    warnings,
    privateSet: { ...base, tasks: privateTasks },
    publicSet: {
      ...base,
      tasks: privateTasks.map(({ taskId, views, options }) => ({
        taskId,
        views: views.map(({ photoId, rectNorm }) => ({ photoId, rectNorm: [...rectNorm] })),
        options: [...options.map(({ id, kind }) => ({ id, kind, label: LABELS[kind] })), { ...UNSURE_OPTION }],
      })),
    },
    // B 只拿同一视角的照片局部和两个候选的真实几何；? 不带 parts。
    renderTasks: privateTasks.map(({ taskId, views, options }) => ({
      taskId,
      views,
      options: [...options.map(({ id, kind, parts }) => ({ id, kind, parts })), { id: '?', kind: null }],
    })),
  };
}

/**
 * 编译答案。严格校验沿用 `compileChoiceAnswers`（未知/重复/越权答案、confidence 范围、
 * 跨题集 setId 一律整批拒绝），随后按选项归属拆成 kept 与替换观察。
 */
export function compileFeasibleAnswers(input) {
  const { privateSet, setId, answers } = input ?? {};
  if (input !== null && typeof input === 'object' && !Array.isArray(input)
    && Object.keys(input).some((key) => !['privateSet', 'setId', 'answers'].includes(key))) {
    return invalid('请仅提交 setId 和 answers 数组');
  }
  if (privateSet?.format !== FEASIBLE_FORMAT || privateSet?.version !== FEASIBLE_VERSION
    || privateSet?.mode !== FEASIBLE_MODE || !Array.isArray(privateSet.tasks) || !privateSet.tasks.length
    || !nonEmpty(setId) || setId !== privateSet.setId) {
    return { ok: false, code: 'choice-set-mismatch', error: '题集与当前照片、机位或尺寸不匹配，请重新获取选择题' };
  }
  if (!Array.isArray(answers)) return invalid('请仅提交 setId 和 answers 数组');

  const stripped = (tasks) => tasks.map(({ taskId, region, views, options }) => ({
    taskId,
    region,
    views: views.map(({ photoId, rectNorm }) => ({ photoId, rectNorm })),
    options: [...options.map(({ id, kind }) => ({ id, kind })), { id: '?', kind: null }],
  }));
  const compiled = compileChoiceAnswers({ choiceSet: { ...privateSet, tasks: stripped(privateSet.tasks) }, setId, answers });
  if (compiled.ok !== true) return compiled;

  const answered = new Map(answers.map((answer) => [answer.taskId, answer]));
  const skippedIds = new Set(compiled.skipped);
  const skipped = [], kept = [], replace = [];
  for (const task of privateSet.tasks) {
    if (skippedIds.has(task.taskId)) {
      skipped.push(task.taskId);
      continue;
    }
    const answer = answered.get(task.taskId);
    const option = task.options.find((item) => item.id === answer.optionId);
    if (!option) return invalid(`${task.taskId} 的 optionId 无效`);
    // 保留原件不是一条观察：只有选替换才进 v2。
    if (option.side === 'original') kept.push(task.taskId);
    else replace.push({ task, optionId: option.id, kind: option.kind, confidence: answer.confidence ?? 0.7 });
  }
  if (!replace.length) return { ok: true, mode: FEASIBLE_MODE, setId, observations: null, skipped, kept };

  const replacement = compileChoiceAnswers({
    choiceSet: {
      format: FEASIBLE_FORMAT, version: FEASIBLE_VERSION, setId,
      tasks: replace.map(({ task, optionId, kind }) => ({
        taskId: task.taskId,
        region: task.region,
        views: task.views.map(({ photoId, rectNorm }) => ({ photoId, rectNorm })),
        options: [{ id: optionId, kind }],
      })),
    },
    setId,
    answers: replace.map(({ task, optionId, confidence }) => ({ taskId: task.taskId, optionId, confidence })),
  });
  if (replacement.ok !== true) return replacement;
  if (!replacement.observations) return invalid('无法生成有效的 v2 表面观察');
  return { ok: true, mode: FEASIBLE_MODE, setId, observations: replacement.observations, skipped, kept };
}
