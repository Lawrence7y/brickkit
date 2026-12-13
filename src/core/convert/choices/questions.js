/** 照片局部选择题。只有引擎持有 region，客户端只需回传题号和选项。 */
import { hashOf } from '../../diff-provenance.js';
import { buildCatalogIndex } from '../parts/part-catalog-index.js';
import { normalizeObservationRegion, SURFACE_KIND_TO_FAMILY } from '../vlm/observation-priors.js';
import { OBSERVATION_FORMAT, OBSERVATION_SURFACE_KINDS, validateObservationSet } from '../vlm/observation-schema.js';

const FORMAT = 'brickkit-photo-choices';
const VERSION = '3.0';
const LABELS = {
  slope: '直斜面砖', cslope: '弧形斜面砖', round: '圆形件', tile: '光面板',
  plate: '凸点薄板', arch: '拱形砖', step: '直角台阶', box: '长方体砖',
};
const AXES = ['x', 'y', 'z'];
const SURFACE_FAMILIES = new Set(Object.values(SURFACE_KIND_TO_FAMILY));
const nonEmpty = (value) => typeof value === 'string' && value.trim() !== '';

// 同形状只保留目录的规范件，避免让印刷、带夹等变体充当通用形状示例。
function representativeFamilies(catalog) {
  const index = buildCatalogIndex(catalog.curated ?? catalog.parts ?? catalog);
  const families = new Map();
  for (const key of index.bucketKeys()) {
    const [family, height] = key.split('|');
    if (!SURFACE_FAMILIES.has(family)) continue;
    if ((family === 'tile' || family === 'plate') && height !== '1') continue;
    if (!families.has(family)) families.set(family, []);
    families.get(family).push(...index.canonicalFamily(family, Number(height)));
  }
  return families;
}

function optionsFor(box, suggestedKinds, families) {
  const w = box.x1 - box.x0, d = box.z1 - box.z0, h = box.y1 - box.y0;
  const a = Math.min(w, d), b = Math.max(w, d);
  const defaults = h === 1 ? ['plate', 'tile', 'round']
    : h === 2 ? ['cslope', 'round', 'plate', 'tile']
      : ['box', 'slope', 'round', 'arch', 'cslope', 'plate', 'tile'];
  const suggested = new Set(suggestedKinds);
  const chosen = new Set();
  const options = [];
  const kinds = new Set([...suggested, ...defaults, ...OBSERVATION_SURFACE_KINDS]);
  for (const kind of kinds) {
    if (!OBSERVATION_SURFACE_KINDS.includes(kind)) continue;
    const family = SURFACE_KIND_TO_FAMILY[kind];
    // step 和 box 共用 brick，不能给同一张图配两个不同答案。
    if (chosen.has(family) || !families.has(family)) continue;
    // 允许旋转 90°。优先不超界，按实际长度比较差距（1 片 = 0.4 格）。
    const ranked = families.get(family).map((part) => ({
      part,
      fits: part.a <= a && part.b <= b && part.h <= h,
      distance: Math.abs(part.a - a) + Math.abs(part.b - b) + 0.4 * Math.abs(part.h - h),
    })).sort((u, v) => Number(v.fits) - Number(u.fits) || u.distance - v.distance);
    const best = ranked[0];
    // 检测框可能只是某个斜面的一部分。保留显式建议，补选项则只用能放入框内的家族。
    if (!best.fits && !suggested.has(kind)) continue;
    chosen.add(family);
    options.push({ id: 'ABCD'[options.length], kind, part: best.part.id, label: LABELS[kind] });
    if (options.length === 4) break;
  }
  if (options.length < 3) throw new Error('目录中缺少足够的局部形状代表件');
  options.push({ id: '?', kind: null, part: null, label: '不确定' });
  return options;
}

/** 照片列表按 id 归一化，视图和选项保留展示顺序。路径、备注、目录遍历顺序不影响摘要。 */
export function buildChoiceSet({ regions, photos, dims, catalog }) {
  const grid = { x: dims?.xStuds, y: dims?.yPlates, z: dims?.zStuds };
  if (AXES.some((k) => !Number.isSafeInteger(grid[k]) || grid[k] < 1)) {
    throw new RangeError('生成选择题需要已标定的三轴尺寸');
  }
  if (!Array.isArray(regions) || regions.length > 12) throw new RangeError('每组最多生成 12 道选择题');
  const photoIds = new Set();
  const sources = photos.map(({ id, sha256, azimuth, elevation, roll }) => {
    if (!nonEmpty(id) || photoIds.has(id) || typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(sha256)) {
      throw new Error('照片必须有唯一 id 和图像 SHA-256');
    }
    photoIds.add(id);
    return { id, sha256: sha256.toLowerCase(), azimuth, elevation, roll: roll ?? 0 };
  }).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

  const families = representativeFamilies(catalog);
  const tasks = regions.map(({ region, views, suggestedKinds }, i) => {
    const { box } = normalizeObservationRegion(region) ?? {};
    if (!box || AXES.some((k) => box[`${k}0`] == null || box[`${k}0`] < 0 || box[`${k}1`] > grid[k])) {
      throw new RangeError(`第 ${i + 1} 题缺少有效的网格内局部区域`);
    }
    if (!Array.isArray(views) || views.length < 1 || views.length > 3) throw new Error('每题需要 1 至 3 个局部视图');
    const crops = views.map(({ photoId, rectNorm }) => {
      if (!photoIds.has(photoId)) throw new Error(`视图引用了未知照片 ${photoId}`);
      const [x, y, w, h] = Array.isArray(rectNorm) ? rectNorm : [];
      if (![x, y, w, h].every(Number.isFinite) || rectNorm.length !== 4
        || x < 0 || x >= 1 || y < 0 || y >= 1 || w <= 0 || w > 1 || h <= 0 || h > 1
        || x + w > 1 + Number.EPSILON || y + h > 1 + Number.EPSILON) {
        throw new RangeError(`照片 ${photoId} 的局部视图越界`);
      }
      return { photoId, rectNorm: [...rectNorm] };
    });
    return {
      taskId: `Q${i + 1}`, views: crops,
      region: structuredClone({ x: region.x, y: region.y, z: region.z }),
      options: optionsFor(box, suggestedKinds, families),
    };
  });
  const setId = hashOf({ format: FORMAT, version: VERSION, grid, photos: sources, tasks });
  return { format: FORMAT, version: VERSION, setId, tasks };
}

const invalid = (error) => ({ ok: false, code: 'choice-answer-invalid', error });

/** choiceSet 由引擎用同一批输入重新生成。先校验整批答案，再按原题顺序编译部分作答。 */
export function compileChoiceAnswers(input) {
  const { choiceSet, setId, answers } = input ?? {};
  if (choiceSet?.format !== FORMAT || choiceSet.version !== VERSION || !Array.isArray(choiceSet.tasks)
    || !nonEmpty(setId) || setId !== choiceSet.setId || choiceSet.tasks.some((task) => !task?.region)) {
    return { ok: false, code: 'choice-set-mismatch', error: '题集与当前照片、机位或尺寸不匹配，请重新获取选择题' };
  }
  if (Object.keys(input).some((k) => !['choiceSet', 'setId', 'answers'].includes(k)) || !Array.isArray(answers)) {
    return invalid('请仅提交 setId 和 answers 数组');
  }
  const tasks = new Map(choiceSet.tasks.map((task) => [task.taskId, task]));
  const selections = new Map();
  for (const answer of answers) {
    if (!answer || typeof answer !== 'object' || Array.isArray(answer)
      || !Object.hasOwn(answer, 'taskId') || !Object.hasOwn(answer, 'optionId')
      || Object.keys(answer).some((k) => !['taskId', 'optionId', 'confidence'].includes(k))) {
      return invalid('每条答案只接受 taskId、optionId 和可选的 confidence');
    }
    const { taskId, optionId } = answer;
    const task = tasks.get(taskId);
    if (!task) return invalid('未知 taskId');
    if (selections.has(taskId)) return invalid(`${taskId} 重复作答`);
    const option = task.options.find((item) => item.id === optionId);
    if (!option) return invalid(`${taskId} 的 optionId 无效`);
    const confidence = Object.hasOwn(answer, 'confidence') ? answer.confidence : 0.7;
    if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
      return invalid(`${taskId} 的 confidence 必须是 0 到 1 之间的有限数`);
    }
    selections.set(taskId, { kind: option.kind, confidence });
  }

  const skipped = [], surfaces = [];
  const photoIds = new Set();
  for (const { taskId, region, views } of choiceSet.tasks) {
    const selection = selections.get(taskId);
    if (!selection?.kind || selection.confidence < 0.5) {
      skipped.push(taskId);
      continue;
    }
    const evidence = [...new Set(views.map((view) => view.photoId))];
    for (const id of evidence) photoIds.add(id);
    surfaces.push({ id: taskId, ...selection, region: structuredClone(region), evidence });
  }
  if (!surfaces.length) return { ok: true, observations: null, skipped };
  const observations = {
    format: OBSERVATION_FORMAT, version: '2.0', scope: 'local-surfaces',
    photos: [...photoIds].map((id) => ({ id })), surfaces,
  };
  const check = validateObservationSet(observations);
  if (!check.ok || check.warnings.length) return invalid('无法生成有效的 v2 表面观察');
  return { ok: true, observations, skipped };
}
