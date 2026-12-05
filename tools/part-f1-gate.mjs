#!/usr/bin/env node
/**
 * Part 级 F1 门禁（Track B / Phase B2.4）。
 *
 * 契约见 `docs/superpowers/plans/2026-12-04-part-f1-auto-reconstruction.md` §5.3
 * （`PartF1GateInput` / `PartF1GateVerdict`）。
 *
 * 本模块是**纯函数、零 I/O**：不读文件、不写文件、不调外部命令。上界由 `tools/part-reach-ceiling.mjs`
 * 标定并落盘成夹具，本模块只吃「评分报告 + 上界 + 下限 + 比例」。
 *
 * 三条必须写进实现里的语义：
 *
 * 1) `required = max(floor, ratio * ceiling)`。
 *    `max` 与 `min` 单独用都不对：
 *      · 只有 `ratio * ceiling` → 上界很低时（颜色通道上界只有 0.128 的 lantern）门槛趋近 0，
 *        门禁形同虚设，"0.01 的颜色 F1" 也能过；
 *      · 只有 `floor` → 上界很高时（Part-only 0.977）下限太松，工程师可以停在离天花板很远的地方。
 *    两者取 max 才能同时堵住这两头。
 *
 * 2) `ceiling-missing` 一律 `ok: false`。
 *    没有上界就不能声称达标——与 `scaleGate.available === false` 不得读成通过、`holdout` 未采集不得
 *    读成通过同口径。缺上界时的"通过"是这条门禁最容易被绕开的口子，所以它是**失败码**，不是 warning。
 *
 * 3) 失败码只报**一个**（`code`），但 `reasons` 列全部未达标项。
 *    `code` 的优先级 = 绝对/相对门槛类（part-only → part-color → conn）→ `regression`。
 *    先报门槛是因为"低于下限"比"比上次低"更严重：门槛不过说明它本来就不该被接受。
 */
/** 允许出现的失败码（顺序即 `code` 的优先级）。 */
export const FAILURE_CODES = Object.freeze([
  'part-only-low',
  'part-color-low',
  'conn-low',
  'regression',
  'ceiling-missing',
]);

/** 默认绝对下限（防止上界为 0 时比例门禁失效）。 */
export const DEFAULT_FLOORS = Object.freeze({ partOnlyMin: 0.3, partColorMin: 0.2, connMin: 0.1 });

/** 默认相对上界的比例（§5.3：0.40 / 0.22 / 0.15）。颜色比例更低是刻意的——颜色是独立瓶颈，见 §2.10。 */
export const DEFAULT_RATIOS = Object.freeze({ partOnlyRatio: 0.4, partColorRatio: 0.22, connRatio: 0.15 });

const round4 = (v) => Math.round(v * 10000) / 10000;

/**
 * 严格取数：`null` / `undefined` / `''` 一律视为**缺失**（返回 null），不得被 `Number()` 当成 0。
 * 这一点很关键——`Number(null) === 0` 会让 `connMax: null` 这种「上界没标定完」的夹具
 * 通过 `Number.isFinite` 检查，把 `ceiling-missing` 悄悄变成"上界 0、门槛 0、直接通过"。
 */
function num(v) {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** 从 `evaluateAgainstGroundTruth` 的返回里取三个可观测值；缺失即 null（缺值不得当 0 用）。 */
export function observedFromReport(gtReport) {
  return {
    partOnlyF1: num(gtReport?.partIdentity?.partOnly?.f1 ?? gtReport?.partIdentity?.colorAgnostic?.f1),
    partColorF1: num(gtReport?.partIdentity?.strict?.f1),
    connF1: num(gtReport?.connectionGraph?.overall?.f1),
  };
}

/** 上界是否完整（三个都必须是有效数值）。缺任何一个都按 `ceiling-missing` fail-closed。 */
function ceilingsComplete(ceilings) {
  if (!ceilings || typeof ceilings !== 'object') return false;
  return ['partOnlyMax', 'partColorMax', 'connMax'].every((k) => num(ceilings[k]) !== null);
}

/**
 * Part 级 F1 门禁判定。
 *
 * @param {object} input
 * @param {object} input.gtReport            `evaluateAgainstGroundTruth` 的返回
 * @param {object|null} input.ceilings       `{ partOnlyMax, partColorMax, connMax }`（`tools/part-reach-ceiling.mjs` 产出）
 * @param {object} [input.floors]            绝对下限，缺省 `DEFAULT_FLOORS`
 * @param {object} [input.ratios]            相对上界比例，缺省 `DEFAULT_RATIOS`
 * @param {object|null} [input.previous]     上次记录（含 `partOnlyF1` / `partColorF1` / `connF1`）
 * @param {number} [input.regressionTolerance=0] 允许相对上次的回落量
 * @returns {{ok:boolean, code:string|null, observed:object, required:object, reasons:string[]}}
 */
export function evaluatePartF1Gate({
  gtReport = null,
  ceilings = null,
  floors = null,
  ratios = null,
  previous = null,
  regressionTolerance = 0,
} = {}) {
  const observed = observedFromReport(gtReport);
  const f = { ...DEFAULT_FLOORS, ...(floors || {}) };
  const r = { ...DEFAULT_RATIOS, ...(ratios || {}) };
  const required = { partOnlyMin: 0, partColorMin: 0, connMin: 0 };

  if (!ceilingsComplete(ceilings)) {
    return {
      ok: false,
      code: 'ceiling-missing',
      observed,
      required,
      reasons: ['缺少可达上界（partOnlyMax / partColorMax / connMax 不全）：没有上界不得声称达标，先跑 tools/part-reach-ceiling.mjs'],
    };
  }

  required.partOnlyMin = round4(Math.max(num(f.partOnlyMin) ?? 0, (num(r.partOnlyRatio) ?? 0) * num(ceilings.partOnlyMax)));
  required.partColorMin = round4(Math.max(num(f.partColorMin) ?? 0, (num(r.partColorRatio) ?? 0) * num(ceilings.partColorMax)));
  required.connMin = round4(Math.max(num(f.connMin) ?? 0, (num(r.connRatio) ?? 0) * num(ceilings.connMax)));

  const reasons = [];
  const miss = (label, got, need, ceiling) => {
    if (got === null) {
      reasons.push(`${label} 缺失（报告里没有该字段）：按未达标处理，不得当 0 通过`);
      return true;
    }
    if (got < need) {
      reasons.push(`${label} ${got} < 门槛 ${need}（上界 ${ceiling}，下限与比例取最大）`);
      return true;
    }
    return false;
  };

  const lowPartOnly = miss('Part-only F1', observed.partOnlyF1, required.partOnlyMin, ceilNum(ceilings.partOnlyMax));
  const lowPartColor = miss('Part+Color F1', observed.partColorF1, required.partColorMin, ceilNum(ceilings.partColorMax));
  const lowConn = miss('Connection F1', observed.connF1, required.connMin, ceilNum(ceilings.connMax));

  const tolerance = Math.max(0, num(regressionTolerance) ?? 0);
  const regressions = [];
  for (const [key, label] of [['partOnlyF1', 'Part-only F1'], ['partColorF1', 'Part+Color F1'], ['connF1', 'Connection F1']]) {
    const prev = num(previous?.[key]);
    const cur = observed[key];
    if (prev === null || cur === null) continue;
    if (cur < prev - tolerance) regressions.push(`${label} 从 ${prev} 回落到 ${cur}（容差 ${tolerance}）`);
  }
  reasons.push(...regressions);

  let code = null;
  if (lowPartOnly) code = 'part-only-low';
  else if (lowPartColor) code = 'part-color-low';
  else if (lowConn) code = 'conn-low';
  else if (regressions.length) code = 'regression';

  return { ok: code === null, code, observed, required, reasons };
}

function ceilNum(v) {
  const n = num(v);
  return n === null ? null : round4(n);
}

/** 从门禁夹具里取某模型的条目（按 `truth` 路径优先匹配，其次按模型键）。缺则 null。 */
export function pickCeilingEntry(fixture, { model = null, truthPath = null } = {}) {
  const models = fixture?.models;
  if (!models || typeof models !== 'object') return null;
  const posix = (p) => String(p).split('\\').join('/');
  const want = truthPath ? posix(truthPath) : null;
  if (want) {
    for (const entry of Object.values(models)) {
      const t = entry?.truth ? posix(entry.truth) : null;
      if (t && (t === want || t.endsWith(`/${want}`) || want.endsWith(`/${t}`))) return entry;
    }
  }
  if (model && models[model]) return models[model];
  return null;
}
