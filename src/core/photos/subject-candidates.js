/**
 * @fileoverview Phase 29 第二轮：**通用主体验证 / 候选框与可靠性评分**（供 `auto-foreground` 的可选
 * `subjectStrategy: 'auto'` 使用；v1 / p29 / `proposeSubject()` 的既有行为完全不受影响）。
 *
 * ## 它解决什么
 * 实拍里粗主体框失效有三种常见形态，本模块**只处理前两种**，第三种一律如实保留降级：
 *   1) **框把模型切掉**（例如模型下半段在框外）——框外仍有模型，框内采样被污染；
 *   2) **框为空 / 没有框**（`proposeSubject()` 返回 `null`）——位置先验失效，只能当整幅处理；
 *   3) **模型真的出画**——这不是框的错误，本模块**不裁前景、不缩框避边**，出画就该报
 *      `foreground-touches-border` 与 `crop.suspect`。
 *
 * 做法（全部由本图自己的像素分布驱动，**不读参考掩膜、不看文件名/ID/机位/尺寸类型**）：
 *   · `base`   候选：`proposeSubject()` 的框；没有框时就是“整幅（无位置先验）”；
 *   · `permissive` 候选：旧 permissive 分割里「所有大碎片并集」的包围盒，外扩 3%。
 *     它只用本图像素，不看真值；用来接住「模型被 base 框切掉」与「base 框为空」两种情形。
 *     **它只会比模型略大、不会为了避开画面边缘而缩小**，所以不会把真出画伪装成“没出画”。
 *   · 每个候选都用同一套分割跑一遍，再用**不依赖真值**的可靠性指标比较（见 `selectSubjectCandidate`）。
 *
 * ## 为什么能不用真值比较
 * 选框时只看两件可以当场量到的事：
 *   · `ringLeak`：框外那段“背景环带”被误判成前景的比例——**框选小了/选歪了，环带里就会混进模型**；
 *   · `boxCoverage`（框内）或 `fgRatio`（整幅候选没有框时）：框里到底覆盖住了多少前景。
 * 规则只有一句：**只有当新候选“不会把掩膜更多地漏到框外”（`ringLeak` 不比基线高超过 `ringLeakTol`）
 * 且“框内覆盖更多”时才换框**；其余一律保留基线。这样它只能在“更少越界 + 更多覆盖”的方向上改动，
 * 不可能用缩框来掩盖真出画。
 */

/** 候选框的来源标识（写进 report 的 `subjectSelection.candidates[].source`）。 */
export const SUBJECT_CANDIDATE_SOURCES = Object.freeze(['base', 'permissive', 'permissive-anchored']);

/** 默认参数。全部与具体图像无关；调参只允许改这里，不允许按图写分支。 */
export const SUBJECT_CANDIDATE_DEFAULTS = Object.freeze({
  permissiveHeight: 512,     // permissive 分割的工作高度
  minFragmentShare: 0.003,   // 只把面积 ≥ 整幅 0.3% 的碎片并进“并集框”
  unionPad: 0.03,            // 并集框外扩（归一化比例）
  ringLeakTol: 0.01,         // 换框允许的 ringLeak 上升量（**只管越界**，与防裁切无关）
  borderEdgeTol: 0.01,       // “防缩框掩盖真出画”的边容差（**独立参数**；默认与旧版实际保护强度相同）
  maxFloodRatio: 0.9,        // 任何候选前景占比 > 该值直接判为“淹没”，不采用
});

const isBox = (b) => Array.isArray(b) && b.length === 4 && b.every(Number.isFinite)
  && b[2] > 0 && b[3] > 0 && b[0] >= 0 && b[1] >= 0 && b[0] + b[2] <= 1.0001 && b[1] + b[3] <= 1.0001;

const round4 = (v) => Math.round(v * 1e4) / 1e4;

/** 两个归一化框的并集（可选外扩 pad），结果裁剪到 [0,1]。任一为 null 时返回另一个。 */
export function unionSubjectBoxes(a, b, pad = 0) {
  if (!isBox(a) && !isBox(b)) return null;
  if (!isBox(a)) return isBox(b) ? padSubjectBox(b, pad) : null;
  if (!isBox(b)) return padSubjectBox(a, pad);
  const x0 = Math.min(a[0], b[0]);
  const y0 = Math.min(a[1], b[1]);
  const x1 = Math.max(a[0] + a[2], b[0] + b[2]);
  const y1 = Math.max(a[1] + a[3], b[1] + b[3]);
  return padSubjectBox([x0, y0, x1 - x0, y1 - y0], pad);
}

/** 外扩归一下框并裁剪到画面内。 */
export function padSubjectBox(box, pad = 0) {
  if (!isBox(box) || !(pad > 0)) return isBox(box) ? box.map(round4) : null;
  const x0 = Math.max(0, box[0] - pad);
  const y0 = Math.max(0, box[1] - pad);
  const x1 = Math.min(1, box[0] + box[2] + pad);
  const y1 = Math.min(1, box[1] + box[3] + pad);
  return [round4(x0), round4(y0), round4(x1 - x0), round4(y1 - y0)];
}

/**
 * 一个框「贴着画面边」的那些侧（left/top/right/bottom）。
 * 这是**几何事实**：框贴边说明模型很可能从那条边跑出去；候选框不许把那侧往里收。
 * 纯函数、无副作用，构建候选与选择候选共用同一套判据（避免两处逻辑漂移）。
 */
export function anchoredSidesOfBox(box, edgeTol = 0.01) {
  if (!isBox(box)) return [];
  const tol = Number.isFinite(edgeTol) ? edgeTol : 0.01;
  const sides = [];
  if (box[0] <= tol) sides.push('left');
  if (box[1] <= tol) sides.push('top');
  if (box[0] + box[2] >= 1 - tol) sides.push('right');
  if (box[1] + box[3] >= 1 - tol) sides.push('bottom');
  // 整幅框（等价“没有位置先验”）不构成“模型出画”证据
  const full = box[0] <= tol && box[1] <= tol
    && box[0] + box[2] >= 1 - tol && box[1] + box[3] >= 1 - tol;
  return full ? [] : sides;
}

/**
 * 把候选框在指定侧**只向外**恢复到锚定边（绝不向内收）。
 * `anchors` 形如 `{left?: number, top?: number, right?: number, bottom?: number}`，值是目标边坐标。
 * 返回新框；没有变化时返回原框的副本。
 */
export function anchorSubjectBox(box, anchors) {
  if (!isBox(box)) return null;
  let x0 = box[0];
  let y0 = box[1];
  let x1 = box[0] + box[2];
  let y1 = box[1] + box[3];
  if (Number.isFinite(anchors && anchors.left)) x0 = Math.min(x0, anchors.left);
  if (Number.isFinite(anchors && anchors.top)) y0 = Math.min(y0, anchors.top);
  if (Number.isFinite(anchors && anchors.right)) x1 = Math.max(x1, anchors.right);
  if (Number.isFinite(anchors && anchors.bottom)) y1 = Math.max(y1, anchors.bottom);
  const out = [
    Math.max(0, round4(x0)), Math.max(0, round4(y0)),
    Math.min(1, round4(x1 - Math.max(0, round4(x0)))),
    Math.min(1, round4(y1 - Math.max(0, round4(y0)))),
  ];
  if (out[0] + out[2] > 1) out[2] = round4(1 - out[0]);
  if (out[1] + out[3] > 1) out[3] = round4(1 - out[1]);
  return out;
}

/**
 * 「旧 permissive 分割的大碎片并集」的包围盒（归一化）。
 *
 * 用 `extractPhotoMask(buf, {height})`（单/多基准洪泛，**不读任何外部掩膜**）跑一次宽松分割，
 * 取所有面积 ≥ `minFragmentShare` 的连通碎片，求它们的**并集包围盒**。
 * 实测：在六面实拍上它与模型真实范围相差约 5~10%，足够当“候选框来源”，但**不能**当分割结果。
 *
 * 返回 `null` 表示宽松分割没给出任何可用碎片（此时只用 `base` 候选）。
 *
 * @param {Buffer|Uint8Array} photoBuf
 * @param {{height?: number, minFragmentShare?: number}} [opts]
 * @returns {Promise<{box: number[]|null, fragments: number, kept: number, maskPath: string|null}>}
 */
export async function permissiveUnionBox(photoBuf, opts = {}) {
  const height = Number.isFinite(opts.height) ? opts.height : SUBJECT_CANDIDATE_DEFAULTS.permissiveHeight;
  const minShare = Number.isFinite(opts.minFragmentShare) ? opts.minFragmentShare : SUBJECT_CANDIDATE_DEFAULTS.minFragmentShare;
  // 动态 import：本模块可能被只想用纯函数的调用方加载，避免无条件拉起 sharp。
  const { extractPhotoMask } = await import('../diff/mask-extract.js');
  let res;
  try {
    res = await extractPhotoMask(photoBuf, { height });
  } catch {
    return { box: null, fragments: 0, kept: 0, maskPath: null };
  }
  // `ellipse-fallback` 之类是**退化兜底几何**（不是像素证据），不能拿来当候选框来源
  if (typeof res.maskPath === 'string' && /fallback/i.test(res.maskPath)) {
    return { box: null, fragments: 0, kept: 0, maskPath: res.maskPath, reason: 'fallback-mask' };
  }
  const { mask, w, h } = res;
  if (!mask || !w || !h) return { box: null, fragments: 0, kept: 0, maskPath: res.maskPath ?? null };
  const n = w * h;
  const ids = new Int32Array(n);
  const sizes = [];
  let next = 0;
  const queue = new Int32Array(n);
  for (let s = 0; s < n; s++) {
    if (!mask[s] || ids[s]) continue;
    const id = ++next;
    let qh = 0;
    let qt = 0;
    queue[qt++] = s;
    ids[s] = id;
    let size = 0;
    while (qh < qt) {
      const c = queue[qh++];
      size++;
      const x = c % w;
      const y = (c - x) / w;
      if (x > 0 && mask[c - 1] && !ids[c - 1]) { ids[c - 1] = id; queue[qt++] = c - 1; }
      if (x < w - 1 && mask[c + 1] && !ids[c + 1]) { ids[c + 1] = id; queue[qt++] = c + 1; }
      if (y > 0 && mask[c - w] && !ids[c - w]) { ids[c - w] = id; queue[qt++] = c - w; }
      if (y < h - 1 && mask[c + w] && !ids[c + w]) { ids[c + w] = id; queue[qt++] = c + w; }
    }
    sizes[id] = size;
  }
  const minPixels = Math.max(1, Math.round(n * minShare));
  let x0 = w;
  let y0 = h;
  let x1 = -1;
  let y1 = -1;
  let kept = 0;
  for (let i = 0; i < n; i++) {
    const id = ids[i];
    if (!id || sizes[id] < minPixels) continue;
    kept++;
    const x = i % w;
    const y = (i - x) / w;
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  if (x1 < 0 || y1 < 0) return { box: null, fragments: next, kept: 0, maskPath: res.maskPath ?? null };
  return {
    box: [round4(x0 / w), round4(y0 / h), round4((x1 - x0 + 1) / w), round4((y1 - y0 + 1) / h)],
    fragments: next,
    kept,
    maskPath: res.maskPath ?? null,
  };
}

/**
 * 组装候选框列表（顺序固定：`base` 在前，`union` 次之）。
 *
 * @param {{proposedSubject?: number[]|null, permissiveBox?: number[]|null, unionPad?: number}} p
 * @returns {Array<{source: string, box: number[]|null, note: string}>}
 */
export function buildSubjectCandidates({ proposedSubject = null, permissiveBox = null, unionPad } = {}) {
  const pad = Number.isFinite(unionPad) ? unionPad : SUBJECT_CANDIDATE_DEFAULTS.unionPad;
  const base = isBox(proposedSubject) ? proposedSubject.map(round4) : null;
  const candidates = [{
    source: 'base',
    box: base,
    note: base ? 'proposeSubject() 的紧致框' : '没有提议框：按整幅处理（位置先验失效，结果应降级）',
  }];
  const permissive = isBox(permissiveBox) ? padSubjectBox(permissiveBox, pad) : null;
  if (permissive) {
    // 方向要算对：`permissive` 覆盖 `base`（= 并集等于 permissive），而不是反过来。
    const coversBase = base
      ? unionSubjectBoxes(base, permissive, 0).every((v, k) => Math.abs(v - (permissive[k] ?? 0)) <= 1e-4)
      : false;
    candidates.push({
      source: 'permissive',
      box: permissive,
      note: base
        ? (coversBase
          ? 'permissive 大碎片并集框（+pad）：已覆盖 base 框；用于接住被切掉的模型'
          : 'permissive 大碎片并集框（+pad）：与 base 框方向不同，按可靠性择优')
        : '没有提议框：permissive 大碎片并集框（+pad）作为候选位置先验',
    });
    // 第三条：**锚定版**——把 base 框贴着画面边的那些侧，在 permissive 框上“只向外”恢复。
    // 目的：既拿到 permissive 的更大覆盖，又不裁掉可能出画的那一侧（不给“缩框掩盖裁切”留后门）。
    const anchors = {};
    for (const side of anchoredSidesOfBox(base)) {
      if (!base) continue;
      if (side === 'left') anchors.left = base[0];
      if (side === 'top') anchors.top = base[1];
      if (side === 'right') anchors.right = base[0] + base[2];
      if (side === 'bottom') anchors.bottom = base[1] + base[3];
    }
    if (Object.keys(anchors).length) {
      const anchored = anchorSubjectBox(permissive, anchors);
      if (anchored && anchored.some((v, k) => Math.abs(v - permissive[k]) > 1e-4)) {
        candidates.push({
          source: 'permissive-anchored',
          box: anchored,
          note: 'permissive 框 + 把 base 贴边的侧只向外恢复：更大覆盖但不裁掉出画侧',
        });
      }
    }
  }
  return candidates;
}

/**
 * 用**不依赖真值**的指标比较候选，选出要采用的那一个。
 *
 * 规则（刻意保守，只能往“更少越界 + 更多覆盖”的方向改）：
 *   1) 基线 = `base` 候选；
 *   2) 其它候选必须同时满足：`ringLeak ≤ 基线 ringLeak + ringLeakTol`、覆盖量不低于基线、
 *      `fgRatio ≤ maxFloodRatio`、且不带 `foreground-collapsed` / `subject-box-empty` / `foreground-overflow`；
 *   3) 满足者里取覆盖量最大的（覆盖量：有框用 `boxCoverage`，无框用 `fgRatio`）。
 * 无法判断时一律**保留基线**（并把原因写进 `reason`）。
 *
 * @param {Array<{source:string, box:number[]|null, metrics:object}>} candidates 已带 metrics 的候选
 * @param {{ringLeakTol?: number, maxFloodRatio?: number, borderEdgeTol?: number}} [opts]
 * @returns {{chosen: object, reason: string, rejected: Array<{source:string, why:string}>}}
 */
export function selectSubjectCandidate(candidates, opts = {}) {
  const tol = Number.isFinite(opts.ringLeakTol) ? opts.ringLeakTol : SUBJECT_CANDIDATE_DEFAULTS.ringLeakTol;
  // 防裁切容差是**独立参数**：它只约束“贴边侧不许往里收”，与 ringLeak 容差没有任何关系。
  const borderTol = Number.isFinite(opts.borderEdgeTol)
    ? Math.max(0, opts.borderEdgeTol) : SUBJECT_CANDIDATE_DEFAULTS.borderEdgeTol;
  const maxFlood = Number.isFinite(opts.maxFloodRatio) ? opts.maxFloodRatio : SUBJECT_CANDIDATE_DEFAULTS.maxFloodRatio;
  if (!Array.isArray(candidates) || !candidates.length) {
    return { chosen: null, reason: 'no-candidate', rejected: [] };
  }
  const base = candidates.find((c) => c.source === 'base') || candidates[0];
  const coverageOf = (c) => {
    const m = c.metrics || {};
    if (Number.isFinite(m.boxCoverage)) return m.boxCoverage;
    if (Number.isFinite(m.fgRatio)) return m.fgRatio;
    return 0;
  };
  const leakOf = (c) => {
    const v = c.metrics && c.metrics.ringLeak;
    return Number.isFinite(v) ? v : null;
  };
  const badReasons = new Set(['foreground-collapsed', 'subject-box-empty', 'foreground-overflow']);
  // 防“缩框掩盖真出画”：基线掩膜压到哪条边，候选框就不许把那条边往里收（容差 borderEdgeTol）。
  // 只在 base 自己就压到该边时生效——没有出画证据时不对候选做额外限制。
  const sideEdge = (box, side) => {
    if (!box) return (side === 'left' || side === 'top') ? 0 : 1;
    if (side === 'left') return box[0];
    if (side === 'top') return box[1];
    if (side === 'right') return box[0] + box[2];
    return box[1] + box[3];
  };
  const baseSides = Array.isArray(base.metrics && base.metrics.cropSides) ? base.metrics.cropSides.slice() : [];
  // 另一条防裁切锚：base 框自己贴着画面哪条边（整幅框不算），候选不许把那侧往里收。
  // 与 buildSubjectCandidates() 用同一个 `anchoredSidesOfBox`，避免两处逻辑漂移。
  for (const side of anchoredSidesOfBox(base.box, 0.01)) if (!baseSides.includes(side)) baseSides.push(side);
  const rejected = [];
  let best = base;
  const baseLeak = leakOf(base);
  const baseCov = coverageOf(base);
  for (const c of candidates) {
    if (c === base) continue;
    const leak = leakOf(c);
    const cov = coverageOf(c);
    const fg = c.metrics && c.metrics.fgRatio;
    const reasons = (c.metrics && c.metrics.reasons) || [];
    if (reasons.some((r) => badReasons.has(r))) {
      rejected.push({ source: c.source, why: `候选自带严重降级：${reasons.filter((r) => badReasons.has(r)).join(',')}` });
      continue;
    }
    if (leak == null) {
      rejected.push({ source: c.source, why: 'ringLeak 不可测（缺失/非法）：保守拒绝，不拿未知指标做决定' });
      continue;
    }
    const covRaw = c.metrics && c.metrics.boxCoverage;
    const fgRaw = c.metrics && c.metrics.fgRatio;
    if (!Number.isFinite(covRaw) && !Number.isFinite(fgRaw)) {
      rejected.push({ source: c.source, why: '覆盖量不可测（boxCoverage/fgRatio 都缺失）：保守拒绝' });
      continue;
    }
    if (Number.isFinite(fg) && fg > maxFlood) {
      rejected.push({ source: c.source, why: `前景占比 ${(fg * 100).toFixed(1)}% > ${(maxFlood * 100).toFixed(0)}%（淹没）` });
      continue;
    }
    const shrinksCroppedSide = baseSides.find((side) => {
      const baseEdge = sideEdge(base.box, side);
      const candEdge = sideEdge(c.box, side);
      return (side === 'left' || side === 'top')
        ? candEdge > baseEdge + borderTol
        : candEdge < baseEdge - borderTol;
    });
    if (shrinksCroppedSide) {
      rejected.push({
        source: c.source,
        why: `把已出画的 ${shrinksCroppedSide} 边往里收（${sideEdge(c.box, shrinksCroppedSide).toFixed(3)} vs 基线 ${sideEdge(base.box, shrinksCroppedSide).toFixed(3)}，容差 ${borderTol}）：疑似用缩框掩盖真裁切`,
      });
      continue;
    }
    if (baseLeak != null && leak > baseLeak + tol) {
      rejected.push({ source: c.source, why: `ringLeak ${leak} > 基线 ${baseLeak} + 容差 ${tol}（掩膜更多漏到框外）` });
      continue;
    }
    if (!(cov >= baseCov)) {
      rejected.push({ source: c.source, why: `覆盖量 ${cov} 未超过基线 ${baseCov}` });
      continue;
    }
    if (cov > coverageOf(best)) best = c;
  }
  const reason = best === base
    ? (rejected.length ? `保留基线：${rejected.map((r) => r.why).join('；')}` : '保留基线：没有更优候选')
    : `采用 ${best.source}：覆盖 ${baseCov} → ${coverageOf(best)}，ringLeak ${baseLeak} → ${leakOf(best)}`;
  return { chosen: best, reason, rejected };
}

export default {
  SUBJECT_CANDIDATE_SOURCES, SUBJECT_CANDIDATE_DEFAULTS,
  unionSubjectBoxes, padSubjectBox, anchoredSidesOfBox, anchorSubjectBox,
  permissiveUnionBox, buildSubjectCandidates, selectSubjectCandidate,
};
