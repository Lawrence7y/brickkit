# Phase 43C — 面向领先候选对的主动消歧补拍规划

`src/core/photos/plan-disambiguation-retakes.js` 导出同步函数：

```js
import { planDisambiguationRetakes } from './src/core/photos/plan-disambiguation-retakes.js';

const result = planDisambiguationRetakes(model, catalog, {
  partIds,            // 1..3 个实例；自动空选传 []
  hypotheses,         // 与 planPartRetakes 同形： [{id, changes:[{partId, after}]}]
  ranking,            // 与 planPartRetakes 同形（兼容 41A）
  disambiguation,     // 43A 消歧诊断，见下
  contexts,           // {frame, registration}[]（已登记机位）
  maxRetakes,         // 0..5，view+detail 统一硬上限
  photoSet,           // {photos:[...]}，整机实拍方向（含重复 SHA 条目）
  selection,          // 可选，43B 未消歧区域
});
```

本模块由 43A 在 `--disambiguate` 下调用；**不修改** `plan-part-retakes.js` 或任何输入。

## 1. 输入合同

### 1.1 disambiguation（43A）

```js
{
  decision: 'ambiguous' | 'review-candidate' | 'insufficient' | 'keep' | 'unique' | 'resolved' | 'disambiguated',
  bestId: string | null,
  ranked: [{
    id,           // 假设 id；非候选 id 统一视为基线
    baseRank,     // 基线排名（可空）
    rank,         // 消歧后排名（可空）
    delta,        // 证据改善量（可空）
    support,      // 支持票数（可空）
    regress,      // 回退票数（可空）
    reasons,      // 中文短理由
  }],
  usedFine: boolean,
  truncated: boolean,
  reasons: string[],
}
```

### 1.2 selection.ambiguities（43B，可选）

```js
ambiguities: [{
  partIds: string[],                         // 涉及实例
  views: number,                             // 已观察独立视角数
  directions: [{ azimuth, elevation }],      // 已观察但未消歧的方向
  pixels: number,                            // 未消歧像素数
  reasons: string[],
}]
```

候选为空（`partIds=[] && hypotheses=[]`）时仍可根据这些区域给出**需验证的新方向**，但不声称任何候选已可区分。

## 2. 返回合同

与原 `planPartRetakes` 同形：

```js
{
  ok, errors:[{code,msg}], warnings:[{code,msg}],
  summary: {
    decision, planned, maxRetakes, focusPairs, focusCandidateIds,
    viewSuggestions, detailSuggestions, totalSuggestions,
    coveredInstances, uncoveredInstances,
    visibleButIndistinctInstances, occludedInstances,
    truncatedByBudget, distinction, precision, identityAccepted:false, applied:0,
  },
  budget: {
    maxRetakes, hypotheses, partIds, ambiguities,
    directions:{ total, scored, selected, knownExcluded, gridNearExcluded,
                 selectedNearExcluded, clipped, budgetTruncated },
    precision:'fine'|'low', fineGeometry:{...},
  },
  suggestions: [{
    kind:'view'|'detail', partIds, azimuth:number|null, elevation:number|null,
    reason:中文短文本, order, pairs?:[{candidates:[a,b], pixels, focus}],
    focusPairs?, score?, precision?, distinction?, claimsDistinction?,
  }],
  identityAccepted:false, applied:0,
}
```

`identityAccepted` 恒 `false`、`applied` 恒 `0`；报告不含原始像素、完整输入、私有路径、SHA 或登记帧。

## 3. 与 41C 的本质差别

1. **领先对优先**：`computeFocusPairs` 按 `rank / delta / score` 取并列领先组；组内所有两两组合（可含基线）才是优先区分目标。前两项并列且与基线差很大时，只追 `h1↔h2`，不再把 `baseline↔h1`、`baseline↔h2` 当成充分可分证据。
2. **真实精细几何**：`fine-part-geometry.js` 读取仓库内官方 DAT 三角面（含子文件、BFC、anchor、姿态），`fine-part-raster.js` 在 `createBaselineProjectionFrame` 的固定整机取景框上做三遍法深度归属，候选共用同一相机；方盒 `partBoxes` 完全相同的方圆件、同占地斜面因此真正可分。
3. **只算真实外轮廓差**：与 41C `backgroundContourDiff` 同口径，只计「一边是唯一可见目标、另一边是真空背景」的像素；owner 互换、旁观件遮挡、组内归属变化、深度并列 `-2`、越界裁切、太少像素均不计。每像素对每个候选对只计一次，纯互换同色同形件必然为 0。
4. **机位去重**：`contexts` 与 `photoSet.photos` 中已知整机视向（含重复 SHA 的条目）、43B 已观察歧义方向全部按单位球面 ≤20° 排除；候选网格自身也按球面去重，避开 ±90° 极点与 0°/360° 绕回。
5. **聚焦门禁与诚实降级**：存在真正的领先对时，只有区分这些领先对的机位才可成为 view；若领先对完全不可分，保留针对性 detail 与 `focus-pair-indistinguishable` 警告，不拿只区分基线/非领先候选的旁支冒充可分。`maxRetakes` 同时限制 view 与 detail；缺 DAT / 超预算只跳过相应变体或降级，不假装已可辨。

## 4. 固定阈值与硬预算

| 项 | 值 | 说明 |
|---|---|---|
| 视向网格 | 5 俯仰 × 8 方位 | `el ∈ {0,±35,±75}`，`az ∈ {0,45,…,315}` |
| 同向阈值 | 球面 20° (+1e-6°) | 含 wrap-around 与极点 |
| 光栅 | 64×64，pad 0.2 | 与固定基准投影同源；单个变体越界只跳过该变体，不掩盖其它变体 |
| 目标可见像素 | ≥6 | 所有有效变体最大前景像素 |
| 候选对差 | ≥8 像素 | 逐目标贡献 ≥3 才列入 `partIds` |
| 并列比例 | ≤0.35 | 超过则不把该目标计入可分对 |
| 领先并列 | rank 差 ≤1 且 delta/score 差 ≤0.25；或 delta/score 差 ≤0.05 | 精确平分也算并列 |
| 零件上限 | 128 件 / 80,000 三角面 / 8 个变体（含基线） | 超预算直接弃权，不逐视角遍历 |
| 候选预算 | 输入 32 个；几何最多 7 个候选 + 1 个基线 | 先按 `disambiguation.ranked` 排名保留聚焦候选，再应用几何预算；未知 id 只告警、不映射基线 |
| 排名/上下文/歧义/照片 | 16 / 128 / 16 / 512 | 截断均告警；`budget.hypotheses` 披露 total/normalized/evaluated/truncated/focusRetained/focusDropped/geometrySkipped |
| 建议上限 | 5 条且不超过 maxRetakes | 未覆盖实例保留在摘要 |

所有预算均为模块内冻结常量，调用方不能通过 options 放大。

## 5. 无物理假设的歧义区域

当 `partIds=[] && hypotheses=[]` 但 `selection.ambiguities` 非空时，模块只做一件事：在**未登记、未实拍、且与已观察歧义方向球面 >20°** 的新机位上，用固定基准几何（或精细 DAT 不可用时用盒投影低精度回退）检查疑点实例能否形成唯一可见前景。给出的 view 建议附 `claimsDistinction:false` 与 `distinction:'visibility-verification-only'`，文字明确「需验证方向 / 核验遮挡与可见度」，不构成候选已可区分的结论。

## 6. 限制

- 正交投影、确定性几何预测；不建模透视、着色、光照，不读颜色，不确认零件身份。
- 固定基准取景框来自基线模型；候选越界/退化只跳过该变体-机位组合（计入 `budget.directions.variantClipped`），不会被单一不可见或非领先干扰项掩盖。
- 只比较目标实例的唯一可见前景外轮廓；内部面、纹饰、同形异接口（如 3004↔11211）、同形件互换编号都不可分，按局部 detail 指引处理。
- 基线 DAT 缺失 / 不支持姿态 / 模型超预算时 `budget.precision='low'`，只保留低精度可见性核验；单个非领先候选缺 DAT 只跳过该变体并披露，不影响已保留领先对。
- 「某方向遮挡」不等于「始终遮挡」：只有所有可行机位都未形成唯一可见前景时才进 `occludedInstances`，否则按「部分机位可见但外轮廓差不足」表述。
- 不读照片本体、不碰实物、锁、正式留出、账本；不写盘、不联网、不修改模型/目录/options。

## 7. 验收

```bash
node --check src/core/photos/plan-disambiguation-retakes.js
node --check src/core/photos/disambiguation-view-input.js
node --check src/core/photos/disambiguation-view-geometry.js
node --check src/core/photos/disambiguation-view-detail.js
node --test test/phase43-retake-plan.test.mjs
node --test test/phase41-part-retakes.test.mjs test/phase42-fine-geometry.test.mjs
```

`test/phase43-retake-plan.test.mjs` 的 13 项测试用真实 DAT 在推荐机位独立合成外轮廓证据，覆盖方圆、斜坡、领先并列、owner 互换负例、排名预算与颠倒顺序、缺 DAT/遮挡干扰、未知排名 id、部分方向遮挡、预算、只读与确定性。
