// Grill-Me 账本核心（M18-Core）：把「不确定就多问一句」变成可预算、可追溯、可锁定的流程。
//
// 三个不可拆的部件：
//   ① **信息增益排序器** `planGrillRound` —— 候选问题按 `impact / costWeight` 排序，
//      每轮有硬预算（默认 ≤3 题）、总轮数有上限。用户的时间是最贵的资源：
//      一个 impact 0.9 但要拆机的 teardown 问题（cost 8）性价比 0.11，
//      远不如 impact 0.35 的 text 问题（0.35）——排序必须先算这笔账。
//   ② **答案落地** `applyGrillAnswers` —— 纯函数：确认项写进 `observations.lockedFacts[]`
//      并打 `authority: 'user-confirmed'`；跳过项把关联零件标成 `inferred` 且**不阻塞流程**。
//   ③ **真值锁** `enforceUserConfirmedLocks` —— 用户亲口确认过的事实，后续任何一轮
//      （大模型改稿、换员接手、重新生成 observations.json）都不能推翻；违反就报
//      `grill-lock-violation`。这一条是「防锚定」的反向保护：既防盲信前人，也防推翻本人。
//
// 为什么排序器与执行器分离：排序是纯算术（可单测、可复算是同一结果），
// 落地要碰 observations/model 的数据形状。分开后前者能穷举验证，后者能逐字段断言。

/** 追问账本 schema：语义变更时递增 */
export const GRILL_SCHEMA = 'brickkit-grill/1';

/**
 * 用户成本权重。数值不是「难度」，而是「把用户从当前状态拉进来所需的中断成本」：
 *   text 1（打一行字）< choice 1.5（点一下，但要读选项）< photo 3（去拍一张）
 *   < video 5（录一段环绕）< teardown 8（拆机重拍，可能不可逆）
 * 用比值参与 `impact / costWeight`，所以只看相对大小，不需要绝对可读。
 */
export const GRILL_COSTS = Object.freeze({
  text: 1,
  choice: 1.5,
  photo: 3,
  video: 5,
  teardown: 8,
});

/** 问题类别（下游按 category 决定出题形式：A/B 图点选、带框补拍卡、纯文本追问…） */
export const GRILL_CATEGORIES = Object.freeze([
  'anchor', 'mask-disambig', 'color-disambig', 'ab-choice', 'capture-photo', 'capture-video', 'conflict',
]);

/** 默认轮次预算 */
export const GRILL_DEFAULTS = Object.freeze({ maxQuestions: 3, maxRounds: 3 });

/** 真值锁冲突码：下游按 code 分支，不解析文案 */
export const GRILL_LOCK_VIOLATION = 'grill-lock-violation';

const asArray = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);
const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));

/** 稳定序列化：对象键排序后再比，避免「同样的值、不同的键序」被误判成推翻 */
function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

/** 校验并归一一个候选问题 */
function normalizeCandidate(raw, i) {
  if (!raw || typeof raw !== 'object') {
    throw new Error(`planGrillRound：第 ${i + 1} 个候选不是对象`);
  }
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id) throw new Error(`planGrillRound：第 ${i + 1} 个候选缺少 id（每题必须有稳定 id 才能去重与记账）`);
  const cost = raw.cost ?? 'text';
  if (!Object.prototype.hasOwnProperty.call(GRILL_COSTS, cost)) {
    throw new Error(`planGrillRound：候选 ${id} 的 cost=${JSON.stringify(cost)} 非法，可选 ${Object.keys(GRILL_COSTS).join(' / ')}`);
  }
  const impact = Number(raw.impact);
  if (!Number.isFinite(impact) || impact < 0 || impact > 1) {
    throw new Error(`planGrillRound：候选 ${id} 的 impact 必须是 0..1 的有限数，收到 ${JSON.stringify(raw.impact)}`);
  }
  const category = raw.category ?? 'anchor';
  if (!GRILL_CATEGORIES.includes(category)) {
    throw new Error(`planGrillRound：候选 ${id} 的 category=${JSON.stringify(category)} 非法，可选 ${GRILL_CATEGORIES.join(' / ')}`);
  }
  return {
    ...raw,
    id,
    cost,
    costWeight: GRILL_COSTS[cost],
    impact,
    category,
    score: +(impact / GRILL_COSTS[cost]).toFixed(6),
  };
}

/**
 * 规划一轮追问。
 *
 * @param {object[]} candidates 候选问题 `{ id, category?, cost?, impact, prompt?, options?, region3d?, annotatedImage?, partIds? }`
 * @param {{maxQuestions?: number, round?: number, maxRounds?: number,
 *          answeredIds?: string[], skippedIds?: string[], excludeIds?: string[]}} [opts]
 * @returns {{schema: string, round: number, maxRounds: number, done: boolean,
 *            reason: string|null, questions: object[], deferred: object[], filtered: object,
 *            budget: {maxQuestions: number, used: number, remaining: number}}}
 */
export function planGrillRound(candidates, opts = {}) {
  if (!Array.isArray(candidates)) {
    throw new Error(`planGrillRound：candidates 必须是数组，收到 ${typeof candidates}`);
  }
  const maxQuestions = opts.maxQuestions ?? GRILL_DEFAULTS.maxQuestions;
  const maxRounds = opts.maxRounds ?? GRILL_DEFAULTS.maxRounds;
  const round = opts.round ?? 1;
  if (!Number.isInteger(maxQuestions) || maxQuestions < 1) {
    throw new Error(`planGrillRound：maxQuestions 必须是 ≥1 的整数，收到 ${JSON.stringify(opts.maxQuestions)}`);
  }
  if (!Number.isInteger(maxRounds) || maxRounds < 1) {
    throw new Error(`planGrillRound：maxRounds 必须是 ≥1 的整数，收到 ${JSON.stringify(opts.maxRounds)}`);
  }
  if (!Number.isInteger(round) || round < 1) {
    throw new Error(`planGrillRound：round 必须是 ≥1 的整数，收到 ${JSON.stringify(opts.round)}`);
  }
  const answered = new Set(asArray(opts.answeredIds).filter(Boolean));
  const skipped = new Set(asArray(opts.skippedIds).filter(Boolean));
  const excluded = new Set(asArray(opts.excludeIds).filter(Boolean));

  const normalized = candidates.map((c, i) => normalizeCandidate(c, i));
  const live = [];
  const done = { answered: [], skipped: [], excluded: [] };
  for (const c of normalized) {
    if (excluded.has(c.id)) { done.excluded.push(c.id); continue; }
    // 已答过的题不再问；已跳过的题同样不再问（用户跳过就是不想回答，反复追问等于骚扰）
    if (answered.has(c.id) || skipped.has(c.id)) {
      (answered.has(c.id) ? done.answered : done.skipped).push(c.id);
      continue;
    }
    live.push(c);
  }

  const outOfRounds = round > maxRounds;
  // 排序：性价比降序 → 同等性价比优先更低成本 → 同成本按 impact 降序 → 最后按 id 保证确定性
  live.sort((a, b) => (b.score - a.score) || (a.costWeight - b.costWeight) || (b.impact - a.impact) || a.id.localeCompare(b.id));
  const questions = outOfRounds ? [] : live.slice(0, maxQuestions).map((c, i) => ({ ...c, rank: i + 1 }));
  const deferred = outOfRounds ? live : live.slice(maxQuestions);

  let reason = null;
  if (outOfRounds) reason = 'max-rounds-reached';
  else if (!questions.length) reason = live.length ? 'no-budget' : 'no-candidates';

  return {
    schema: GRILL_SCHEMA,
    round,
    maxRounds,
    done: outOfRounds || questions.length === 0,
    reason,
    questions,
    deferred,
    filtered: done,
    budget: { maxQuestions, used: questions.length, remaining: Math.max(0, maxQuestions - questions.length) },
  };
}

/** 收集一次回答影响的零件 id（answer.partIds 优先，其次候选问题里的 partIds） */
function partIdsOf(answer, candidate) {
  const fromAnswer = asArray(answer?.partIds).filter((x) => typeof x === 'string' && x);
  if (fromAnswer.length) return [...new Set(fromAnswer)];
  const fromCandidate = asArray(candidate?.partIds).filter((x) => typeof x === 'string' && x);
  return [...new Set(fromCandidate)];
}

/**
 * 把一轮回答落地到 observations / model（**纯函数**：入参不变，返回新对象）。
 *
 * 回答形状：`{ id, action: 'confirm'|'choose'|'skip', value?, key?, partIds?, fact?, note?, lockedAt? }`
 *   · confirm/choose → 写入 lockedFacts[]（authority: 'user-confirmed'），关联零件 status: 'confirmed'
 *   · skip          → 记录跳过，关联零件 status: 'inferred' + inferredReason: 'user-skipped-grill'
 *
 * @param {object} observationsSet 观察清单（brickbuild-observations）
 * @param {object} model .brick.json 模型（可为 null，此时只更新 observations）
 * @param {object[]} answers 本轮回答
 * @returns {{observations: object, model: object|null, lockedFacts: object[], applied: object[],
 *            skipped: object[], errors: object[], summary: object}}
 */
export function applyGrillAnswers(observationsSet, model, answers) {
  if (!observationsSet || typeof observationsSet !== 'object') {
    throw new Error('applyGrillAnswers：observationsSet 必须是一个对象（观察清单）');
  }
  if (!Array.isArray(answers)) {
    throw new Error(`applyGrillAnswers：answers 必须是数组，收到 ${typeof answers}`);
  }
  const now = new Date().toISOString();
  const observations = clone(observationsSet);
  const nextModel = model ? clone(model) : null;
  const lockedFacts = asArray(observations.lockedFacts).slice();
  const applied = [];
  const skippedOut = [];
  const errors = [];

  // 候选问题（来自上一轮 planGrillRound 的 questions，若调用方挂到了 observations.grillCandidates 上）
  const candidateById = new Map(asArray(observations.grillCandidates).map((c) => [c?.id, c]));
  const partStatus = new Map();

  for (let i = 0; i < answers.length; i++) {
    const a = answers[i];
    if (!a || typeof a !== 'object') { errors.push({ code: 'invalid-answer', index: i, msg: '回答不是对象' }); continue; }
    const id = typeof a.id === 'string' ? a.id.trim() : '';
    if (!id) { errors.push({ code: 'invalid-answer', index: i, msg: '回答缺少 id' }); continue; }
    const action = a.action;
    if (action !== 'confirm' && action !== 'choose' && action !== 'skip') {
      errors.push({ code: 'invalid-answer', index: i, question: id, msg: `未知 action=${JSON.stringify(action)}，只支持 confirm / choose / skip` });
      continue;
    }
    const candidate = candidateById.get(id) ?? null;
    const partIds = partIdsOf(a, candidate);

    if (action === 'skip') {
      // 跳过不是错误：把涉及零件标成 inferred，让下游知道「这块没有真值，只有推断」
      for (const pid of partIds) partStatus.set(pid, { status: 'inferred', inferredReason: 'user-skipped-grill' });
      skippedOut.push({ id, partIds, note: typeof a.note === 'string' ? a.note : null, at: typeof a.lockedAt === 'string' ? a.lockedAt : now });
      continue;
    }

    // confirm / choose → 真值锁
    const key = typeof a.key === 'string' && a.key.trim()
      ? a.key.trim()
      : (typeof candidate?.factKey === 'string' && candidate.factKey.trim() ? candidate.factKey.trim() : id);
    let value = a.value;
    if (action === 'choose' && value === undefined) {
      const chosen = a.optionId ?? a.chosen;
      if (chosen === undefined) {
        errors.push({ code: 'invalid-answer', index: i, question: id, msg: 'choose 动作必须给出 value 或 optionId' });
        continue;
      }
      const opt = asArray(candidate?.options).find((o) => o && (o.id === chosen || o.value === chosen));
      value = opt ? { id: opt.id ?? chosen, value: opt.value ?? opt.label ?? null } : { id: chosen };
    }
    if (value === undefined && a.fact && typeof a.fact === 'object') value = a.fact.value;
    if (value === undefined) value = true;

    const fact = {
      key,
      value,
      authority: 'user-confirmed',
      lockedAt: typeof a.lockedAt === 'string' ? a.lockedAt : now,
      source: id,
      category: candidate?.category ?? a.category ?? null,
      ...(partIds.length ? { partIds } : {}),
      ...(typeof a.note === 'string' && a.note ? { note: a.note } : {}),
    };
    // 同 key 再确认 → 覆盖（用户改主意是允许的，且这是唯一允许推翻的入口）
    const at = lockedFacts.findIndex((f) => f && f.key === key);
    if (at >= 0) lockedFacts[at] = fact;
    else lockedFacts.push(fact);
    for (const pid of partIds) partStatus.set(pid, { status: 'confirmed' });
    applied.push({ id, key, action, fact });
  }

  observations.lockedFacts = lockedFacts;
  // 跳过记录累积（去重，保持首次跳过的顺序）
  const prevSkipped = asArray(observations.grillSkipped).map((s) => (typeof s === 'string' ? { id: s } : s));
  const seen = new Set(prevSkipped.map((s) => s?.id));
  for (const s of skippedOut) {
    if (seen.has(s.id)) continue;
    seen.add(s.id);
    prevSkipped.push(s);
  }
  observations.grillSkipped = prevSkipped;

  if (nextModel && partStatus.size) {
    nextModel.parts = asArray(nextModel.parts).map((p) => {
      const st = p && partStatus.get(p.id);
      if (!st) return p;
      const out = { ...p, status: st.status };
      if (st.inferredReason) out.inferredReason = st.inferredReason;
      else if (out.inferredReason) delete out.inferredReason;
      return out;
    });
  }

  return {
    observations,
    model: nextModel,
    lockedFacts,
    applied,
    skipped: skippedOut,
    errors,
    summary: {
      schema: GRILL_SCHEMA,
      applied: applied.length,
      skipped: skippedOut.length,
      errors: errors.length,
      confirmedParts: [...partStatus.values()].filter((s) => s.status === 'confirmed').length,
      inferredParts: [...partStatus.values()].filter((s) => s.status === 'inferred').length,
    },
  };
}

/**
 * 真值锁校验：新一轮 observations 是否试图推翻已有 `user-confirmed` 事实。
 *
 * 判据（任一命中即 violation）：
 *   · 旧事实在新清单里**消失**（删除 = 回滚，同样不允许）；
 *   · 同 key 的值被改（值按稳定序列化比较，键序不同不算改）；
 *   · 同 key 的 authority 被降级成非 user-confirmed。
 *
 * @param {object} nextObservations 新观察清单
 * @param {object} prevObservations 旧观察清单
 * @returns {{ok: boolean, errors: object[], warnings: object[], stats: object}}
 */
export function enforceUserConfirmedLocks(nextObservations, prevObservations) {
  const errors = [];
  const warnings = [];
  const prev = asArray(prevObservations?.lockedFacts).filter((f) => f && f.authority === 'user-confirmed');
  const next = asArray(nextObservations?.lockedFacts);
  const nextByKey = new Map();
  for (const f of next) {
    if (!f || typeof f.key !== 'string') continue;
    nextByKey.set(f.key, f);
  }
  for (const lock of prev) {
    const hit = nextByKey.get(lock.key);
    if (!hit) {
      errors.push({
        code: GRILL_LOCK_VIOLATION,
        key: lock.key,
        expected: lock.value,
        actual: null,
        msg: `用户已确认的事实 "${lock.key}" 在新清单里被删除：这不等于「没有证据」，而是把用户亲口确认的结论丢了（锁定于 ${lock.lockedAt}，来源 ${lock.source ?? '?'}）`,
      });
      continue;
    }
    if (hit.authority !== 'user-confirmed') {
      errors.push({
        code: GRILL_LOCK_VIOLATION,
        key: lock.key,
        expected: 'user-confirmed',
        actual: hit.authority ?? null,
        msg: `用户已确认的事实 "${lock.key}" 的 authority 被降级为 ${JSON.stringify(hit.authority ?? null)}：用户确认的结论不能被自动推导覆盖`,
      });
      continue;
    }
    if (stableStringify(hit.value) !== stableStringify(lock.value)) {
      errors.push({
        code: GRILL_LOCK_VIOLATION,
        key: lock.key,
        expected: lock.value,
        actual: hit.value,
        msg: `用户已确认的事实 "${lock.key}" 被改成 ${JSON.stringify(hit.value)}（原来是 ${JSON.stringify(lock.value)}）：要改只能重新向用户确认，不能在账本里静默改写`,
      });
    }
  }
  if (!prev.length) warnings.push({ code: 'grill-no-locks', msg: '旧清单没有任何 user-confirmed 事实，本轮没有可保护的真值锁' });
  return {
    ok: errors.length === 0,
    errors,
    warnings,
    stats: { prevLocks: prev.length, nextLocks: next.length, violations: errors.length },
  };
}
