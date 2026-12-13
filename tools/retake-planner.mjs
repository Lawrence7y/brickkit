/**
 * @fileoverview Phase 18-C2 —— 多视角补拍预算求解与几何覆盖统计（离线纯函数）。
 *
 * ── 它回答什么 ──────────────────────────────────────────────────────────────
 * 给定 C1 输出的几何可见性表 `visibility`（含原机位与补拍候选机位的单位视线方向，
 * 以及每条物理可行 `split` 候选的新增砖缝组在各机位下的几何可见列表）与候选补拍机位表
 * `poses`，在预算 `budget ∈ {1, 2, 3}` 内：
 *  · `retakePoses()` 返回固定的 72 个补拍候选机位网格（`el ∈ {15, 30, 45}`、
 *    `az ∈ {0, 15, ..., 345}`，按 `el`、`az` 升序）。
 *  · `coverageFor({ visibility, photoIds })` 计算在全部原机位基础上追加 `photoIds`
 *    后的几何达标候选列表与计数（`photoIds = []` 即原始覆盖）。
 *  · `planRetakes({ visibility, poses, budget = 3 })` 输出长度恰好为 `budget` 的
 *    无重复推荐序列 `recommended` 与固定对照序列 `fixed`。
 *
 * ── 几何达标口径（与 B3/B5 同口径，绝不放宽门槛）──────────────────────────
 *  · 候选 `groups` 必须非空；缺缝候选计入 `total`，但永不达标。
 *  · 候选的每一个 `new` 缝组都必须拥有至少两个**不同 `photoId`** 且经归一化后的单位方向
 *    满足 `|dirA · dirB| <= 0.9` 的有效机位；同一视角重复出现不互证，正背共线不互证。
 *  · `hasGone === true` 的候选仍计入总几何覆盖（`coveredIds` / `covered` 与主目标）
 *    以与 B5 口径对齐，不代表可被 B5 采纳，仅作为次级排序偏好。
 *
 * ── 优化目标与确定性决胜 ──────────────────────────────────────────────────
 * 固定对照 `fixed` 严格按角度 `(45, 30) -> (135, 30) -> (225, 30)` 取前 `budget` 张，
 * 经方位角归一化匹配，不使用任何可见性/覆盖测量。
 *
 * 推荐序列 `recommended` 在全部 `C(M, budget)` 组合上做**精确组合搜索**（标准 72 机位下
 * `C(72, 3) = 59,640`），并将同一组合的 `budget!` 种排列纳入前缀比较，确保用于
 * `k = 1 / 2 / 3` 对照的是同一条有序序列。按严格字典序最大化：
 *  1. 预算耗尽时的新增几何达标候选总数（主目标，含 `hasGone` 候选以对齐 B5）；
 *  2. 预算耗尽时的新增无消失缝（`hasGone !== true`）达标候选数；
 *  3. 预算前缀覆盖增益和（`budget = 3` 时为 `gain(1) + gain(2)`，`budget = 2` 时为
 *     `gain(1)`），同和再比 `gain(1)`，其次比无消失缝前缀覆盖增益；
 *  4. 尚未整行达标时的单组达标数（及前缀和）与可配对补齐推进数（及前缀和），用于捕捉
 *     多组部分进展与单步无法闭环时的成对协同潜力；
 *  5. 视角分散度：所选机位两两最小/平均 `1 - |dot|`，以及与原机位集合的平均/首张最小
 *     分离度 `1 - max_e |dot|`（量化到 1e-9 整数以保证严格传递性）；
 *  6. 确定性决胜：按 `photoId` 序列的 UTF-16 代码单元字典序升序（与输入顺序无关）。
 *
 * ── 性能实现 ────────────────────────────────────────────────────────────────
 * 预计算机位两两独立矩阵、`Uint32Array` 候选/缝组位图与成对达标位图；利用「任意缝组被
 * 集合 S（|S|>=2）满足当且仅当被 S 中某一对机位满足」的精确分解，三视角主循环对全部单组
 * 候选仅做按位或与 popcount，仅对三机位同时可见且尚未被任一对满足的少数多组候选做精确
 * 位图核验，并结合主/次目标上界剪枝，避免在组合枚举中反复遍历原始观测。
 *
 * ── 局限说明 ────────────────────────────────────────────────────────────────
 *  1. 本模块仅衡量几何可见覆盖（`|dot| <= 0.9`），不预测像素对比度、光照反光或 B2/B3
 *     剖面测量最终会判为 `seam` 还是 `flat`，几何达标不等于必然被采纳或提升重建精度。
 *  2. `hasGone === true` 候选计入主覆盖目标以对齐 B5 统计，但在 B5 中该类候选无法入选；
 *     当前通过第 2 级目标在同覆盖数下优先无消失缝候选，不牺牲总几何覆盖。
 *  3. 当存在强多视角协同（单张零增益、两三张联合高增益）时，`budget = 3` 的全局最优集合
 *     的首张前缀可能低于 `budget = 1` 独立求解的最优单张；算法在所有预算耗尽最优组合内
 *     最大化前缀收益以兼顾 1/2/3 对照曲线。
 *  4. 精确三视角搜索复杂度为 `O(M^3 · ceil(N/32))`；面向标准 72 机位网格在毫秒级完成，
 *     若自定义极大机位表（如 M >> 200）耗时将按立方增长。
 */

const NONCOLLINEAR_COS = 0.9;
const RETAKE_ELEVATIONS = Object.freeze([15, 30, 45]);
const RETAKE_AZIMUTH_STEP = 15;
const FIXED_CONTROL_ANGLES = Object.freeze([
  Object.freeze([45, 30]),
  Object.freeze([135, 30]),
  Object.freeze([225, 30]),
]);
const MIN_BUDGET = 1;
const MAX_BUDGET = 3;
const DIR_EPS = 1e-12;
const ANGLE_EPS = 1e-9;
const DISP_SCALE = 1e9;

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isFiniteNumber = (v) => typeof v === 'number' && Number.isFinite(v);
const isNonEmptyString = (v) => typeof v === 'string' && v.trim().length > 0;

function popcount32(x) {
  let v = x >>> 0;
  v -= (v >>> 1) & 0x55555555;
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

function normalizeDir(dir, label) {
  if (!Array.isArray(dir) || dir.length !== 3 || !dir.every(isFiniteNumber)) {
    throw new TypeError(`${label} 的 dir 必须是长度为 3 的有限数值数组`);
  }
  const len = Math.hypot(dir[0], dir[1], dir[2]);
  if (!(len > DIR_EPS)) {
    throw new RangeError(`${label} 的 dir 长度过小或为零向量`);
  }
  return [dir[0] / len, dir[1] / len, dir[2] / len];
}

function normalizeAz(az) {
  const mod = ((az % 360) + 360) % 360;
  return mod === 0 || Math.abs(mod - 360) <= ANGLE_EPS ? 0 : mod;
}

function azimuthMatches(normAz, targetAz) {
  const diff = Math.abs(normAz - targetAz);
  return Math.min(diff, 360 - diff) <= ANGLE_EPS;
}

function absDot(a, b) {
  return Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2]);
}

function isIndependentDir(a, b) {
  return absDot(a, b) <= NONCOLLINEAR_COS;
}

function parseVisibility(visibility) {
  if (!isPlainObject(visibility)) {
    throw new TypeError('visibility 必须是对象 { views, candidates }');
  }
  if (!Array.isArray(visibility.views)) {
    throw new TypeError('visibility.views 必须是数组');
  }
  if (!Array.isArray(visibility.candidates)) {
    throw new TypeError('visibility.candidates 必须是数组');
  }

  const viewMap = new Map();
  const existingViews = [];
  for (let i = 0; i < visibility.views.length; i++) {
    const raw = visibility.views[i];
    if (!isPlainObject(raw)) {
      throw new TypeError(`visibility.views[${i}] 必须是对象`);
    }
    if (!isNonEmptyString(raw.photoId)) {
      throw new TypeError(`visibility.views[${i}].photoId 必须是非空字符串`);
    }
    if (viewMap.has(raw.photoId)) {
      throw new RangeError(`visibility.views 存在重复 photoId: ${raw.photoId}`);
    }
    if (typeof raw.existing !== 'boolean') {
      throw new TypeError(`visibility.views[${i}].existing 必须是布尔值`);
    }
    const dir = normalizeDir(raw.dir, `visibility.views[${i}] (${raw.photoId})`);
    const view = { photoId: raw.photoId, dir, existing: raw.existing };
    viewMap.set(raw.photoId, view);
    if (raw.existing) existingViews.push(view);
  }

  const candidateIds = new Set();
  const candidates = [];
  for (let i = 0; i < visibility.candidates.length; i++) {
    const raw = visibility.candidates[i];
    if (!isPlainObject(raw)) {
      throw new TypeError(`visibility.candidates[${i}] 必须是对象`);
    }
    if (!isNonEmptyString(raw.id)) {
      throw new TypeError(`visibility.candidates[${i}].id 必须是非空字符串`);
    }
    if (candidateIds.has(raw.id)) {
      throw new RangeError(`visibility.candidates 存在重复 id: ${raw.id}`);
    }
    candidateIds.add(raw.id);

    if (raw.hasGone !== undefined && typeof raw.hasGone !== 'boolean') {
      throw new TypeError(`visibility.candidates[${i}].hasGone 必须是布尔值或省略`);
    }
    if (!Array.isArray(raw.groups)) {
      throw new TypeError(`visibility.candidates[${i}].groups 必须是数组`);
    }

    const groupKeys = new Set();
    const groups = [];
    for (let j = 0; j < raw.groups.length; j++) {
      const g = raw.groups[j];
      if (!isPlainObject(g)) {
        throw new TypeError(`visibility.candidates[${i}].groups[${j}] 必须是对象`);
      }
      if (!isNonEmptyString(g.key)) {
        throw new TypeError(`visibility.candidates[${i}].groups[${j}].key 必须是非空字符串`);
      }
      if (groupKeys.has(g.key)) {
        throw new RangeError(`候选 ${raw.id} 存在重复缝组 key: ${g.key}`);
      }
      groupKeys.add(g.key);

      if (!Array.isArray(g.visibleIn)) {
        throw new TypeError(`候选 ${raw.id} 缝组 ${g.key} 的 visibleIn 必须是数组`);
      }
      const uniqueVisible = [];
      const seenInGroup = new Set();
      for (let k = 0; k < g.visibleIn.length; k++) {
        const pid = g.visibleIn[k];
        if (!isNonEmptyString(pid)) {
          throw new TypeError(`候选 ${raw.id} 缝组 ${g.key} 的 visibleIn[${k}] 必须是非空字符串`);
        }
        if (!viewMap.has(pid)) {
          throw new RangeError(`候选 ${raw.id} 缝组 ${g.key} 引用了未知视角: ${pid}`);
        }
        // 同一视角在 visibleIn 中重复出现只计一条视线（同一视角不互证）。
        if (!seenInGroup.has(pid)) {
          seenInGroup.add(pid);
          uniqueVisible.push(pid);
        }
      }
      groups.push({ key: g.key, visibleIn: uniqueVisible });
    }

    candidates.push({
      id: raw.id,
      hasGone: raw.hasGone === true,
      groups,
    });
  }

  return { viewMap, existingViews, candidates };
}

function parsePoses(poses, viewMap, budget) {
  if (!Array.isArray(poses)) {
    throw new TypeError('poses 必须是数组');
  }
  if (poses.length < budget) {
    throw new RangeError(`候选补拍机位数量 (${poses.length}) 小于预算 (${budget})`);
  }

  const seenIds = new Set();
  const parsed = [];
  for (let i = 0; i < poses.length; i++) {
    const raw = poses[i];
    if (!isPlainObject(raw)) {
      throw new TypeError(`poses[${i}] 必须是对象`);
    }
    if (!isNonEmptyString(raw.photoId)) {
      throw new TypeError(`poses[${i}].photoId 必须是非空字符串`);
    }
    if (seenIds.has(raw.photoId)) {
      throw new RangeError(`poses 存在重复 photoId: ${raw.photoId}`);
    }
    const view = viewMap.get(raw.photoId);
    if (!view) {
      throw new RangeError(`poses[${i}] 引用了未知视角: ${raw.photoId}`);
    }
    if (view.existing) {
      throw new RangeError(`poses[${i}] (${raw.photoId}) 已属于原有机位，不能作为补拍候选`);
    }
    if (!isFiniteNumber(raw.az)) {
      throw new TypeError(`poses[${i}].az 必须是有限数值`);
    }
    if (!isFiniteNumber(raw.el) || raw.el < -90 || raw.el > 90) {
      throw new RangeError(`poses[${i}].el 必须是 [-90, 90] 内的有限数值`);
    }
    seenIds.add(raw.photoId);
    parsed.push({
      photoId: raw.photoId,
      az: normalizeAz(raw.az),
      el: raw.el,
      dir: view.dir,
    });
  }

  const fixed = [];
  const fixedIndices = [];
  const usedFixed = new Set();
  for (let t = 0; t < budget; t++) {
    const [targetAz, targetEl] = FIXED_CONTROL_ANGLES[t];
    const matches = [];
    for (let i = 0; i < parsed.length; i++) {
      if (azimuthMatches(parsed[i].az, targetAz) && Math.abs(parsed[i].el - targetEl) <= ANGLE_EPS) {
        matches.push(i);
      }
    }
    if (matches.length === 0) {
      throw new RangeError(`poses 缺少固定对照机位 (az=${targetAz}, el=${targetEl})`);
    }
    if (matches.length > 1) {
      throw new RangeError(`poses 中存在多个匹配固定对照 (az=${targetAz}, el=${targetEl}) 的机位`);
    }
    const idx = matches[0];
    if (usedFixed.has(idx)) {
      throw new RangeError(`固定对照机位重复: ${parsed[idx].photoId}`);
    }
    usedFixed.add(idx);
    fixed.push(parsed[idx].photoId);
    fixedIndices.push(idx);
  }

  return { parsed, fixed, fixedIndices };
}

function hasIndependentPairInDirs(dirs) {
  for (let i = 0; i < dirs.length; i++) {
    const a = dirs[i];
    for (let j = i + 1; j < dirs.length; j++) {
      if (isIndependentDir(a, dirs[j])) return true;
    }
  }
  return false;
}

/**
 * 生成 72 个标准补拍候选机位：`el ∈ {15, 30, 45}`、`az ∈ {0, 15, ..., 345}`，
 * 按 `el` 升序、再按 `az` 升序排列。
 *
 * @returns {Array<{photoId: string, az: number, el: number}>}
 */
export function retakePoses() {
  const list = [];
  for (const el of RETAKE_ELEVATIONS) {
    for (let az = 0; az < 360; az += RETAKE_AZIMUTH_STEP) {
      list.push({ photoId: `retake-${az}-${el}`, az, el });
    }
  }
  return list;
}

/**
 * 计算「全部原机位 + 额外补拍 `photoIds`」下的几何覆盖结果。
 * `photoIds = []` 表示仅原机位的基础覆盖。
 *
 * @param {object} input
 * @param {object} input.visibility  C1 输出的 `{ views, candidates }`
 * @param {string[]} input.photoIds  额外补拍的 `photoId` 数组（禁止未知、重复或原机位）
 * @returns {{ coveredIds: string[], covered: number, total: number }}
 */
export function coverageFor(input) {
  if (!isPlainObject(input)) {
    throw new TypeError('coverageFor 参数必须是对象 { visibility, photoIds }');
  }
  const { visibility, photoIds } = input;
  const { viewMap, candidates } = parseVisibility(visibility);

  if (!Array.isArray(photoIds)) {
    throw new TypeError('photoIds 必须是数组');
  }
  const extraSet = new Set();
  for (let i = 0; i < photoIds.length; i++) {
    const pid = photoIds[i];
    if (!isNonEmptyString(pid)) {
      throw new TypeError(`photoIds[${i}] 必须是非空字符串`);
    }
    const view = viewMap.get(pid);
    if (!view) {
      throw new RangeError(`photoIds[${i}] 引用了未知视角: ${pid}`);
    }
    if (view.existing) {
      throw new RangeError(`photoIds[${i}] (${pid}) 已属于原有机位，属于重复视角`);
    }
    if (extraSet.has(pid)) {
      throw new RangeError(`photoIds 存在重复视角: ${pid}`);
    }
    extraSet.add(pid);
  }

  const coveredIds = [];
  for (const cand of candidates) {
    if (cand.groups.length === 0) continue;
    let allCovered = true;
    for (const group of cand.groups) {
      const dirs = [];
      for (const pid of group.visibleIn) {
        const view = viewMap.get(pid);
        if (view.existing || extraSet.has(pid)) {
          dirs.push(view.dir);
        }
      }
      if (dirs.length < 2 || !hasIndependentPairInDirs(dirs)) {
        allCovered = false;
        break;
      }
    }
    if (allCovered) coveredIds.push(cand.id);
  }

  return {
    coveredIds,
    covered: coveredIds.length,
    total: candidates.length,
  };
}

function compareLexPhotoIds(idsA, idsB) {
  const len = idsA.length;
  for (let i = 0; i < len; i++) {
    if (idsA[i] !== idsB[i]) {
      return idsA[i] < idsB[i] ? 1 : -1;
    }
  }
  return 0;
}

/**
 * 严格全序比较两个候选解得分对象；返回 > 0 表示 `a` 严格优于 `b`。
 */
function compareScore(a, b) {
  if (a.finalGain !== b.finalGain) return a.finalGain - b.finalGain;
  if (a.nonGoneFinalGain !== b.nonGoneFinalGain) return a.nonGoneFinalGain - b.nonGoneFinalGain;
  if (a.prefixGainSum !== b.prefixGainSum) return a.prefixGainSum - b.prefixGainSum;
  if (a.prefix1Gain !== b.prefix1Gain) return a.prefix1Gain - b.prefix1Gain;
  if (a.nonGonePrefixSum !== b.nonGonePrefixSum) return a.nonGonePrefixSum - b.nonGonePrefixSum;
  if (a.nonGonePrefix1Gain !== b.nonGonePrefix1Gain) return a.nonGonePrefix1Gain - b.nonGonePrefix1Gain;
  if (a.satisfiedGroups !== b.satisfiedGroups) return a.satisfiedGroups - b.satisfiedGroups;
  if (a.prefixSatGroupsSum !== b.prefixSatGroupsSum) return a.prefixSatGroupsSum - b.prefixSatGroupsSum;
  if (a.synergyProgress !== b.synergyProgress) return a.synergyProgress - b.synergyProgress;
  if (a.prefixSynergyProgSum !== b.prefixSynergyProgSum) return a.prefixSynergyProgSum - b.prefixSynergyProgSum;
  if (a.internalDispMin !== b.internalDispMin) return a.internalDispMin - b.internalDispMin;
  if (a.internalDispMean !== b.internalDispMean) return a.internalDispMean - b.internalDispMean;
  if (a.existingDispMean !== b.existingDispMean) return a.existingDispMean - b.existingDispMean;
  if (a.prefixExistingDisp !== b.prefixExistingDisp) return a.prefixExistingDisp - b.prefixExistingDisp;
  return compareLexPhotoIds(a.photoIds, b.photoIds);
}

/**
 * 在预算 `budget ∈ {1, 2, 3}` 下，输出推荐补拍序列 `recommended` 与固定对照序列 `fixed`。
 *
 * @param {object} input
 * @param {object} input.visibility  C1 输出的 `{ views, candidates }`
 * @param {Array<{photoId: string, az: number, el: number}>} input.poses  候选补拍机位列表
 * @param {number} [input.budget=3]  补拍预算，仅允许整数 1..3
 * @returns {{ recommended: string[], fixed: string[] }}
 */
export function planRetakes(input) {
  if (!isPlainObject(input)) {
    throw new TypeError('planRetakes 参数必须是对象 { visibility, poses, budget }');
  }
  const { visibility, poses, budget = MAX_BUDGET } = input;
  if (!Number.isInteger(budget) || budget < MIN_BUDGET || budget > MAX_BUDGET) {
    throw new RangeError(`budget 必须是 ${MIN_BUDGET}..${MAX_BUDGET} 的整数，收到: ${String(budget)}`);
  }

  const { viewMap, existingViews, candidates } = parseVisibility(visibility);
  const { parsed: poseList, fixed, fixedIndices } = parsePoses(poses, viewMap, budget);
  const M = poseList.length;
  const poseIndexById = new Map();
  for (let p = 0; p < M; p++) poseIndexById.set(poseList[p].photoId, p);

  // 1. 预计算补拍机位两两独立矩阵与对齐度矩阵，以及各补拍机位相对原机位的分离度。
  const poseIndep = new Uint8Array(M * M);
  const poseSep = new Float64Array(M * M); // 1 - |dot|
  for (let p = 0; p < M; p++) {
    const dp = poseList[p].dir;
    for (let q = p + 1; q < M; q++) {
      const d = absDot(dp, poseList[q].dir);
      const sep = Math.max(0, 1 - d);
      poseSep[p * M + q] = sep;
      poseSep[q * M + p] = sep;
      if (d <= NONCOLLINEAR_COS) {
        poseIndep[p * M + q] = 1;
        poseIndep[q * M + p] = 1;
      }
    }
  }

  const poseExistingSep = new Float64Array(M);
  if (existingViews.length > 0) {
    for (let p = 0; p < M; p++) {
      const dp = poseList[p].dir;
      let maxDot = 0;
      for (let e = 0; e < existingViews.length; e++) {
        const d = absDot(dp, existingViews[e].dir);
        if (d > maxDot) maxDot = d;
      }
      poseExistingSep[p] = Math.max(0, 1 - maxDot);
    }
  }

  // 2. 将所有「尚未被原机位覆盖且存在可达方案」的候选与其未满足缝组规约为紧凑位图。
  const activeCands = []; // { hasGone, groups: [{ singlePoses, visiblePoses, completablePoses }] }
  const activeGroupsFlat = []; // 指向全部可达未覆盖候选的未满足缝组，用于次级进度/协同统计

  for (const cand of candidates) {
    if (cand.groups.length === 0) continue;
    const unsatGroups = [];
    let impossible = false;

    for (const group of cand.groups) {
      const existDirs = [];
      const visPoseIndices = [];
      for (const pid of group.visibleIn) {
        const view = viewMap.get(pid);
        if (view.existing) {
          existDirs.push(view.dir);
        } else {
          const pIdx = poseIndexById.get(pid);
          if (pIdx !== undefined) visPoseIndices.push(pIdx);
        }
      }

      // 已被原机位满足：跳过此组。
      if (existDirs.length >= 2 && hasIndependentPairInDirs(existDirs)) continue;

      // 找出能与任一原机位组成独立对的单补拍机位 A_g。
      const singlePoses = [];
      if (existDirs.length > 0) {
        for (let i = 0; i < visPoseIndices.length; i++) {
          const p = visPoseIndices[i];
          const dp = poseList[p].dir;
          for (let e = 0; e < existDirs.length; e++) {
            if (isIndependentDir(dp, existDirs[e])) {
              singlePoses.push(p);
              break;
            }
          }
        }
      }

      // 找出在 P_g 内存在至少一个独立搭档的机位（成对协同可补齐）。
      const completablePoses = [];
      for (let i = 0; i < visPoseIndices.length; i++) {
        const p = visPoseIndices[i];
        let hasPartner = false;
        for (let j = 0; j < visPoseIndices.length; j++) {
          if (i !== j && poseIndep[p * M + visPoseIndices[j]]) {
            hasPartner = true;
            break;
          }
        }
        if (hasPartner) completablePoses.push(p);
      }

      if (singlePoses.length === 0 && completablePoses.length === 0) {
        impossible = true;
        break;
      }

      unsatGroups.push({
        singlePoses,
        visiblePoses: visPoseIndices,
        completablePoses,
      });
    }

    if (impossible || unsatGroups.length === 0) continue;
    activeCands.push({ hasGone: cand.hasGone, groups: unsatGroups });
    for (const g of unsatGroups) activeGroupsFlat.push(g);
  }

  const N = activeCands.length;
  const W = Math.ceil(N / 32);
  const G = activeGroupsFlat.length;
  const GW = Math.ceil(G / 32);

  // 非消失缝候选位掩码（用于次级目标）。
  const nonGoneMask = new Uint32Array(W);
  for (let c = 0; c < N; c++) {
    if (!activeCands[c].hasGone) nonGoneMask[c >>> 5] |= (1 << (c & 31)) >>> 0;
  }

  // 全量未满足缝组位图（每个补拍机位一份，用于快速计算 satisfiedGroups & synergyProgress）。
  const allSingleSat = new Uint32Array(M * GW);
  const allPoseVis = new Uint32Array(M * GW);
  const allPoseCompletable = new Uint32Array(M * GW);
  for (let g = 0; g < G; g++) {
    const grp = activeGroupsFlat[g];
    const word = g >>> 5;
    const bit = (1 << (g & 31)) >>> 0;
    for (let i = 0; i < grp.singlePoses.length; i++) {
      allSingleSat[grp.singlePoses[i] * GW + word] |= bit;
    }
    for (let i = 0; i < grp.visiblePoses.length; i++) {
      allPoseVis[grp.visiblePoses[i] * GW + word] |= bit;
    }
    for (let i = 0; i < grp.completablePoses.length; i++) {
      allPoseCompletable[grp.completablePoses[i] * GW + word] |= bit;
    }
  }

  // 3. 按单组 / 多组候选构建单机位与成对达标位图。
  const singleCandMask = new Uint32Array(M * W);
  const multiCands = []; // { candIdx, words, lastMask, singleSat: Uint32Array(M*words), poseVis: Uint32Array(M*words), seesPose: Uint8Array(M) }

  // 先处理单机位达标位图，同时为多组候选建紧凑组位图。
  for (let c = 0; c < N; c++) {
    const groups = activeCands[c].groups;
    const cWord = c >>> 5;
    const cBit = (1 << (c & 31)) >>> 0;
    if (groups.length === 1) {
      const sp = groups[0].singlePoses;
      for (let i = 0; i < sp.length; i++) {
        singleCandMask[sp[i] * W + cWord] |= cBit;
      }
    } else {
      const k = groups.length;
      const words = Math.ceil(k / 32);
      const lastBits = k & 31;
      const lastMask = lastBits === 0 ? 0xffffffff : (0xffffffff >>> (32 - lastBits));
      const singleSat = new Uint32Array(M * words);
      const poseVis = new Uint32Array(M * words);
      const seesPose = new Uint8Array(M);

      for (let gi = 0; gi < k; gi++) {
        const grp = groups[gi];
        const gw = gi >>> 5;
        const gb = (1 << (gi & 31)) >>> 0;
        for (let i = 0; i < grp.singlePoses.length; i++) {
          singleSat[grp.singlePoses[i] * words + gw] |= gb;
        }
        for (let i = 0; i < grp.visiblePoses.length; i++) {
          const p = grp.visiblePoses[i];
          poseVis[p * words + gw] |= gb;
          seesPose[p] = 1;
        }
      }

      // 单机位即可覆盖该多组候选的情形。
      for (let p = 0; p < M; p++) {
        if (!seesPose[p]) continue;
        let all = true;
        const base = p * words;
        for (let w = 0; w < words; w++) {
          const expected = w === words - 1 ? lastMask : 0xffffffff;
          if ((singleSat[base + w] >>> 0) !== expected) {
            all = false;
            break;
          }
        }
        if (all) singleCandMask[p * W + cWord] |= cBit;
      }

      multiCands.push({
        candIdx: c,
        cWord,
        cBit,
        hasGone: activeCands[c].hasGone,
        words,
        lastMask,
        singleSat,
        poseVis,
        seesPose,
      });
    }
  }

  // 预计算每个单机位的覆盖数、无消失缝覆盖数、已满足组数、协同推进数。
  const singleGain = new Int32Array(M);
  const singleNonGoneGain = new Int32Array(M);
  const singleSatGroups = new Int32Array(M);
  const singleSynergyProg = new Int32Array(M);
  for (let p = 0; p < M; p++) {
    let gAll = 0;
    let gClean = 0;
    const baseW = p * W;
    for (let w = 0; w < W; w++) {
      const m = singleCandMask[baseW + w];
      gAll += popcount32(m);
      gClean += popcount32(m & nonGoneMask[w]);
    }
    singleGain[p] = gAll;
    singleNonGoneGain[p] = gClean;

    let sat = 0;
    let prog = 0;
    const baseGW = p * GW;
    for (let w = 0; w < GW; w++) {
      const s = allSingleSat[baseGW + w];
      sat += popcount32(s);
      prog += popcount32(allPoseCompletable[baseGW + w] & ~s);
    }
    singleSatGroups[p] = sat;
    singleSynergyProg[p] = prog;
  }

  // 辅助：计算给定 2 或 3 机位集合的 (satisfiedGroups, synergyProgress)。
  function groupProgress2(p, q) {
    const bp = p * GW;
    const bq = q * GW;
    const ind = poseIndep[p * M + q];
    let sat = 0;
    let prog = 0;
    for (let w = 0; w < GW; w++) {
      let s = allSingleSat[bp + w] | allSingleSat[bq + w];
      if (ind) s |= allPoseVis[bp + w] & allPoseVis[bq + w];
      sat += popcount32(s);
      prog += popcount32((allPoseCompletable[bp + w] | allPoseCompletable[bq + w]) & ~s);
    }
    return [sat, prog];
  }

  function groupProgress3(p, q, r) {
    const bp = p * GW;
    const bq = q * GW;
    const br = r * GW;
    const ipq = poseIndep[p * M + q];
    const ipr = poseIndep[p * M + r];
    const iqr = poseIndep[q * M + r];
    let sat = 0;
    let prog = 0;
    for (let w = 0; w < GW; w++) {
      let s = allSingleSat[bp + w] | allSingleSat[bq + w] | allSingleSat[br + w];
      if (ipq) s |= allPoseVis[bp + w] & allPoseVis[bq + w];
      if (ipr) s |= allPoseVis[bp + w] & allPoseVis[br + w];
      if (iqr) s |= allPoseVis[bq + w] & allPoseVis[br + w];
      sat += popcount32(s);
      prog += popcount32(
        (allPoseCompletable[bp + w] | allPoseCompletable[bq + w] | allPoseCompletable[br + w]) & ~s,
      );
    }
    return [sat, prog];
  }

  // ── Budget = 1：直接精确枚举全部 M 个单机位 ────────────────────────────────
  if (budget === 1) {
    let best = null;
    for (let p = 0; p < M; p++) {
      const score = {
        finalGain: singleGain[p],
        nonGoneFinalGain: singleNonGoneGain[p],
        prefixGainSum: 0,
        prefix1Gain: 0,
        nonGonePrefixSum: 0,
        nonGonePrefix1Gain: 0,
        satisfiedGroups: singleSatGroups[p],
        prefixSatGroupsSum: 0,
        synergyProgress: singleSynergyProg[p],
        prefixSynergyProgSum: 0,
        internalDispMin: DISP_SCALE,
        internalDispMean: DISP_SCALE,
        existingDispMean: Math.round(poseExistingSep[p] * DISP_SCALE),
        prefixExistingDisp: 0,
        photoIds: [poseList[p].photoId],
      };
      if (!best || compareScore(score, best) > 0) best = score;
    }
    return { recommended: best.photoIds, fixed };
  }

  // 4. 预计算全部成对 (p < q) 达标位图与成对增益（用于 budget=2 与 budget=3）。
  const pairCount = (M * (M - 1)) / 2;
  const pairOffset = new Int32Array(M);
  {
    let acc = 0;
    for (let p = 0; p < M; p++) {
      pairOffset[p] = acc;
      acc += M - 1 - p;
    }
  }
  const pairIndex = (p, q) => (p < q ? pairOffset[p] + (q - p - 1) : pairOffset[q] + (p - q - 1));

  const pairCandMask = new Uint32Array(pairCount * W);
  const pairGain = new Int32Array(pairCount);
  const pairNonGoneGain = new Int32Array(pairCount);

  // 为单组候选建立直接按候选遍历的索引列表以加速成对预计算。
  const singleGroupCands = [];
  for (let c = 0; c < N; c++) {
    if (activeCands[c].groups.length === 1) {
      const grp = activeCands[c].groups[0];
      const visFlag = new Uint8Array(M);
      for (let i = 0; i < grp.visiblePoses.length; i++) visFlag[grp.visiblePoses[i]] = 1;
      singleGroupCands.push({
        cWord: c >>> 5,
        cBit: (1 << (c & 31)) >>> 0,
        visPoses: grp.visiblePoses,
        visFlag,
      });
    }
  }

  // 先用 singleCandMask[p] | singleCandMask[q] 填充所有对。
  for (let p = 0; p < M; p++) {
    const bp = p * W;
    for (let q = p + 1; q < M; q++) {
      const bq = q * W;
      const outBase = pairIndex(p, q) * W;
      for (let w = 0; w < W; w++) {
        pairCandMask[outBase + w] = singleCandMask[bp + w] | singleCandMask[bq + w];
      }
    }
  }

  // 再叠加单组候选的成对独立覆盖（只遍历该组可见机位对，而非 M^2）。
  for (let idx = 0; idx < singleGroupCands.length; idx++) {
    const { cWord, cBit, visPoses } = singleGroupCands[idx];
    const len = visPoses.length;
    for (let i = 0; i < len; i++) {
      const p = visPoses[i];
      for (let j = i + 1; j < len; j++) {
        const q = visPoses[j];
        if (poseIndep[p * M + q]) {
          pairCandMask[pairIndex(p, q) * W + cWord] |= cBit;
        }
      }
    }
  }

  // 再叠加多组候选的成对达标（只遍历同时可见机位，或任一机位可见且两机位合力覆盖全组）。
  for (let m = 0; m < multiCands.length; m++) {
    const mc = multiCands[m];
    const { cWord, cBit, words, lastMask, singleSat, poseVis, seesPose } = mc;
    // 只有至少看到该候选某一组的机位才可能改变该候选状态；记录全部可见机位。
    const relevant = [];
    for (let p = 0; p < M; p++) if (seesPose[p]) relevant.push(p);
    for (let i = 0; i < relevant.length; i++) {
      const p = relevant[i];
      const bp = p * words;
      for (let j = i + 1; j < relevant.length; j++) {
        const q = relevant[j];
        const bq = q * words;
        const ind = poseIndep[p * M + q];
        let all = true;
        for (let w = 0; w < words; w++) {
          let s = singleSat[bp + w] | singleSat[bq + w];
          if (ind) s |= poseVis[bp + w] & poseVis[bq + w];
          const expected = w === words - 1 ? lastMask : 0xffffffff;
          if ((s >>> 0) !== expected) {
            all = false;
            break;
          }
        }
        if (all) pairCandMask[pairIndex(p, q) * W + cWord] |= cBit;
      }
    }
  }

  // 统计所有成对总覆盖数与无消失缝覆盖数。
  for (let pi = 0; pi < pairCount; pi++) {
    const base = pi * W;
    let gAll = 0;
    let gClean = 0;
    for (let w = 0; w < W; w++) {
      const mask = pairCandMask[base + w];
      gAll += popcount32(mask);
      gClean += popcount32(mask & nonGoneMask[w]);
    }
    pairGain[pi] = gAll;
    pairNonGoneGain[pi] = gClean;
  }

  // ── Budget = 2：精确枚举全部 C(M, 2) 对及其 2 种排列 ──────────────────────
  if (budget === 2) {
    let best = null;
    for (let p = 0; p < M; p++) {
      for (let q = p + 1; q < M; q++) {
        const pi = pairIndex(p, q);
        const finalGain = pairGain[pi];
        if (best && finalGain < best.finalGain) continue;
        const nonGoneFinalGain = pairNonGoneGain[pi];
        if (best && finalGain === best.finalGain && nonGoneFinalGain < best.nonGoneFinalGain) continue;

        const [satGroups, synProg] = groupProgress2(p, q);
        const sep = Math.round(poseSep[p * M + q] * DISP_SCALE);
        const existMean = Math.round(((poseExistingSep[p] + poseExistingSep[q]) / 2) * DISP_SCALE);

        for (const [a, b] of [[p, q], [q, p]]) {
          const score = {
            finalGain,
            nonGoneFinalGain,
            prefixGainSum: singleGain[a],
            prefix1Gain: singleGain[a],
            nonGonePrefixSum: singleNonGoneGain[a],
            nonGonePrefix1Gain: singleNonGoneGain[a],
            satisfiedGroups: satGroups,
            prefixSatGroupsSum: singleSatGroups[a],
            synergyProgress: synProg,
            prefixSynergyProgSum: singleSynergyProg[a],
            internalDispMin: sep,
            internalDispMean: sep,
            existingDispMean: existMean,
            prefixExistingDisp: Math.round(poseExistingSep[a] * DISP_SCALE),
            photoIds: [poseList[a].photoId, poseList[b].photoId],
          };
          if (!best || compareScore(score, best) > 0) best = score;
        }
      }
    }
    return { recommended: best.photoIds, fixed };
  }

  // ── Budget = 3：精确枚举全部 C(M, 3) 三元组及其 6 种排列 ──────────────────
  // 判定某个多组候选在 {p, q, r} 下是否全部组满足。
  function multiCandSatisfied3(mc, p, q, r) {
    const { words, lastMask, singleSat, poseVis } = mc;
    const bp = p * words;
    const bq = q * words;
    const br = r * words;
    const ipq = poseIndep[p * M + q];
    const ipr = poseIndep[p * M + r];
    const iqr = poseIndep[q * M + r];
    for (let w = 0; w < words; w++) {
      let s = singleSat[bp + w] | singleSat[bq + w] | singleSat[br + w];
      if (ipq) s |= poseVis[bp + w] & poseVis[bq + w];
      if (ipr) s |= poseVis[bp + w] & poseVis[br + w];
      if (iqr) s |= poseVis[bq + w] & poseVis[br + w];
      const expected = w === words - 1 ? lastMask : 0xffffffff;
      if ((s >>> 0) !== expected) return false;
    }
    return true;
  }

  let best = null;
  const PERMS3 = [
    [0, 1, 2], [0, 2, 1],
    [1, 0, 2], [1, 2, 0],
    [2, 0, 1], [2, 1, 0],
  ];

  function evaluateTripleFull(p, q, r, finalGain, nonGoneFinalGain) {
    const [satGroups, synProg] = groupProgress3(p, q, r);
    const spq = poseSep[p * M + q];
    const spr = poseSep[p * M + r];
    const sqr = poseSep[q * M + r];
    const internalDispMin = Math.round(Math.min(spq, spr, sqr) * DISP_SCALE);
    const internalDispMean = Math.round(((spq + spr + sqr) / 3) * DISP_SCALE);
    const existingDispMean = Math.round(
      ((poseExistingSep[p] + poseExistingSep[q] + poseExistingSep[r]) / 3) * DISP_SCALE,
    );

    const triple = [p, q, r];
    const pairSatCache = [
      groupProgress2(p, q),
      groupProgress2(p, r),
      groupProgress2(q, r),
    ];
    const pairProg = (u, v) => {
      if ((u === p && v === q) || (u === q && v === p)) return pairSatCache[0];
      if ((u === p && v === r) || (u === r && v === p)) return pairSatCache[1];
      return pairSatCache[2];
    };

    for (let k = 0; k < 6; k++) {
      const a = triple[PERMS3[k][0]];
      const b = triple[PERMS3[k][1]];
      const c = triple[PERMS3[k][2]];
      const piAB = pairIndex(a, b);
      const g1 = singleGain[a];
      const g2 = pairGain[piAB];
      const ng1 = singleNonGoneGain[a];
      const ng2 = pairNonGoneGain[piAB];
      const [sat2, syn2] = pairProg(a, b);

      const score = {
        finalGain,
        nonGoneFinalGain,
        prefixGainSum: g1 + g2,
        prefix1Gain: g1,
        nonGonePrefixSum: ng1 + ng2,
        nonGonePrefix1Gain: ng1,
        satisfiedGroups: satGroups,
        prefixSatGroupsSum: singleSatGroups[a] + sat2,
        synergyProgress: synProg,
        prefixSynergyProgSum: singleSynergyProg[a] + syn2,
        internalDispMin,
        internalDispMean,
        existingDispMean,
        prefixExistingDisp: Math.round(poseExistingSep[a] * DISP_SCALE),
        photoIds: [poseList[a].photoId, poseList[b].photoId, poseList[c].photoId],
      };
      if (!best || compareScore(score, best) > 0) best = score;
    }
  }

  // 用固定对照三元组热启动剪枝上界，随后在全部 C(M, 3) 三元组上做精确搜索。
  {
    const sortedFixed = fixedIndices.slice().sort((a, b) => a - b);
    const [fp, fq, fr] = sortedFixed;
    const basePQ = pairIndex(fp, fq) * W;
    const basePR = pairIndex(fp, fr) * W;
    const baseQR = pairIndex(fq, fr) * W;
    let baseGain = 0;
    let baseClean = 0;
    for (let w = 0; w < W; w++) {
      const mask = pairCandMask[basePQ + w] | pairCandMask[basePR + w] | pairCandMask[baseQR + w];
      baseGain += popcount32(mask);
      baseClean += popcount32(mask & nonGoneMask[w]);
    }
    for (let m = 0; m < multiCands.length; m++) {
      const mc = multiCands[m];
      if (!mc.seesPose[fp] || !mc.seesPose[fq] || !mc.seesPose[fr]) continue;
      if ((pairCandMask[basePQ + mc.cWord] | pairCandMask[basePR + mc.cWord] | pairCandMask[baseQR + mc.cWord]) & mc.cBit) {
        continue;
      }
      if (multiCandSatisfied3(mc, fp, fq, fr)) {
        baseGain++;
        if (!mc.hasGone) baseClean++;
      }
    }
    evaluateTripleFull(fp, fq, fr, baseGain, baseClean);
  }

  const candPQ = [];
  const multiLen = multiCands.length;

  for (let p = 0; p < M - 2; p++) {
    for (let q = p + 1; q < M - 1; q++) {
      const basePQ = pairIndex(p, q) * W;

      // 收集同时被 p 和 q 可见、且尚未被 {p, q} 满足的多组候选（其余不可能只因加入 r 才从零到全满）。
      candPQ.length = 0;
      for (let m = 0; m < multiLen; m++) {
        const mc = multiCands[m];
        if (mc.seesPose[p] && mc.seesPose[q] && !(pairCandMask[basePQ + mc.cWord] & mc.cBit)) {
          candPQ.push(mc);
        }
      }
      const candPQLen = candPQ.length;

      for (let r = q + 1; r < M; r++) {
        const basePR = pairIndex(p, r) * W;
        const baseQR = pairIndex(q, r) * W;

        let totalGain = 0;
        for (let w = 0; w < W; w++) {
          totalGain += popcount32(
            pairCandMask[basePQ + w] | pairCandMask[basePR + w] | pairCandMask[baseQR + w],
          );
        }

        // 即使 candPQ 全部被 r 补齐也达不到当前最优主目标，则直接剪枝。
        if (totalGain + candPQLen < best.finalGain) continue;

        let extraClean = 0;
        for (let i = 0; i < candPQLen; i++) {
          const mc = candPQ[i];
          if (!mc.seesPose[r]) continue;
          if ((pairCandMask[basePR + mc.cWord] | pairCandMask[baseQR + mc.cWord]) & mc.cBit) continue;
          if (multiCandSatisfied3(mc, p, q, r)) {
            totalGain++;
            if (!mc.hasGone) extraClean++;
          }
        }

        if (totalGain < best.finalGain) continue;

        let nonGoneFinalGain = extraClean;
        for (let w = 0; w < W; w++) {
          const mask = pairCandMask[basePQ + w] | pairCandMask[basePR + w] | pairCandMask[baseQR + w];
          nonGoneFinalGain += popcount32(mask & nonGoneMask[w]);
        }
        if (totalGain === best.finalGain && nonGoneFinalGain < best.nonGoneFinalGain) continue;

        evaluateTripleFull(p, q, r, totalGain, nonGoneFinalGain);
      }
    }
  }

  return { recommended: best.photoIds, fixed };
}
