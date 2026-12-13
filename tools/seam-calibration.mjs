/**
 * Phase 18-D / D2。只对 selectBySeams 的原始 rows 做离线排序，分数是无标注的
 * 证据质量指标，不是概率。物理、类型和诊断门槛只能由 B3 的 eligible 保证，
 * rows 不含生产选择状态，调用方仍须自行保留已有的生产选择。
 *
 * 每条缝取最强独立视角对，第三个方向只给有限佐证，最后取所有缝的最小值。
 * 增加一张无反证的照片不会删掉旧组合，所以不会降低分数。代价是不能消除
 * 两张照片共同的系统误差，也不奖励第四张及以后的重复佐证。
 */
const RELIABLE = 0.5, MAX_COS = 0.9; // 与 B3 一致
const SEARCH_PX = 5, JITTER_PX = 1.25; // B2 搜索半径上限和切片抖动尺度
const text = (s) => typeof s === 'string' && s.trim().length > 0;
const unitScore = (x) => Number.isFinite(x) && x >= 0 && x <= 1;

function median(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function direction(dir) {
  if (!Array.isArray(dir) || dir.length !== 3 || !dir.every(Number.isFinite)) return null;
  const length = Math.hypot(...dir);
  return length > 0 && Number.isFinite(length) ? dir.map((v) => v / length) : null;
}

function profileOk(p) {
  if (p === null) return true;
  if (!unitScore(p?.score) || typeof p.reason !== 'string') return false;
  if (p.state === 'seam') return Number.isFinite(p.offsetPx) && Math.abs(p.offsetPx) <= SEARCH_PX;
  return ['flat', 'unclear', 'unusable'].includes(p.state) && p.offsetPx === null;
}

// B3 已丢弃段坐标，无法区分完全相同的测量与重放，按数值去重，宁可少算。
// 偏移只在同一缝、同一张照片内使用。未知局部投影尺度，5px 只作软折扣的
// 参考。中位数限制单段异常的影响，最多 10% 留给可测段的支持率和偏移一致性。
function viewQuality(samples) {
  const hits = [...samples.values()].filter((p) => p.state === 'seam' && p.score >= RELIABLE);
  if (!hits.length) return 0;
  const offsets = hits.map((p) => p.offsetPx);
  const center = median(offsets);
  const mad = median(offsets.map((x) => Math.abs(x - center)));
  const agreement = hits.length === 1 ? 0.5 : 1 / (1 + (mad / JITTER_PX) ** 2);
  const strength = median(hits.map((p) => p.score * (1 - 0.15 * (p.offsetPx / SEARCH_PX) ** 2)));
  return strength * (0.9 + 0.1 * agreement * (hits.length / samples.size));
}

// sin²θ 是两单位方向张成的平行四边形面积平方，反向视线也不能互证。
function spread(a, b) {
  const dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  return Math.abs(dot) <= MAX_COS ? 1 - dot * dot : 0;
}

// 调和平均让两边都影响排序且偏向较弱者。角度占 20%，第三视角须与两者
// 分别独立，仅用超过可靠线的余量平方填补最多 10%，临界支持几乎无影响。
function bestPair(views) {
  let best = 0;
  for (const [i, a] of views.entries()) {
    for (let j = i + 1; j < views.length; j++) {
      const b = views[j], angle = spread(a.dir, b.dir);
      if (!angle) continue;
      const pair = 2 * a.q * b.q / (a.q + b.q) * (0.8 + 0.2 * angle);
      let extra = 0;
      for (const c of views) {
        if (c === a || c === b) continue;
        const margin = Math.max(0, (c.q - RELIABLE) / (1 - RELIABLE));
        extra = Math.max(extra, margin ** 2 * Math.min(spread(a.dir, c.dir), spread(b.dir, c.dir)));
      }
      best = Math.max(best, pair * (0.9 + 0.1 * extra));
    }
  }
  return best;
}

function seamScore(observations, directions) {
  const byPhoto = new Map();
  for (const obs of observations) {
    const { photoId, state, profile: p } = obs ?? {};
    const dir = direction(obs?.dir);
    if (!text(photoId) || !dir || !['strong', 'flat', 'unclear', 'unusable'].includes(state)
      || typeof obs.why !== 'string' || !profileOk(p) || (state === 'unusable' && p !== null)) return 0;
    const prev = directions.get(photoId);
    if (prev && prev.some((v, i) => v !== dir[i])) return 0;
    directions.set(photoId, dir);
    // 必须在去重前逐段否决，别处的强支持不可覆盖这里的平坦反证。
    if (p?.state === 'flat' || (state === 'flat' && !(p?.state === 'seam' && p.score >= RELIABLE))) return 0;
    if (!p || p.state === 'unusable') continue;
    if (!byPhoto.has(photoId)) byPhoto.set(photoId, new Map());
    byPhoto.get(photoId).set(`${p.state}/${p.score}/${p.offsetPx}`, p);
  }
  const views = [];
  for (const [photoId, samples] of byPhoto) {
    const q = viewQuality(samples);
    if (q > 0) views.push({ dir: directions.get(photoId), q });
  }
  return bestPair(views);
}

/** 同步纯函数。无效或重复 id 无法一一对应，抛 TypeError；其余损坏证据按行拒绝。 */
export function calibrateSeamEvidence({ rows } = {}) {
  if (!Array.isArray(rows)) throw new TypeError('rows 必须是数组');
  const ids = new Set();
  return Array.from(rows, (row) => {
    const id = row?.id;
    if (!text(id) || ids.has(id)) throw new TypeError('无效或重复的候选 id');
    ids.add(id);
    const reject = (reason) => ({ id, valid: false, score: 0, reason });
    if (row.eligible !== true) return reject('ineligible');
    if (row.reason !== 'supported' || !unitScore(row.score) || row.score < RELIABLE
      || !Array.isArray(row.groups) || !row.groups.length) return reject('invalid-row');
    const keys = new Set(), directions = new Map();
    let score = 1;
    for (const group of row.groups) {
      if (!text(group?.key) || keys.has(group.key) || group.change !== 'new'
        || !Array.isArray(group.observations)) return reject('invalid-groups');
      keys.add(group.key);
      score = Math.min(score, seamScore(group.observations, directions));
    }
    return score > 0 ? { id, valid: true, score, reason: 'supported' } : reject('unconfirmed-seam');
  });
}
