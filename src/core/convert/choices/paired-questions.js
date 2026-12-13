/**
 * 17-F 双向复核：同一批可测候选出成两份互为镜像的 A/B 题，答题时交叉编译。
 *
 * 两份题共用同一个 setId：私有题集永远是「正序」（A/B 由 `feasibleOptionOrder` 决定），
 * `reverse` 只交换公开题面与渲染任务两侧的内容——字母位置与 `?` 不变，所以同一组作答
 * 可以在两个方向上各自解释一次。只有两个方向都指向替换、且照片证据对该替换有正增益时
 * 才产出 `scope:'local-surfaces'` v2；任一侧保留、分歧、低置信或无视觉增益都不写盘。
 *
 * 纯函数：不读盘、不渲染、不重新拟合。证据只来自 A（`scorePhotoEvidence`），按候选下标
 * 严格对齐；缺证据、错序、非法分数一律当作「不可测」，绝不默认为支持。
 */
import { hashOf } from '../../diff-provenance.js';
import { normalizeObservationRegion } from '../vlm/observation-priors.js';
import {
  assembleFeasibleTasks, compileFeasibleAnswers,
  FEASIBLE_FORMAT, FEASIBLE_VERSION, FEASIBLE_MODE,
} from './feasible-questions.js';

/** 私有题集的模式：与普通 feasible 题集互不承认。 */
export const PAIRED_MODE = 'feasible-paired';
const AXES = ['x', 'y', 'z'];
const LETTERS = ['A', 'B', '?'];
const FLIPPED = Object.freeze({ A: 'B', B: 'A' });
const SCORE_EPS = 1e-9;

const invalid = (error) => ({ ok: false, code: 'choice-answer-invalid', error });
const nonEmpty = (value) => typeof value === 'string' && value.trim() !== '';

/** 不可测/缺证据的统一形状：分数未知就写 null，绝不用 0 假装比较过。 */
function unmeasurable() {
  return { measurable: false, supported: false, baselineScore: null, alternativeScore: null, gain: null, views: 0 };
}

/** A 的返回只在自洽时才被采信：两个分数在 [0,1]，gain 就是两者之差，
 * 而且声称可测就必须至少有一个参与比较的视角（views:0 的「可测」是坏记录）。 */
function normalizeEvidence(evidence) {
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) return unmeasurable();
  const { measurable, supported, baselineScore: baseline, alternativeScore: alternative, gain, views } = evidence;
  if (typeof measurable !== 'boolean' || typeof supported !== 'boolean') return unmeasurable();
  if (![baseline, alternative, gain].every((value) => typeof value === 'number' && Number.isFinite(value))) return unmeasurable();
  if (baseline < 0 || baseline > 1 || alternative < 0 || alternative > 1) return unmeasurable();
  if (Math.abs(gain - (alternative - baseline)) > SCORE_EPS) return unmeasurable();
  if (!Number.isSafeInteger(views) || views < 0) return unmeasurable();
  if (measurable !== true) return { ...unmeasurable(), baselineScore: baseline, alternativeScore: alternative, gain, views };
  if (views < 1) return unmeasurable();
  return { measurable: true, supported: supported === true, baselineScore: baseline, alternativeScore: alternative, gain, views };
}

/** 有正增益且无反证：替换方案确实更像照片，才允许产出 v2。 */
const supportedGain = (evidence) => evidence.measurable === true && evidence.supported === true && evidence.gain > 0;

const partKey = (part) => hashOf([part?.part, part?.at, part?.rot ?? 0, part?.color ?? null]);

/** 候选/私有题的内容指纹：区域、视角顺序与两侧零件。用来把 A 的分数对回被留下的题。 */
function contentKey(region, views, sides) {
  const normalized = normalizeObservationRegion(region);
  if (!normalized?.bounded || !normalized.box) return null;
  const box = AXES.map((axis) => [normalized.box[`${axis}0`], normalized.box[`${axis}1`]]);
  if (box.some((pair) => !pair.every(Number.isSafeInteger))) return null;
  if (!Array.isArray(views) || !views.length || !views.every((view) => view && typeof view === 'object')) return null;
  const viewKeys = [];
  for (const view of views) {
    const { photoId, rectNorm, targetRectNorm, az, el, roll } = view;
    if (typeof photoId !== 'string' || !Array.isArray(rectNorm) || rectNorm.length !== 4
      || !Array.isArray(targetRectNorm) || targetRectNorm.length !== 4) return null;
    viewKeys.push(hashOf([photoId, rectNorm, targetRectNorm, az, el, roll]));
  }
  const sideKeys = sides.map((side) => (side && Array.isArray(side.parts) && side.parts.length
    ? side.parts.map(partKey).join('|') : null));
  if (sideKeys.some((key) => key === null)) return null;
  return hashOf([box, viewKeys, sideKeys]);
}

const candidateKey = (candidate) => (candidate && typeof candidate === 'object'
  ? contentKey(candidate.region, candidate.views, [candidate.original, candidate.alternative]) : null);

const sideOfTask = (task, name) => task?.options?.find((option) => option.side === name) ?? null;
const taskKey = (task) => (task ? contentKey(task.region, task.views, [sideOfTask(task, 'original'), sideOfTask(task, 'alternative')]) : null);

/** 交换两侧内容，字母与 `?` 保持原位（左仍是 A、右仍是 B）。 */
const swapOptions = (options) => {
  const [a, b, ...rest] = options;
  return [{ ...b, id: a.id ?? 'A' }, { ...a, id: b.id ?? 'B' }, ...rest];
};

/**
 * 私有题集的摘要：正序题面 + 逐题证据，并绑定普通 feasible 的 sourceSetId（含照片哈希与真实题面）。
 * 两个方向共用同一份正序输入，因此得到同一 setId；改证据、改私有选项或重复题号却拿旧 setId
 * 来作答，重算摘要就与题集不符。
 */
export function pairSetId({ sourceSetId, tasks, evidence }) {
  const scoreByTask = new Map(evidence.map((item) => [item.taskId, item]));
  return hashOf({
    format: FEASIBLE_FORMAT, version: FEASIBLE_VERSION, mode: PAIRED_MODE,
    pair: 'two-sided', sourceSetId,
    tasks: tasks.map((task) => ({
      taskId: task.taskId, region: task.region, views: task.views, options: task.options,
      evidence: { ...scoreByTask.get(task.taskId) },
    })),
  });
}

/**
 * 装配双向复核题。`reverse` 只影响公开题面与渲染任务，私有题集与 setId 两个方向一致。
 * 失败时返回 `{ok:false,code,error,warnings}`；没有可测差异时是 `choice-no-measurable-options`。
 */
export function assemblePairedTasks({ candidates, evidenceScores, dims, photos, maxTasks = 6, reverse = false } = {}) {
  const pool = Array.isArray(candidates) ? candidates : [];
  const warnings = [];
  const scored = Array.isArray(evidenceScores) && evidenceScores.length === pool.length;
  if (!scored) {
    warnings.push({
      code: 'choice-pair-evidence-unavailable',
      msg: Array.isArray(evidenceScores)
        ? `照片证据 ${evidenceScores.length} 项与 ${pool.length} 个候选不对齐，全部按不可测处理`
        : '缺少逐候选的照片证据分数，无法出具双向复核题',
    });
  }
  const items = pool.map((candidate, index) => ({ candidate, evidence: scored ? normalizeEvidence(evidenceScores[index]) : unmeasurable() }));
  const measurable = items.filter((item) => item.evidence.measurable === true);
  const pairStats = {
    measurable: measurable.length,
    improving: measurable.filter((item) => item.evidence.supported === true).length,
  };
  if (measurable.length < items.length) {
    warnings.push({
      code: 'choice-pair-unmeasurable-skipped',
      msg: `${items.length - measurable.length} 个候选在原方案与替换方案之间没有可测的图像差异，未出题`,
    });
  }
  if (!measurable.length) {
    return {
      ok: false, code: 'choice-no-measurable-options',
      error: '没有照片可测的差异，双向复核题需要可比较的证据', warnings, pairStats,
    };
  }

  const assembled = assembleFeasibleTasks({ candidates: measurable.map((item) => item.candidate), dims, photos, maxTasks });
  if (assembled.ok !== true) return { ...assembled, warnings: [...warnings, ...(assembled.warnings ?? [])], pairStats };

  const evidenceByKey = new Map();
  for (const item of measurable) {
    const key = candidateKey(item.candidate);
    if (key && !evidenceByKey.has(key)) evidenceByKey.set(key, item.evidence);
  }
  const tasks = [], evidence = [];
  for (const task of assembled.privateSet.tasks) {
    const found = evidenceByKey.get(taskKey(task));
    if (!found || found.measurable !== true) {
      warnings.push({ code: 'choice-pair-evidence-misaligned', msg: `题目 ${task.taskId} 的照片证据对不上，已整题丢弃` });
      continue;
    }
    tasks.push(task);
    evidence.push({ taskId: task.taskId, ...found });
  }
  if (!tasks.length) {
    return { ok: false, code: 'choice-no-measurable-options', error: '没有可测的照片差异，双向复核题需要可比较的证据', warnings, pairStats };
  }

  // 镜像题只在展示层交换，绑定必须落在正序上：两个方向因此得到同一个 setId。
  const scoreByTask = new Map(evidence.map((item) => [item.taskId, item]));
  const setId = pairSetId({ sourceSetId: assembled.privateSet.setId, tasks, evidence: evidence.map((item) => ({ ...scoreByTask.get(item.taskId) })) });
  const base = { format: FEASIBLE_FORMAT, version: FEASIBLE_VERSION, mode: PAIRED_MODE, setId };
  const publicTasks = assembled.publicSet.tasks.filter((task) => scoreByTask.has(task.taskId))
    .map((task) => ({ taskId: task.taskId, views: task.views.map((view) => ({ ...view, rectNorm: [...view.rectNorm] })), options: task.options.map((option) => ({ ...option })) }));
  const renderTasks = assembled.renderTasks.filter((task) => scoreByTask.has(task.taskId))
    .map((task) => ({ taskId: task.taskId, views: task.views, options: task.options.map((option) => ({ ...option })) }));
  return {
    ok: true,
    setId,
    warnings,
    privateSet: { ...base, sourceSetId: assembled.privateSet.setId, pair: { verify: 'two-sided', reverse: 'option-swap' }, tasks, evidence },
    publicSet: { ...base, tasks: reverse === true ? publicTasks.map((task) => ({ ...task, options: swapOptions(task.options) })) : publicTasks },
    renderTasks: reverse === true ? renderTasks.map((task) => ({ ...task, options: swapOptions(task.options) })) : renderTasks,
    pairStats,
  };
}

/** 作答字母 → 真实方案。`reverse` 的那份题把字母解释成镜像，所以同一字母指向另一侧。 */
function sideOfAnswer(task, optionId, reverse) {
  if (optionId === '?') return null;
  const letter = reverse ? FLIPPED[optionId] : optionId;
  return task.options.find((option) => option.id === letter)?.side ?? null;
}

function selectionsOf(list, tasks, label) {
  const known = new Map(tasks.map((task) => [task.taskId, task]));
  const out = new Map();
  for (const answer of list) {
    if (!answer || typeof answer !== 'object' || Array.isArray(answer)
      || !Object.hasOwn(answer, 'taskId') || !Object.hasOwn(answer, 'optionId')
      || Object.keys(answer).some((key) => !['taskId', 'optionId', 'confidence'].includes(key))) {
      return invalid(`${label}每题只接受 taskId、optionId 和可选的 confidence`);
    }
    const task = known.get(answer.taskId);
    if (!task) return invalid(`${label}引用了未知 taskId ${answer.taskId}`);
    if (out.has(answer.taskId)) return invalid(`${label}里 ${answer.taskId} 重复作答`);
    if (!LETTERS.includes(answer.optionId)) return invalid(`${label}里 ${answer.taskId} 的 optionId 无效`);
    const confidence = Object.hasOwn(answer, 'confidence') ? answer.confidence : 0.7;
    if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
      return invalid(`${label}里 ${answer.taskId} 的 confidence 必须是 0 到 1 之间的有限数`);
    }
    out.set(answer.taskId, { optionId: answer.optionId, confidence });
  }
  return { ok: true, selections: out };
}

/** 两道答案放在一起的判定：同一真实方案 + 都够置信，才谈得上采纳或保留。 */
function judge(task, forward, backward, evidence) {
  if (!forward || !backward || forward.confidence < 0.5 || backward.confidence < 0.5) return 'uncertain';
  const before = sideOfAnswer(task, forward.optionId, false);
  const after = sideOfAnswer(task, backward.optionId, true);
  if (!before || !after) return 'uncertain';
  if (before !== after) return 'disagree';
  if (before === 'original') return 'keep';
  return supportedGain(evidence) ? 'replace' : 'no-visual-gain';
}

/**
 * 编译双向答案：`answers` 对应正序题面的字母，`reverseAnswers` 对应镜像题面的字母。
 * 严格拒绝坏格式、缺一组、重复 ID、越权字段、跨模式题集与过期 setId；任何拒绝都先于写盘。
 */
export function compilePairedAnswers(input) {
  const { privateSet, setId, answers, reverseAnswers } = input ?? {};
  if (input !== null && typeof input === 'object' && !Array.isArray(input)
    && Object.keys(input).some((key) => !['privateSet', 'setId', 'answers', 'reverseAnswers'].includes(key))) {
    return invalid('请仅提交 setId、answers 与 reverseAnswers');
  }
  const mismatch = () => ({ ok: false, code: 'choice-set-mismatch', error: '题集与当前照片、机位或尺寸不匹配，请重新获取双向复核题' });
  if (privateSet?.format !== FEASIBLE_FORMAT || privateSet?.version !== FEASIBLE_VERSION
    || privateSet?.mode !== PAIRED_MODE || !Array.isArray(privateSet?.tasks) || !privateSet.tasks.length
    || !nonEmpty(setId) || setId !== privateSet.setId || !nonEmpty(privateSet.sourceSetId)) return mismatch();
  if (!Array.isArray(answers) || !Array.isArray(reverseAnswers)) {
    return invalid('双向复核题须同时提交 answers 与 reverseAnswers 两个普通答案数组');
  }
  // 私有题集自洽：题号唯一、证据与题一对一，且摘要能由 sourceSetId + 题面 + 证据重算出来。
  // 只比 setId 不够：改证据、改私有选项或重复题号后拿旧 setId 作答，重算就会露。
  const tasks = privateSet.tasks;
  const stored = Array.isArray(privateSet.evidence) ? privateSet.evidence : [];
  const taskIds = tasks.map((task) => task?.taskId);
  const storedIds = stored.map((item) => item?.taskId);
  if (taskIds.some((id) => !nonEmpty(id)) || new Set(taskIds).size !== taskIds.length
    || storedIds.some((id) => !nonEmpty(id)) || new Set(storedIds).size !== storedIds.length
    || storedIds.length !== taskIds.length) return mismatch();
  const evidence = new Map(stored.map((item) => [item.taskId, normalizeEvidence(item)]));
  const boundEvidence = stored.map((item) => ({ taskId: item.taskId, ...evidence.get(item.taskId) }));
  if (taskIds.some((id) => !evidence.has(id)) || pairSetId({ sourceSetId: privateSet.sourceSetId, tasks, evidence: boundEvidence }) !== setId) {
    return mismatch();
  }
  // 缺分数的题不猜分、也不出参考答案。
  if (taskIds.some((id) => evidence.get(id).measurable !== true)) return mismatch();

  const forward = selectionsOf(answers, tasks, 'answers ');
  if (forward.ok !== true) return forward;
  const backward = selectionsOf(reverseAnswers, tasks, 'reverseAnswers ');
  if (backward.ok !== true) return backward;
  // 两份答案必须逐题成对：一组少答、多答或答了另一批题都整批拒绝，不做部分采纳。
  if (forward.selections.size !== backward.selections.size
    || [...forward.selections.keys()].some((taskId) => !backward.selections.has(taskId))) {
    return invalid('answers 与 reverseAnswers 必须覆盖同一批题目，各答一次');
  }

  const review = [], skipped = [], kept = [], replace = [];
  for (const task of tasks) {
    const score = evidence.get(task.taskId);
    const first = forward.selections.get(task.taskId);
    const mirror = backward.selections.get(task.taskId);
    const reason = judge(task, first, mirror, score);
    review.push({
      taskId: task.taskId, reason,
      baselineScore: score.baselineScore, alternativeScore: score.alternativeScore,
      gain: score.gain, views: score.views,
    });
    // 采纳用两侧置信度的较小值：任一侧不肯定就不算肯定。
    if (reason === 'replace') replace.push({ task, confidence: Math.min(first.confidence, mirror.confidence) });
    else if (reason === 'keep') kept.push(task.taskId);
    else skipped.push(task.taskId); // 分歧、未答/?、置信度不够、无视觉增益都不算采纳。
  }

  const result = { ok: true, mode: FEASIBLE_MODE, setId, observations: null, skipped, kept, review };
  if (!replace.length) return result;
  // v2 由既有的 feasible 编译器产出：同一条 validateObservationSet 通路，不另写一份。
  const compiled = compileFeasibleAnswers({
    privateSet: {
      format: FEASIBLE_FORMAT, version: FEASIBLE_VERSION, mode: FEASIBLE_MODE, setId,
      tasks: replace.map(({ task }) => ({ taskId: task.taskId, region: task.region, views: task.views, options: task.options })),
    },
    setId,
    answers: replace.map(({ task, confidence }) => ({
      taskId: task.taskId, confidence, optionId: sideOfTask(task, 'alternative').id,
    })),
  });
  if (compiled.ok !== true) return compiled;
  if (!compiled.observations) return invalid('无法生成有效的 v2 表面观察');
  return { ...result, observations: compiled.observations };
}
