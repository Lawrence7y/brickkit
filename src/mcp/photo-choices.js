/** Stateless MCP bridge between the photo region detector and observations v2. */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { normalizePhotoDir, resolveSafePhotoPath } from '../core/convert/photo-io.js';
import { parseDimsOverride } from '../core/convert/scale-gate.js';
import { detectChoiceRegions } from '../core/convert/choices/regions.js';
import { buildChoiceSet, compileChoiceAnswers } from '../core/convert/choices/questions.js';
import {
  assembleFeasibleTasks, compileFeasibleAnswers, FEASIBLE_FORMAT, FEASIBLE_MODE, FEASIBLE_VERSION,
} from '../core/convert/choices/feasible-questions.js';

const MODE_SURFACE = 'surface';
const MODE_FEASIBLE = FEASIBLE_MODE;
// 可行替换要为每个候选真跑一遍无提示拟合，因此比旧路径更早按张数设限。
const FEASIBLE_MAX_PHOTOS = 32;
// 双向复核的公开统计：只有计数，任何单题评分或基线标记都不进回包。
const PAIRED_STATS = ['baselineParts', 'probed', 'feasible', 'measurable', 'improving'];

const answerItem = {
  type: 'object', additionalProperties: false, required: ['taskId', 'optionId'],
  properties: {
    taskId: { type: 'string' }, optionId: { type: 'string', description: '只选字母，不确定选 ?' },
    confidence: { type: 'number', minimum: 0, maximum: 1, default: 0.7, description: '低于 0.5 不采纳' },
  },
};

const inputSchema = {
  type: 'object', additionalProperties: false, required: ['photosPath', 'dir', 'dims'],
  properties: {
    photosPath: { type: 'string', description: '照片清单 JSON 路径' },
    dir: { type: 'string', description: '照片目录，所有照片和前景掩膜均须在该目录内' },
    dims: {
      type: 'string',
      description: '已标定的宽格 x 深格 x 高片，如 8x8x29。各轴 2..256，体素数至多 131072，参与检测的视图数至多 32，体素数 × 视图数至多 1048576',
    },
    maxTasks: { type: 'integer', minimum: 1, maximum: 12, default: 6 },
    mode: {
      type: 'string', enum: [MODE_SURFACE, MODE_FEASIBLE], default: MODE_SURFACE,
      description: '省略或 surface 为旧的家族选择题；feasible 为可行替换题：两个候选都是真实坐标、零穿模、接口守恒且单题内物理可行的几何，加一个 ? 表示不确定。两个候选都只是物理可行，哪一侧符合照片必须由作答决定；选替换才产出 local-surfaces v2',
    },
    includeImages: { type: 'boolean', default: true, description: '出题时每题一张局部照片与候选对照图，按 tasks 顺序排列' },
    setId: { type: 'string', description: '答题时原样传回，须同时传 answers 并沿用原照片、尺寸和 maxTasks' },
    answers: { type: 'array', maxItems: 12, items: answerItem },
    verifyPair: {
      type: 'boolean', default: false,
      description: '仅 mode:feasible 可用：出题时额外用照片证据比较两方案，答题时要求两份镜像题作答后再采纳。省略或 false 与旧行为完全一致',
    },
    reverse: {
      type: 'boolean',
      description: '仅 verifyPair:true 出题时可用：返回同一 setId 的镜像题面（左 A 右 B 不变，两侧内容对换）。答题时不得使用',
    },
    reverseAnswers: { type: 'array', maxItems: 12, items: answerItem, description: 'verifyPair 答题时与 answers 成对提交，按镜像题面各自展示的字母作答' },
    outPath: { type: 'string', description: '仅答题时可用，有可采纳答案才写入 observations v2 JSON' },

  },
};

// MCP 根目录检查和照片集内部的目录检查是两道不同的边界，后者还要检查符号链接。
function loadInputs(args, { readJSON, resolveFile, assertSafePhotoSet }) {
  const manifest = resolveFile(args.photosPath);
  resolveFile(fs.realpathSync(manifest));
  const photoDir = resolveFile(args.dir);
  const dir = normalizePhotoDir(photoDir);
  if (!dir.realDir) throw new Error('dir 必须是有效的照片目录');
  resolveFile(dir.realDir);
  const photoSet = readJSON(manifest);
  if (!Array.isArray(photoSet?.photos) || !photoSet.photos.length) throw new Error('照片清单缺少非空 photos 数组');
  assertSafePhotoSet(photoSet, photoDir);

  const files = new Map();
  const sources = new Set([manifest]);
  const sourceFile = (file) => {
    const resolved = resolveSafePhotoPath(dir, file);
    if (!resolved.ok) throw new Error(resolved.warning.msg);
    if (!fs.statSync(resolved.path).isFile()) throw new Error('照片或掩膜须为普通文件');
    sources.add(resolved.path);
    return resolved.path;
  };
  for (const p of photoSet.photos) {
    const id = p?.id;
    if (typeof id !== 'string' || !id.trim() || id !== id.trim() || files.has(id)) {
      throw new Error('照片 id 须为非空、不重复、无首尾空白的字符串');
    }
    files.set(id, sourceFile(p.file));
    const mask = p.foregroundMask?.file ?? p.foregroundMask;
    if (mask != null) sourceFile(typeof mask === 'string' ? mask.trim() : mask);
    for (const key of ['mask', 'maskFile', 'externalMask', 'maskPath']) {
      if (typeof p[key] === 'string' && p[key].trim()) sourceFile(p[key]);
    }
    const { azimuth, elevation, roll = 0 } = p;
    if ([azimuth, elevation, roll].some((v) => v != null && !Number.isFinite(v))) {
      throw new Error(`照片 ${id} 的机位必须是有限数字`);
    }
  }
  return { photoSet, photoDir, files, sources };
}

// 等检测器完成视角数量与体素预算检查后才计算摘要。只签入实际字节和机位，
// 不相信清单自报的哈希，也不签入文件路径、备注等。
function photoIdentities(photoSet, files) {
  return photoSet.photos.map(({ id, azimuth, elevation, roll = 0 }) => {
    const sha256 = createHash('sha256').update(fs.readFileSync(files.get(id))).digest('hex');
    return { id, sha256, azimuth, elevation, roll };
  });
}

function resolveOutput(outPath, sources, resolveFile) {
  const file = resolveFile(outPath);
  let parent = path.dirname(file);
  while (!fs.existsSync(parent) && path.dirname(parent) !== parent) parent = path.dirname(parent);
  resolveFile(fs.realpathSync(parent));
  const dest = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (dest) {
    if (!dest.isFile()) throw new Error('outPath 不能是目录或符号链接');
    for (const input of sources) {
      const stat = fs.statSync(input, { bigint: true });
      if (dest.dev === stat.dev && dest.ino === stat.ino) throw new Error('outPath 禁止覆盖照片清单、照片或掩膜');
    }
  }
  return file;
}

function saveObservations(file, observations) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const temp = path.join(dir, `.choices-${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temp, JSON.stringify(observations, null, 2) + '\n', { flag: 'wx' });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

/** 只保留协议里的三个警告字段：上游的诊断细节不进公开回包。 */
function publicWarnings(list) {
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    const code = typeof item?.code === 'string' ? item.code.trim() : '';
    const msg = typeof item?.msg === 'string' ? item.msg.trim() : '';
    if (!code || !msg) continue;
    const photoId = typeof item.photoId === 'string' && item.photoId.trim() ? item.photoId : null;
    out.push({ code, msg, ...(photoId ? { photoId } : {}) });
  }
  return out;
}

const publicStats = (stats) => (stats && typeof stats === 'object' && !Array.isArray(stats) ? stats : null);

/** 双向复核的公开统计：只留计数字段，A 的逐题评分与基线身份都不外泄。
 * 优先用 B 的候选池计数（不是最终展示的题数）；B 没给时才退回装配期按同一口径数的数。 */
function pairedStats(stats, pairStats) {
  const out = {};
  for (const key of PAIRED_STATS) {
    const value = Number.isInteger(stats?.[key]) ? stats[key] : pairStats?.[key];
    if (Number.isInteger(value) && value >= 0) out[key] = value;
  }
  return Object.keys(out).length ? out : null;
}

/**
 * mode:'feasible' 通路：普通可行替换与 verifyPair 双向复核共用同一条实现。
 *
 * 输入保护与旧路径完全一致（真实字节摘要、dims、maxTasks、图片目录与掩膜、outPath 不可覆盖原图），
 * 但拟合更贵，所以先按照片张数设限再动态加载检测器；includeImages:false 或答题时不触碰渲染。
 * 两条路径的差异只在装配/编译函数与公开计数：verifyPair 多收一组 reverseAnswers，
 * stats 多 measurable/improving（取自 B 的候选池计数），其余逐字相同。
 */
async function feasibleChoices(args, deps, { dims, maxTasks, includeImages, setId, answers, reverseAnswers, outPath, answering, pair, reverse }) {
  const failed = (code, error, warnings = [], stats = null) => ({ ok: false, code, error, warnings, stats });
  let code = 'choice-photos-invalid';
  try {
    const { photoSet, photoDir, files, sources } = loadInputs(args, deps);
    code = 'choice-budget-exceeded';
    if (photoSet.photos.length > FEASIBLE_MAX_PHOTOS) {
      return failed(code, `mode:'feasible' 最多处理 ${FEASIBLE_MAX_PHOTOS} 张照片，请先去掉无关视角`);
    }
    code = 'choice-feasible-failed';
    const { detectFeasibleChoices } = await import('../core/convert/choices/feasible.js');
    // 配对装配器只在 verifyPair 时加载：普通路径不多碰一个模块。
    const paired = pair ? await import('../core/convert/choices/paired-questions.js') : null;
    // 同参两次出题：证据与 setId 都由同一份真实基线决定，所以答题时也原样重跑一次。
    const detected = await detectFeasibleChoices({ photoSet, photoDir, dims, catalog: deps.cat, maxTasks, ...(pair ? { verifyPair: true } : {}) });
    const warnings = publicWarnings(detected?.warnings);
    if (detected?.ok !== true) {
      return failed(
        typeof detected?.code === 'string' && detected.code ? detected.code : code,
        typeof detected?.error === 'string' && detected.error ? detected.error : pair ? '双向复核题检测失败' : '可行替换题检测失败',
        warnings,
        pair ? pairedStats(detected?.stats, null) : publicStats(detected?.stats),
      );
    }
    const photos = photoIdentities(photoSet, files);
    const assembled = pair
      ? paired.assemblePairedTasks({
        candidates: detected.candidates, evidenceScores: detected.evidenceScores,
        dims, photos, maxTasks, reverse: reverse === true,
      })
      : assembleFeasibleTasks({ candidates: detected.candidates, dims, photos, maxTasks });
    const allWarnings = [...warnings, ...publicWarnings(assembled.warnings)];
    const stats = pair ? pairedStats(detected?.stats, assembled.pairStats) : publicStats(detected?.stats);
    if (assembled.ok !== true) return failed(assembled.code, assembled.error, allWarnings, stats);

    if (!answering) {
      // 公开题面只有二维视图和 A/B/?：region、真实 parts、基线身份都留在服务端。
      const result = {
        ok: true, format: FEASIBLE_FORMAT, version: FEASIBLE_VERSION, mode: MODE_FEASIBLE,
        setId: assembled.setId, dims: args.dims, warnings: allWarnings, stats, tasks: assembled.publicSet.tasks,
      };
      if (!includeImages) return result;
      code = 'choice-render-failed';
      const { renderFeasibleSheets } = await import('./feasible-sheet.js');
      const _mcpImages = await renderFeasibleSheets(assembled.renderTasks, files, deps.cat);
      return { ...result, _mcpImages };
    }

    code = 'choice-answer-invalid';
    const compiled = pair
      ? paired.compilePairedAnswers({ privateSet: assembled.privateSet, setId, answers, reverseAnswers })
      : compileFeasibleAnswers({ privateSet: assembled.privateSet, setId, answers });
    if (compiled.ok !== true) return compiled;
    code = 'choice-output-invalid';
    const output = outPath === undefined ? null : resolveOutput(outPath, sources, deps.resolveFile);
    // 没有采纳时（保留原件/分歧/无增益）observations:null，不写文件。
    if (!output || !compiled.observations) return compiled;
    saveObservations(output, compiled.observations);
    return { ...compiled, file: output };
  } catch (err) {
    return failed(code, err.message);
  }
}

export function createPhotoChoicesTool(deps) {
  return {
    name: 'photo_choices',
    description: '按局部照片选择表面形状。代表件只示范形状，不推断实物件号或内部空腔。首次出题，证据不足选 ?。答题时同参附 setId 和 answers，非空 observations 可与原 dims、partAccurate:true 一起传给 scaffold_generate。mode:feasible 的两个候选都是物理可行的真实几何，但都不等于照片事实：只有作答能说明哪一侧符合照片，选替换才生成 local-surfaces v2，选保留则 observations 为 null。verifyPair:true 时先比照片证据再出两份镜像题，答题须同时提交 answers 与 reverseAnswers，只有两向都指向替换且证据有正增益才生成 v2。',
    inputSchema,
    async handler(args) {
      const mode = args.mode === undefined ? MODE_SURFACE : args.mode;
      if (mode !== MODE_SURFACE && mode !== MODE_FEASIBLE) {
        return { ok: false, code: 'choice-mode-invalid', error: 'mode 只接受 "surface"（默认，旧路径）或 "feasible"（可行替换题）' };
      }
      const dims = typeof args.dims === 'string' && parseDimsOverride(args.dims);
      if (!dims || !Object.values(dims).every(Number.isSafeInteger)) {
        return { ok: false, code: 'choice-dims-invalid', error: inputSchema.properties.dims.description };
      }
      if (Math.max(dims.xStuds, dims.zStuds, dims.yPlates) > 256 || dims.xStuds * dims.zStuds * dims.yPlates > 131072) {
        return { ok: false, code: 'choice-budget-exceeded', error: inputSchema.properties.dims.description };
      }
      const { maxTasks = 6, includeImages = true, setId, answers, reverseAnswers, outPath, verifyPair, reverse } = args;
      if (!Number.isInteger(maxTasks) || maxTasks < 1 || maxTasks > 12) {
        return { ok: false, code: 'choice-max-tasks-invalid', error: 'maxTasks 必须是 1..12 的整数' };
      }
      const answering = answers !== undefined;
      if (answering !== (setId !== undefined) || (!answering && outPath !== undefined)) {
        return { ok: false, code: 'choice-answer-invalid', error: '答题须同时提供 setId 与 answers，出题时不能指定 outPath' };
      }
      // verifyPair / reverse 只在可行的组合下有效，任何错配都在读照片与写盘之前拒绝。
      if (verifyPair !== undefined && typeof verifyPair !== 'boolean') {
        return { ok: false, code: 'choice-answer-invalid', error: 'verifyPair 只能是布尔值' };
      }
      if (reverse !== undefined && typeof reverse !== 'boolean') {
        return { ok: false, code: 'choice-answer-invalid', error: 'reverse 只能是布尔值' };
      }
      if (verifyPair === true && mode !== MODE_FEASIBLE) {
        return { ok: false, code: 'choice-answer-invalid', error: 'verifyPair 只允许与 mode:\'feasible\' 一起使用' };
      }
      if (reverse === true && (verifyPair !== true || answering)) {
        return { ok: false, code: 'choice-answer-invalid', error: 'reverse 只在 verifyPair:true 出题时可用，答题时不得提交' };
      }
      if (reverseAnswers !== undefined && (verifyPair !== true || !answering)) {
        return { ok: false, code: 'choice-answer-invalid', error: 'reverseAnswers 只在 verifyPair:true 答题时与 answers 成对提交' };
      }
      if (verifyPair === true && answering && reverseAnswers === undefined) {
        return { ok: false, code: 'choice-answer-invalid', error: '双向复核题须同时提交 answers 与 reverseAnswers' };
      }
      if (mode === MODE_FEASIBLE) {
        return feasibleChoices(args, deps, {
          dims, maxTasks, includeImages, setId, answers, reverseAnswers, outPath, answering,
          pair: verifyPair === true, reverse,
        });
      }

      let code = 'choice-photos-invalid';
      try {
        const { photoSet, photoDir, files, sources } = loadInputs(args, deps);
        code = 'choice-detection-failed';
        const detected = await detectChoiceRegions({ photoSet, photoDir, dims, maxTasks });
        const warnings = detected.warnings.map(({ code, msg, photoId }) => ({ code, msg, ...(photoId ? { photoId } : {}) }));
        if (!detected.ok) return { ok: false, code: detected.code, error: detected.error, warnings };
        const photos = photoIdentities(photoSet, files);
        const choiceSet = buildChoiceSet({ regions: detected.regions, photos, dims, catalog: deps.cat });
        const result = {
          ok: true, format: choiceSet.format, version: choiceSet.version, setId: choiceSet.setId, dims: args.dims, warnings,
        };
        if (!answering) {
          // 题目只返回二维证据和选项。三维 region 由第二次请求在服务端重建。
          const tasks = choiceSet.tasks.map(({ taskId, views, options }) => ({ taskId, views, options }));
          if (!includeImages) return { ...result, tasks };
          code = 'choice-render-failed';
          const { renderChoiceSheets } = await import('./choice-sheet.js');
          // buildChoiceSet preserves task/view order and strips drawing metadata.
          // Keep the detector's private rectangles on the rendering path only.
          const sheets = tasks.map((task, i) => ({ ...task, views: detected.regions[i].views }));
          return { ...result, tasks, _mcpImages: await renderChoiceSheets(sheets, files, deps.cat) };
        }
        code = 'choice-answer-invalid';
        const compiled = compileChoiceAnswers({ choiceSet, setId, answers });
        if (!compiled.ok) return compiled;
        const { observations, skipped } = compiled;
        code = 'choice-output-invalid';
        const output = outPath === undefined ? null : resolveOutput(outPath, sources, deps.resolveFile);
        if (output && observations) {
          saveObservations(output, observations);
          result.file = output;
        }
        return { ...result, observations, skipped };
      } catch (err) {
        return { ok: false, code, error: err.message };
      }
    },
  };
}
