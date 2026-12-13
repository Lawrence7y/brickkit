/**
 * @fileoverview Phase 18-B / 任务 B3 —— 独立离线的多视角砖缝证据汇总与保守排序器。
 *
 * ── 它回答什么 ──────────────────────────────────────────────────────────────
 * 上游两个探测器把「照片里到底有没有这条缝」拆成了两步：
 *  · `inspectCandidateSeams`（B1）只做几何与可测性筛选，逐段、逐机位给出**原始观测**
 *    （`state` / `why`）和像素窗口 `frame`（不可测必为 `frame:null`）；
 *  · `measureSeamProfile`（B2）只在给定 `{view, frame}` 上读像素，给出**新测量**
 *    （`state` / `score` / `offsetPx` / `reason`）。
 * 本模块**不自己看图**，只把两者汇总成一条结论：现有可靠的新增砖缝证据能否支撑
 * 至多一个物理可行的拆合候选；不能支撑就返回 `selectedId:null`，维持生产选择。
 *
 * ── 保守判据（与 structure-evidence.js 同向，但不借用其阈值）────────────────
 *  · 只认 `kind === 'split'` 的新增缝；其它类型照常诊断（`groups` 全量保留）但不得新采纳。
 *  · `candidate.physical.valid` 必须为 `true`；本模块不重算、不放松任何物理门槛。
 *  · 每条独立新增缝都要**自己**拿到 ≥2 个**不同 photoId** 且**非共线**的可靠窄缝测量：
 *    同一机位的不同片段只算一条视线，正/背共线（|dir·dir|>0.9）不互证；不同缝之间不互相顶替。
 *  · 有效平坦反证一票否决：原始 `flat` 只有被该段新测量明确测成 `seam` 才可纠正；
 *    新测量本身测成 `flat` 同样否决。`unusable` / `unclear` 只是不充分，不当反证也不当支持。
 *  · 消失缝不凭「没有纹理」判定：`gone` 组一律不足以支撑新采纳。
 *  · 选择按「最弱那条缝」的可靠置信度降序；同分再按独立视角数降序、id 升序，完全确定。
 *  · 生产 `search.accepted ≥ 1` 时保留生产选择（`selectedId:null`），只报告诊断。
 *
 * ── 硬约束 ──────────────────────────────────────────────────────────────────
 *  · 同步纯函数：不改入参、不读文件、不联网、无随机、无全局可变状态；结果可 JSON 序列化。
 *  · 不读真值、评分报告、样本名或件号偏好；阈值只按「独立视角 + 窄缝测量置信度」定义。
 *  · 返回的行只有 id / 判定 / 理由 / 分数 / 逐组观测；**不含模型、网格或任何像素**。
 */
const CHANGES = new Set(['new', 'gone']);
const OBS_STATES = new Set(['strong', 'flat', 'unclear', 'unusable']);
const PROFILE_STATES = new Set(['seam', 'flat', 'unclear', 'unusable']);
const NONCOLLINEAR_COS = 0.9;   // 与 structure-evidence.js 同口径：|dir1·dir2| ≤ 它才算非共线
const RELIABLE_SCORE = 0.5;     // 剖面测量的可靠线：分数不过半不算「可靠窄缝」
const MIN_VIEWS = 2;            // 每条独立新增缝至少两条互相独立的机位

const num = (v) => typeof v === 'number' && Number.isFinite(v);
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

function inputFail(message) {
  throw new TypeError(message);
}

/** 像素窗口：两段端点 + 非零横跨向量；形状不完整一律当不可测（不调用剖面测量）。 */
function frameOk(frame) {
  if (!frame || typeof frame !== 'object') return false;
  for (const point of [frame.p0, frame.p1, frame.cross]) {
    if (!Array.isArray(point) || point.length < 2 || !num(point[0]) || !num(point[1])) return false;
  }
  return Math.hypot(frame.cross[0], frame.cross[1]) > 1e-9;
}

const dirOk = (dir) => Array.isArray(dir) && dir.length >= 3 && dir.slice(0, 3).every(num);

/**
 * 一条原始观测 → 输出形状。`state` / `why` 原样保留（只在形状非法时退到最保守的值），
 * `profile` 只放对可用观测新测到的结果。
 */
function readObservation(source, views, measureSeamProfile) {
  const obs = source && typeof source === 'object' ? source : {};
  const photoId = typeof obs.photoId === 'string' ? obs.photoId : '';
  const dir = dirOk(obs.dir) ? obs.dir.slice(0, 3) : [];
  const state = OBS_STATES.has(obs.state) ? obs.state : 'unusable';
  const why = typeof obs.why === 'string' ? obs.why : '';
  const frame = frameOk(obs.frame) ? obs.frame : null;
  // 只对可用观测测量：原始已判不可用、找不到机位或窗口缺失都不测。
  const view = photoId ? views.get(photoId) : undefined;
  const profile = state !== 'unusable' && view && frame
    ? readProfile(measureSeamProfile, view, frame)
    : null;
  return { photoId, dir, state, why, frame, profile };
}

/** 新测量：形状不合法或抛错都退化成 `null`（无法作为支持或反证），绝不伪造分数。 */
function readProfile(measureSeamProfile, view, frame) {
  try {
    const p = measureSeamProfile({ view, frame });
    if (!p || typeof p !== 'object' || !PROFILE_STATES.has(p.state)) return null;
    if (!num(p.score) || p.score < 0 || p.score > 1) return null;
    return {
      state: p.state,
      score: p.score,
      reason: typeof p.reason === 'string' ? p.reason : '',
      offsetPx: num(p.offsetPx) ? p.offsetPx : null,
    };
  } catch {
    return null;
  }
}

const unitDir = (dir) => {
  const n = Math.hypot(dir[0], dir[1], dir[2]);
  return n > 0 ? [dir[0] / n, dir[1] / n, dir[2] / n] : null;
};

/**
 * 唯一一条「可靠窄缝」判据：支持票与「纠平原 flat」**共用**它。
 * 低于 `RELIABLE_SCORE` 的 seam 测量既不能当支持，也不能抹掉原始 flat 反证，
 * 否则一条 0.01 的勉强测量就能把三个视角里唯一的平坦反证冲掉。
 */
const isReliableSeam = (obs) => obs.profile?.state === 'seam'
  && obs.profile.score >= RELIABLE_SCORE && Boolean(obs.photoId) && obs.dir.length === 3;

/** 至少一对非共线的独立视线；没有则 `null`（同一机位不同片段 / 正背共线都不算两条）。 */
function independentPair(supports) {
  for (let i = 0; i < supports.length; i++) {
    for (let j = i + 1; j < supports.length; j++) {
      const a = unitDir(supports[i].dir), b = unitDir(supports[j].dir);
      if (!a || !b) continue;
      if (Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) <= NONCOLLINEAR_COS) {
        return [supports[i], supports[j]];
      }
    }
  }
  return null;
}

/**
 * 一个缝组的逐观测汇总。返回 `null` = 组形状非法（整份诊断不可信，候选保守拒绝）。
 * 每机位只留**最好的一条**可靠支持：同一视图不同片段不能凑成两条视线。
 */
function analyzeGroup(raw, views, measureSeamProfile) {
  if (!raw || typeof raw !== 'object') return null;
  const key = typeof raw.key === 'string' ? raw.key : '';
  if (!key || !CHANGES.has(raw.change) || !Array.isArray(raw.observations)) return null;
  const observations = [];
  const byView = new Map();
  let refuted = false, sawSeam = false;
  for (const source of raw.observations) {
    const obs = readObservation(source, views, measureSeamProfile);
    observations.push({ photoId: obs.photoId, dir: obs.dir, state: obs.state, why: obs.why, profile: obs.profile });
    if (obs.profile?.state === 'flat') { refuted = true; continue; }          // 新测量说平
    // 低于可靠线的 seam 测量不纠正原始 flat：反证仍然成立。
    if (obs.state === 'flat' && !isReliableSeam(obs)) { refuted = true; continue; }
    if (obs.profile?.state === 'seam') sawSeam = true;
    if (!isReliableSeam(obs)) continue;
    const prev = byView.get(obs.photoId);
    if (!prev || obs.profile.score > prev.score) {
      byView.set(obs.photoId, { photoId: obs.photoId, dir: obs.dir, score: obs.profile.score });
    }
  }
  const supports = [...byView.values()];
  let status = 'supported';
  if (refuted) status = 'flat-refuted';
  else if (supports.length < MIN_VIEWS) {
    status = sawSeam && !supports.length ? 'unreliable-seam-profile' : 'insufficient-independent-views';
  } else if (!independentPair(supports)) status = 'collinear-views';
  // 组置信度取最弱那条可靠视线：任何一条勉强及格都拉低整条缝的可信度。
  const confidence = supports.length ? Math.min(...supports.map((s) => s.score)) : 0;
  return { key, change: raw.change, observations, supports, status, confidence };
}

function judgeCandidate(context) {
  const { candidate, index, views } = context;
  const id = candidate && typeof candidate.id === 'string' && candidate.id
    ? candidate.id
    : `candidate-${index + 1}`;
  const reject = (reason) => ({ row: { id, eligible: false, reason, score: 0, groups: [] }, supportViews: 0 });

  let diagnosisReason = 'invalid-input';
  let rawGroups = [];
  try {
    const diagnosis = context.inspectCandidateSeams({
      model: context.baseline, catalog: context.catalog, grid: context.grid, candidate,
    });
    if (diagnosis && typeof diagnosis === 'object') {
      diagnosisReason = typeof diagnosis.reason === 'string' && diagnosis.reason ? diagnosis.reason : 'invalid-diagnosis';
      rawGroups = Array.isArray(diagnosis.groups) ? diagnosis.groups : [];
    } else {
      diagnosisReason = 'invalid-diagnosis';
    }
  } catch {
    diagnosisReason = 'invalid-input';
  }

  const rejected = [];
  if (!(candidate?.physical?.valid === true)) rejected.push('physical-invalid');
  if (candidate?.kind !== 'split') rejected.push('kind-not-split');
  if (diagnosisReason !== 'ok') rejected.push(`inspect-${diagnosisReason}`);

  const analyzed = [];
  let invalidGroup = false;
  for (const raw of rawGroups) {
    const group = analyzeGroup(raw, views, context.measureSeamProfile);
    if (!group) { invalidGroup = true; break; }
    analyzed.push(group);
  }
  if (invalidGroup) {
    // 组形状非法 = 这份诊断不可信：整行保守拒绝，且不报告半截分组。
    rejected.push('invalid-diagnosis');
    return reject(rejected[0]);
  }

  const newGroups = analyzed.filter((g) => g.change === 'new');
  const goneGroups = analyzed.filter((g) => g.change === 'gone');
  if (!newGroups.length) rejected.push('no-new-seam');
  if (goneGroups.length) rejected.push('gone-seam-unprovable');
  for (const group of newGroups) if (group.status !== 'supported') rejected.push(group.status);

  const confidences = newGroups.map((g) => (g.status === 'supported' ? g.confidence : 0));
  const score = clamp01(confidences.length ? Math.min(...confidences) : 0);
  const supportViews = newGroups.reduce((sum, g) => sum + g.supports.length, 0);
  return {
    row: {
      id,
      eligible: rejected.length === 0,
      reason: rejected[0] ?? 'supported',
      score,
      groups: analyzed.map((g) => ({ key: g.key, change: g.change, observations: g.observations })),
    },
    supportViews,
  };
}

/** 同分稳定：分数高者先，其次独立视角多者先，最后 id 升序（代码单元比较，与区域设置无关）。 */
function better(a, b) {
  if (a.row.score !== b.row.score) return b.row.score - a.row.score;
  if (a.supportViews !== b.supportViews) return b.supportViews - a.supportViews;
  if (a.row.id === b.row.id) return 0;
  return a.row.id < b.row.id ? -1 : 1;
}

/**
 * 汇总多视角砖缝证据，最多选一个物理可行的 `split` 候选。
 *
 * @param {object} input
 * @param {object} input.replay   `tools/candidate-replay.mjs` 的返回（`baseline` / `selected` / `search` / `candidates`）
 * @param {object} input.catalog  `{ parts }`，原样转交诊断函数
 * @param {object} input.grid     带 `colorViews` 的原始网格，只用来按 `photoId` 找机位
 * @param {(input:object)=>{reason:string,groups:Array}} input.inspectCandidateSeams  B1 注入
 * @param {(input:object)=>{state:string,score:number,offsetPx:number|null,reason:string}} input.measureSeamProfile  B2 注入
 * @returns {{selectedId:string|null,rows:Array}} 同步、可 JSON 序列化；`selectedId:null` = 维持生产选择
 */
export function selectBySeams(input = {}) {
  const {
    replay, catalog, grid, inspectCandidateSeams, measureSeamProfile,
  } = input ?? {};
  if (!replay || typeof replay !== 'object' || !Array.isArray(replay.candidates)) {
    inputFail('缺少重放候选列表 (input-invalid)');
  }
  if (typeof inspectCandidateSeams !== 'function') inputFail('缺少注入的砖缝诊断函数 (input-invalid)');
  if (typeof measureSeamProfile !== 'function') inputFail('缺少注入的砖缝剖面测量函数 (input-invalid)');

  const views = new Map();
  if (Array.isArray(grid?.colorViews)) {
    for (const view of grid.colorViews) {
      if (!view || typeof view !== 'object') continue;
      if (typeof view.photoId !== 'string' || !view.photoId || views.has(view.photoId)) continue;
      views.set(view.photoId, view);
    }
  }

  const results = replay.candidates.map((candidate, index) => judgeCandidate({
    candidate, index, views, baseline: replay.baseline, catalog, grid,
    inspectCandidateSeams, measureSeamProfile,
  }));

  // 生产已采纳一处时不覆盖：只保留诊断，选择权留在生产。
  const accepted = replay.search?.accepted;
  const keepProduction = num(accepted) && accepted >= 1;
  let selectedId = null;
  if (!keepProduction) {
    const pool = results.filter((hit) => hit.row.eligible).sort(better);
    if (pool.length) selectedId = pool[0].row.id;
  }
  return { selectedId, rows: results.map((hit) => hit.row) };
}
