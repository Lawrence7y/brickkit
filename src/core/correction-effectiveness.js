// 纠正的「当前有效性」派生规则 —— **store 与 photo-loop 的唯一实现**。
//
// 为什么单独一个模块（复核阻断 4 的修法）：
//   旧实现里 `session-store.listCorrections()` 与 `photo-loop.summarizeCorrections()` 各写一份派生，
//   两边的 status 校验、字段名、needs-photo 口径都可以漂移：
//     · store 只认 RESOLUTION_STATUSES（脏行 `status:'done'` 被忽略）；
//     · photo-loop 直接 `state = res?.status ?? 'open'`（同一脏行被当成终态 → 解除交付门禁）。
//   现在两侧都调这里，任何一侧的语义变化都会同时生效。
//
// 语义（本轮定稿；docs/photo-loop-final-delivery-draft.md §3.1）：
//   · `state`            —— append-only 历史（applied/rejected/needs-photo/wontfix/open/queued/running）
//   · `effectiveState`   —— 当前有效性：
//        stale            applied 且 resolution 明确声明「改后模型」不等于当前模型，**且**
//                          无法证明该修改仍在当前模型里（见 `inherited`）
//        needs-photo      需要补照片证据（未解决，阻断交付）
//        open/queued/running/invalid  未解决
//        applied/rejected/wontfix    当前有效终态
//   · `inherited`        —— applied 但 modelShaAfter ≠ 当前，**且**后续没有其它纠正把模型
//                          改成「不包含它」的样子。判定方法见 `deriveCorrectionEffectiveness`。
//   · `effectiveHandled` —— 只有当前有效终态为 true（stale / needs-photo / invalid 均 false）
//
// 关键设计（复核阻断 1）：连续多轮正常纠正不能让前一条永久 stale。
//   模型 v0 → v1 应用 A；v1 → v2 应用 B。A 的 modelShaAfter=v1 ≠ 当前 v2，但它**仍在 v2 里**。
//   判据：`modelShaAfter` 之后的所有 resolution 链（按写入顺序）只要都「从 A 的结果继续」，
//   A 就被继承 → `inherited=true` → 不算 stale、不阻断交付。只有出现「链断了」
//   （某条 resolution 的 modelShaBefore ≠ 前一条的 modelShaAfter）才判 `stale`。
//   这是纯函数、只看 resolution 文件里的事实，不做内容推断、不改写历史。
//
//   注意：链断只说明「有一次不是从上一版继续的写」，不能证明「A 的修改丢了」。因此
//   `stale` 的含义严格限定为「无法证明仍在当前模型」；`superseded` 用于相反的确认：
//   调用方显式确认该修改已被后续版本取代（不阻断交付）。两者都不改写历史 state。

import { RESOLUTION_STATUSES } from './session-store.js';

/** 未解决（阻断交付）的 effectiveState 集合。 */
export const UNRESOLVED_EFFECTIVE_STATES = Object.freeze(['open', 'queued', 'running', 'needs-photo', 'invalid', 'stale']);

/** 该 resolution 状态是否算「当前有效终态」。 */
export function isResolvedStatus(status) {
  return status === 'applied' || status === 'rejected' || status === 'wontfix' || status === 'superseded';
}

/**
 * 派生单条纠正的当前有效性（纯函数）。
 *
 * @param {object} row correction 行（`correctionKey` / `idempotencyKey`）
 * @param {object|null} resolution 最新 resolution 行（已按写入顺序取最后一条）
 * @param {object} opts
 * @param {string|null} opts.currentModelSha 当前模型 sha
 * @param {boolean} [opts.inherited] 该 applied 的修改是否被后续版本继承（见 `resolveInheritedFlags`）
 * @param {string|undefined} [opts.rawStatus] resolution 原始 status（用于识别非法值）
 * @returns {{state:string, effectiveState:string, handled:boolean, effectiveHandled:boolean, staleApplied:boolean, invalidResolution:boolean}}
 */
export function deriveCorrectionEffectiveness(row, resolution, { currentModelSha = null, inherited = false } = {}) {
  const spec = row || {};
  const res = resolution || null;
  // state 与 store 的合并视图完全一致：有合法 resolution 就用它，否则按任务队列推（由调用方传入）。
  let state;
  if (res && RESOLUTION_STATUSES.has(res.status)) state = res.status;
  else if (res && res.status === 'superseded') state = 'superseded';
  else state = spec.__queuedState || (spec.__runningState ? 'running' : 'open');
  const invalidResolution = Boolean(res) && !RESOLUTION_STATUSES.has(res.status) && res.status !== 'superseded';
  // 非法 status 不能当终态，也不能当 open（否则会悄悄「解除」门禁）——记 invalid，明确阻断并暴露。
  if (invalidResolution) {
    return {
      state: 'open',
      effectiveState: 'invalid',
      handled: false,
      effectiveHandled: false,
      staleApplied: false,
      invalidResolution: true,
    };
  }
  let effectiveState = state;
  let staleApplied = false;
  if (state === 'applied' && currentModelSha !== null) {
    const after = typeof res?.modelShaAfter === 'string' ? res.modelShaAfter : null;
    if (after && after !== currentModelSha && !inherited) {
      effectiveState = 'stale';
      staleApplied = true;
    }
  }
  return {
    state,
    effectiveState,
    handled: state !== 'open' && state !== 'queued' && state !== 'running',
    effectiveHandled: isResolvedStatus(effectiveState),
    staleApplied,
    invalidResolution: false,
  };
}

/**
 * 计算「哪些 applied 被后续版本继承」。
 *
 * 只看 resolution 文件的**写入顺序**里的 applied 链：
 *   resolution[i].modelShaBefore === resolution[i-1].modelShaAfter → 是同一条演进链，
 *   链上每条 applied 的修改都被最新一条继承。
 * 链一旦断开（`modelShaBefore` 不等于上一条 `modelShaAfter`），从头重新开始一个新链。
 *
 * `explicitSuperseded`：resolution.status === 'superseded' 的条目是调用方**显式确认**该修改
 * 已被后续版本取代——它不阻断交付，也不参与继承链（它不代表模型被改过）。
 *
 * @param {object[]} resolutions 按写入顺序
 * @param {string|null} currentModelSha
 * @returns {Map<string, boolean>} correctionKey → inherited
 */
export function resolveInheritedFlags(resolutions, currentModelSha) {
  const inherited = new Map();
  let chainTailSha = null;      // 当前链最后一条 applied 的 modelShaAfter
  const chainKeys = [];
  const flushChain = () => {
    // 链尾 == 当前模型 → 链上每条 applied 都被继承。
    if (chainTailSha && currentModelSha && chainTailSha === currentModelSha) {
      for (const k of chainKeys) inherited.set(k, true);
    }
    chainKeys.length = 0;
    chainTailSha = null;
  };
  for (const r of Array.isArray(resolutions) ? resolutions : []) {
    if (!r || typeof r.correctionKey !== 'string') continue;
    if (r.status === 'superseded') continue;                 // 显式取代：不参与链、不阻断
    if (!RESOLUTION_STATUSES.has(r.status)) continue;        // 非法行由 derive… 单独判 invalid
    if (r.status !== 'applied') {
      // rejected / needs-photo / wontfix 不改模型：它们既不开新链，也不打断链（模型没变）。
      continue;
    }
    const before = typeof r.modelShaBefore === 'string' ? r.modelShaBefore : null;
    const after = typeof r.modelShaAfter === 'string' ? r.modelShaAfter : null;
    if (chainTailSha && before && before !== chainTailSha) flushChain();
    if (!chainKeys.length) {
      // 新链：起点。after 为空则无法证明，不入链。
      if (after) { chainKeys.push(r.correctionKey); chainTailSha = after; }
      continue;
    }
    if (before === chainTailSha && after) {
      chainKeys.push(r.correctionKey);
      chainTailSha = after;
    } else if (after === chainTailSha) {
      // 同一条模型上又写了 applied（幂等/重复），继续算继承。
      chainKeys.push(r.correctionKey);
    } else {
      flushChain();
      if (after) { chainKeys.push(r.correctionKey); chainTailSha = after; }
    }
  }
  flushChain();
  return inherited;
}

/**
 * 汇总（store 与 photo-loop 共用同一字段名）。
 * `items` 里每条都带 `effectiveState` / `effectiveHandled` / `staleApplied` / `invalidResolution`。
 */
export function summarizeEffectiveness(items) {
  const list = Array.isArray(items) ? items : [];
  const unresolved = list.filter((c) => UNRESOLVED_EFFECTIVE_STATES.includes(c.effectiveState));
  return {
    openUnresolved: unresolved.length,
    unresolvedEffectiveStates: [...new Set(unresolved.map((c) => c.effectiveState))].sort(),
    staleApplied: list.filter((c) => c.staleApplied === true).length,
    invalidResolutions: list.filter((c) => c.invalidResolution === true).length,
    effectiveHandled: list.filter((c) => c.effectiveHandled === true).length,
  };
}

/**
 * 把「未解决纠正」的降级规则施加到 `status.json` 的只读视图上（**不写文件**）。
 *
 * 为什么需要（复核阻断 3）：`/api/status` 只回读 `status.json`，而 status.json 只在
 * `photo-loop` 的阶段执行时重算。用户 POST 一条纠正后：
 *   · `status.json` 仍是 `completed / delivery.formal=true`；
 *   · `/api/info` 的 `corrections.openUnresolved` 已经是 1。
 * 于是页面同时显示「正式交付」和「待处理 1 条」。
 *
 * 修法：服务端在返回 status 视图时叠加派生降级（纯函数、无副作用），
 * 保证 API 与 UI 同义；`status.json` 文件本身仍由 photo-loop 写，服务只是不改写它。
 *
 * @param {object} status status.json 原内容
 * @param {object} summary store.listCorrections().summary（含 openUnresolved / staleApplied / unresolvedEffectiveStates）
 * @returns {object} 叠加后的视图（新增 `derivedFromCorrections: true` 与追加的 reasons）
 */
export function applyCorrectionDowngrade(status, summary) {
  const base = status && typeof status === 'object' ? status : {};
  const openUnresolved = Number(summary?.openUnresolved ?? 0);
  const staleApplied = Number(summary?.staleApplied ?? 0);
  if (!openUnresolved && !staleApplied) return base;
  const reasons = [];
  if (openUnresolved) {
    const kinds = Array.isArray(summary?.unresolvedEffectiveStates) ? summary.unresolvedEffectiveStates : [];
    reasons.push(`还有 ${openUnresolved} 条纠正未解决${kinds.length ? `（${kinds.join('/')}）` : ''}：不能作为当前最终交付`);
  }
  if (staleApplied) reasons.push(`有 ${staleApplied} 条纠正无法证明其修改仍在当前模型：需确认或继续处理`);
  const out = { ...base };
  // loopState：completed 必须降级；其余状态已经不会是「正式完成」，保持不动。
  if (out.loopState === 'completed') {
    out.loopState = 'pending-confirmation';
    out.loopReasons = [...(Array.isArray(out.loopReasons) ? out.loopReasons : []), ...reasons];
  }
  // delivery：formal 必须撤销；reasons 追加。
  if (out.delivery && typeof out.delivery === 'object') {
    const wasFormal = out.delivery.formal === true;
    out.delivery = {
      ...out.delivery,
      formal: false,
      reasons: [...(Array.isArray(out.delivery.reasons) ? out.delivery.reasons : []), ...reasons],
    };
    if (wasFormal) out.delivery.downgradedByCorrections = true;
  } else if (out.loopState === 'pending-confirmation') {
    // 老 status.json 没有 delivery 字段：至少给出一个非正式的明确结论。
    out.delivery = { formal: false, complete: null, reasons };
  }
  out.derivedFromCorrections = true;
  return out;
}
