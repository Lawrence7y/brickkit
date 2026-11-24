/** 全局相机滚转（roll）的多视图共识 —— joint 模式"整组照片共享同一滚转"的唯一判定入口。
 *
 * 为什么需要它：joint 的粗扫是**逐照片** 4 向滚转择优（0/90/180/270），直接把加权众数
 * 冻成全局 roll 并不是共识，而是"投票里权重最大的那一小撮照片说了算"。实测一组 9 张侧视
 * 照片里只有 3 张给出 270、其余 6 张各说各话（彼此不一致），加权众数照样返回 270，
 * 于是整组照片都被转成横躺再去和直立的实拍比轮廓——分数反映的是姿态错误，不是模型错误。
 * 更糟的是这 3 张往往正是掩膜退化（ellipse-fallback）的那些，分数不可信、方向更不可信。
 *
 * 因此采纳全局 roll 需要**同时**满足两条门槛：
 *   ① 至少 ROLL_CONSENSUS_MIN_VIEWS(2) 张**有效非退化**侧视投票
 *      —— degraded 掩膜（椭圆保底）不参与推断全局 roll，只能靠该张照片自己的显式 roll 标注；
 *   ② 加权圆周众数那一档被 **≥2/3 的有效票数**（按票数，不按权重）认同
 *      —— 单张高权重票也无法把全局 roll 拽走。
 * 任一不满足 → applied = 0（不转），并如实报出候选档、票数与被排除的退化票。
 *
 * 本模块只做"采纳与否"的判定，不改变任何既有口径：加权众数仍由 diff.js 的
 * weightedCircularMode 计算（通过 opts.mode 注入，仓库里只有一份实现），
 * 逐张显式 roll 标注仍然逐张优先（见 resolvePhotoRoll），顶/底视仍独立校准。
 */

/** 形成共识所需的最少有效（非退化、非顶底视）侧视票数 */
export const ROLL_CONSENSUS_MIN_VIEWS = 2;
/** 采纳所需的最低票数比例（按票数计，不按权重） */
export const ROLL_CONSENSUS_MIN_SHARE = 2 / 3;
/** 圆周量化档宽（度）：roll 只有 0/90/180/270 四档，15° 足够归一噪声且与 weightedCircularMode 同口径 */
export const ROLL_CONSENSUS_BIN = 15;

const norm = (d) => ((d % 360) + 360) % 360;
/** 角度 → 量化档（0..345）。与 weightedCircularMode 的取档方式逐字一致：
 *  round(norm/bin)*bin % 360，因此 359° 归到 0 档而不是 360 档。 */
const bucketOf = (delta, bin) => norm(Math.round(norm(delta) / bin) * bin);

/** 加权圆周众数（bin 量化、平票取较小档）。这是 **独立使用本模块时的默认实现**：
 *  diff.js 会把自家的 weightedCircularMode 通过 opts.mode 显式传进来，
 *  保证"采纳的候选"与历史口径一字不差（两份实现由单测互相比对，防止悄悄漂移）。 */
export function weightedRollMode(samples, bin = ROLL_CONSENSUS_BIN) {
  const valid = (samples || []).filter((s) => Number.isFinite(s.delta) && Number.isFinite(s.weight) && s.weight > 0);
  if (!valid.length) return 0;
  const buckets = new Map();
  for (const s of valid) {
    const k = bucketOf(s.delta, bin);
    buckets.set(k, (buckets.get(k) || 0) + s.weight);
  }
  let bestKey = null, bestW = -1;
  for (const [k, w] of [...buckets].sort((a, b) => a[0] - b[0])) {
    if (w > bestW + 1e-9) { bestW = w; bestKey = k; }
  }
  return bestKey ?? 0;
}

/**
 * 全局 roll 共识判定（纯函数，不读文件、不渲染）。
 *
 * @param {Array<{id?:string, delta?:number, roll?:number, weight?:number, degraded?:boolean, explicit?:boolean, topDown?:boolean}>} votes
 *   逐张照片的滚转票。delta/roll 二者取其一（delta 优先）；weight 缺省按 1 处理；
 *   degraded=true 的票**不参与**全局 roll 推断（只进 excluded.degraded 供诊断）；
 *   topDown=true 的票同样不参与（顶/底视的 roll 与方位角耦合，不能独立约束侧视滚转）；
 *   explicit=true 表示该票来自 photos.json 的显式 roll 标注（仍照常投票，因为它本身可信）。
 * @param {{bin?:number, minViews?:number, minShare?:number, mode?:Function, topDown?:string[]}} [opts]
 *   mode：加权众数实现，签名 (samples:[{delta,weight}]) => number，默认 weightedRollMode。
 *   topDown：额外声明为顶/底视、因而被排除的照片 id（它们连票都不该投）。
 * @returns {{
 *   applied:number, adopted:boolean, candidate:number|null, agree:number, total:number,
 *   share:number, explicit:number, reason:('insufficient-views'|'no-consensus'|null),
 *   required:{minViews:number,minShare:number}, excluded:{degraded:string[],invalid:string[],topDown:string[]}
 * }}
 *   applied —— 最终用于正式打分的全局 roll（无共识恒为 0，绝不"退而求其次"用候选档）；
 *   candidate —— 有效票的加权圆周众数（即使未采纳也给出，报告要能解释"当时想转多少度"）；
 *   agree/total —— 落在候选档上的有效票数 / 有效票总数（票数口径，与权重无关）。
 */
export function rollConsensus(votes, opts = {}) {
  const {
    bin = ROLL_CONSENSUS_BIN,
    minViews = ROLL_CONSENSUS_MIN_VIEWS,
    minShare = ROLL_CONSENSUS_MIN_SHARE,
    mode = null,
    topDown = [],
  } = opts || {};
  const list = Array.isArray(votes) ? votes : [];
  const excluded = { degraded: [], invalid: [], topDown: [...(Array.isArray(topDown) ? topDown : [])] };
  const valid = [];
  for (const v of list) {
    if (!v || typeof v !== 'object') continue;
    const id = v.id ?? null;
    if (v.degraded) { excluded.degraded.push(id); continue; }   // 退化掩膜不许推断全局 roll
    if (v.topDown) { excluded.topDown.push(id); continue; }
    const delta = Number.isFinite(v.delta) ? v.delta : v.roll;
    const weight = Number.isFinite(v.weight) ? v.weight : 1;
    if (!Number.isFinite(delta) || !(weight > 0)) { excluded.invalid.push(id); continue; }
    valid.push({ id, delta: norm(delta), weight, explicit: !!v.explicit });
  }
  const modeFn = typeof mode === 'function' ? mode : (samples) => weightedRollMode(samples, bin);
  const total = valid.length;
  const candidate = total ? modeFn(valid.map((v) => ({ delta: v.delta, weight: v.weight }))) : null;
  let agree = 0;
  if (candidate !== null && Number.isFinite(candidate)) {
    const key = bucketOf(candidate, bin);
    for (const v of valid) if (bucketOf(v.delta, bin) === key) agree++;
  }
  // 门槛用整数比较，避免 2/3 在浮点下的 1.9999999999999998 误判
  let reason = null;
  if (total < minViews) reason = 'insufficient-views';
  else if (!(agree + 1e-9 >= minShare * total)) reason = 'no-consensus';
  const adopted = reason === null;
  return {
    applied: adopted ? norm(candidate) : 0,
    adopted,
    candidate: candidate === null ? null : norm(candidate),
    agree,
    total,
    share: total ? +(agree / total).toFixed(3) : 0,
    explicit: valid.filter((v) => v.explicit).length,
    reason,
    required: { minViews, minShare },
    excluded,
  };
}

/**
 * 单张照片最终使用的滚转角度（正式打分时用）。**显式标注永远逐张优先**，
 * 与全局共识无关——这也是本修复的边界：共识只决定"没有显式标注的照片"跟随哪个全局 roll。
 *
 *  · 侧视：photos.json 里写了 roll 就用它（哪怕全局共识被否决/归 0 也一样）；
 *          没写才跟随全局 roll（全局 roll 已被 rollConsensus 收敛为"有共识的值或 0"）。
 *  · 顶/底视：滚转与方位角耦合，其平面朝向独立于侧视转台，
 *          用该张粗扫校准出的 coarseRoll，再退显式标注，最后退 0。
 *
 * 返回值刻意与旧实现逐字等价（包括 explicitRoll 为 null 时原样返回 null，
 * 由 rotatePrepared 按 0 处理），以保证除"无共识不再采纳众数"外没有任何行为变化。
 */
export function resolvePhotoRoll({ explicitRoll, globalRoll = 0, topDown = false, coarseRoll = null } = {}) {
  if (topDown) return coarseRoll ?? explicitRoll ?? 0;
  return explicitRoll !== undefined ? explicitRoll : globalRoll;
}
