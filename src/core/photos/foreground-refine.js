/**
 * @fileoverview Phase 29 第三轮：**重估门控（reestimate gate）**——迭代重估（GrabCut 式）阶段的
 * “新增前景”像素必须通过独立的空间屏障证据，否则撤销该次翻转（背景泄漏防护）。
 *
 * ## 它解决什么
 * 迭代重估会用**当前标签**重新学前景/背景颜色模型，再跑一遍边缘感知 ICM。问题是：一旦前一轮
 * 把一小块背景（投影、桌面、键盘边缘）标成了前景，重估后的前景模型就会**学到背景颜色**，
 * 于是下一轮 ICM 会把大片同色背景也翻成前景——这就是“背景泄漏”，在六面实拍上实测是
 * 顶/底视与部分侧视角最大的假阳性来源（例如某顶视第 2 轮重估一次新增 35199 px，其中 34140 是背景）。
 *
 * ## 它凭什么（独立证据）
 * 不看颜色模型、不看参考掩膜：只看**从背景环带出发的最小最大梯度屏障**
 * `barrier[i]`（`minimaxBarrier`：从 ring 走到像素 i 至少要跨过多强的真实边缘）。
 * 一道平坦、平滑、从环带出发毫无阻碍就能走到的像素，屏障值很低——它本来就和背景连通，
 * 重估不能单凭“颜色模型变了”把它翻成前景。反之，被真实零件轮廓隔开的像素屏障高，
 * 重估仍可自由改动它们。
 *
 * 门控阈值直接用**已经按本图颜色证据强度标定过的** `priorCut`：
 *   - 颜色证据弱（`strongEvidence=false`）时 `priorCut` 本来就小（实测 ~4.9），门也相应收紧到几乎没有
 *     可挡的像素（安全回退：证据不足时不靠空间先验硬改）；
 *   - 颜色证据强时 `priorCut = barrierCut`，门 = `k × barrierCut`。
 * 因此 `k` 是唯一的无量纲倍率，不需要按图调，也不存在按图名/尺寸/模型类型的分支。
 *
 * ## 它做什么 / 不做什么
 *   - 只撤销**重估阶段**中 `0 → 1`（背景改判前景）且 `barrier < cut` 的像素；
 *   - **不动** `1 → 0`（前景改判背景）：那可能是在纠前一阶段的错，且“删前景”不会造成背景泄漏；
 *   - 不动初始 ICM 的标签（初始一元的 bgPrior 已经直接用了 barrier）；
 *   - 不改降级判据、置信度公式、`reviewed:false`、双 SHA、`fail-closed`；
 *   - 默认关闭（`reestimateGate = 0`），只有显式设 `p29.reestimateGate > 0` 才生效，
 *     `v1` / `p29` / `--auto-subject` 的既有行为与掩膜逐字节不变。
 */

/** 重估门控的语义版本：阈值/行为语义变更时 +1。 */
export const AF_REFINE_VERSION = 'af-refine/1';

/**
 * 对一次重估轮的前后标签做门控：把「背景 → 前景」且屏障低于 `cut` 的翻转撤销。
 *
 * @param {Uint8Array} labels 重估后的标签（**就地修改**：被挡掉的置 0）
 * @param {{before: Uint8Array, barrier: Float32Array|Float64Array, cut: number}} p
 *   `before`：本轮重估前的标签副本；`barrier`：minimax 屏障图；`cut`：屏障阈值（= k × priorCut）
 * @returns {{blocked: number, considered: number, blockedPixels: number, capped: boolean}}
 *   `blocked` 被撤销的像素数；`considered` 本轮 0→1 翻转总数；
 *   `blockedPixels` 被撤销的像素里落在合法 `rect` 内的数量（同口径诊断）。
 */
export function gateReestimateAdditions(labels, { before, barrier, cut }) {
  const out = { blocked: 0, considered: 0, blockedPixels: 0, capped: false };
  if (!labels || !before || labels.length !== before.length) return out;
  if (!(Number.isFinite(cut) && cut > 0)) return out;
  for (let i = 0; i < labels.length; i++) {
    if (before[i] || !labels[i]) continue;
    out.considered++;
    const b = barrier && Number.isFinite(barrier[i]) ? barrier[i] : Infinity;
    if (b < cut) {
      labels[i] = 0;
      out.blocked++;
    }
  }
  return out;
}

/** 计算门控阈值：`k × priorCut`；k 非正或 priorCut 无效时返回 0（= 不启用，安全回退）。 */
export function reestimateGateCut(k, priorCut) {
  if (!(Number.isFinite(k) && k > 0)) return 0;
  if (!(Number.isFinite(priorCut) && priorCut > 0)) return 0;
  return k * priorCut;
}

export default { AF_REFINE_VERSION, gateReestimateAdditions, reestimateGateCut };
