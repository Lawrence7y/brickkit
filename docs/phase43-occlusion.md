# Phase 43B — 遮挡/斜坡多实例轮廓归因与补拍线索

## 目标

在 Phase 42 的整模几何归因基础上，为「部分遮挡 / 斜坡造成的多实例轮廓歧义」增加保守、可追溯的补拍线索；仅在显式传入 `disambiguate:true` 时激活，默认行为与 Phase 42 完全一致。

## 激活方式

```js
import { selectReviewTargets } from './src/core/photos/select-review-targets.js';

const report = selectReviewTargets(model, catalog, contexts, {
  review,
  modelSha256,
  disambiguate: true, // 43A 在自动模式透传；43C 用 selection.ambiguities 规划补拍
});
```

未传 `disambiguate`（或传 `false`）时：不读取歧义区域、不输出 `ambiguities`、不改变任何阈值/疑点/选中结果。非布尔值失败关闭（`errors[].code === 'disambiguate-invalid'`）。

## 输出合同

`selection.ambiguities?: Array<{ partIds:string[], views:number, directions:[{azimuth:number,elevation:number}], pixels:number, reasons:string[] }>`

- `partIds`：只含实际可归属（唯一可见、非薄弱、owner ≥ 0）且未被锁 / 未被字段声明冻结的模型实例号；候选邻接绝不是身份确认。
- `views`：该区域覆盖的独立方向组数量（由 `prepareContexts` 按 SHA-256 + 球面 ≤20° + roll / 极点归并）。
- `directions`：每个独立组最多一个已登记方向（`registration.pose`，az/el 保留三位小数），不含帧号、文件路径或掩膜。
- `pixels`：歧义区域的像素规模（跨组求和后封顶），**不记给任何单一实例**。
- `reasons`：稳定排序的原因码，包括 `multi-adjacent-boundary`、`tied-owner-neighbour`、`weak-visible-neighbour`、`single-visible-adjacent-candidate`、`protected-candidate-excluded`、`part-ids-truncated`、`directions-truncated`、`insufficient-independent-directions`、`converged-without-independent-corroboration`。

上限：`maxAmbiguities = 16`、`maxDirections = 24`、`maxPartIds = 12`、`maxReasons = 12`、`maxReportedPixels = 1_000_000`。

诚实截断计数：
- `stats.ambiguitiesTotal` = 截断前**可行动**线索总数（`stats.occlusion.actionableRegions`）；`stats.ambiguities` = 实际输出条数；`stats.ambiguitiesTruncated` = 是否截断。
- `stats.occlusion.partIdsTruncated` / `directionsTruncated` 分别累计被截断的实例号 / 方向项数，对应 `warnings[].code === 'ambiguity-part-ids-truncated'` / `'ambiguity-directions-truncated'`，并在线索原因里写 `part-ids-truncated` / `directions-truncated`。**超额不等于被锁**，两条原因互斥记录。
- 全部候选受保护的区域不发可行动线索（`partIds` 为空的条目被丢弃，计入 `stats.occlusion.allProtectedRegions`）。

## 判据（与阈值）

定义在 `src/core/photos/occlusion-attribution.js`：

| 阈值 | 默认值 | 含义 |
| --- | --- | --- |
| `minConvergenceViews` | 2 | 干净候选集合收敛至少需要的独立方向组数（与 Phase 42 的 `minIndependentViews` 一致）。 |
| `minUniqueSupportViews` | 1 | 收敛实例还须至少有 1 个**独立于收敛方向**的 `photo-foreground-extra` 唯一边界组。 |
| `minRegionPixels` | 6 | 歧义连通块小于此值视为噪声（与 `minComponentPixels` 一致）。 |
| `maxAmbiguities` | 16 | 输出线索条数上限。 |
| `maxDirections` | 24 | 单条线索的方向数上限。 |
| `maxPartIds` | 12 | 单条线索的实例号上限。 |
| `maxReasons` | 12 | 单条线索的原因数上限。 |
| `maxReportedPixels` | 1e6 | 单条线索像素上报封顶。 |

`th` 可选覆盖**不能放宽硬门槛**：最小阈值只能调高，上限只能调低，低于默认值一律忽略。

### 干净 vs 污染区域

`analyzeView` 对缺失区域只报告**已知**可见邻居；若边界含并列归属（owner = -2，`tie`）或弱可见邻居（`weak`），则候选集合不完整。此类区域：
- **仍输出补拍线索**（原因含 `tied-owner-neighbour` / `weak-visible-neighbour`）；
- **绝不参与交集唯一判定**；
- 只有 1 个可见候选 + 未知邻居同样不能算唯一（原因含 `single-visible-adjacent-candidate`）。

只有同时满足 `!tie && !weak && candidates.length >= 2` 的区域才是「干净」区域，可进入收敛判定。`stats.occlusion.cleanRegions` / `pollutedRegions` 分别计数。

### 保守提升为复核疑点（不改变原判据，只新增）

1. 同一实例在 ≥ 2 个独立方向的**干净**区域候选集合里出现；
2. 方向组内取候选**并集**（近重复视角不自行收窄），方向组间取**交集**；
3. 交集恰好只有该实例一件；
4. 该实例另有 ≥ 1 个**不属于任何收敛组**的、真实达到阈值的 `photo-foreground-extra` 唯一边界佐证组；佐证由 `analyzeView` 在 `disambiguate` 打开时独立产出 `photoExtraEvidence`（纯缺失方向、独立过面积/占比/唯一可见门槛），由 `collectPhotoExtraEvidence` 按 `partId + independenceGroup` **组内取 max（绝不逐帧累加）** 收集，不从 Phase42 混合的 `analysis.evidence` / `byPart` 复用；反方向的 `model-foreground-extra` surplus **不算佐证**，同帧少量 photo-extra 不得借用大量 surplus 过门槛；
5. 该实例未被锁 / 未字段冻结，且没有与其它收敛实例共享同一独立组（互相冲突则双方弃权）。

满足时仅把该实例加入 `selection.suspects`，分数只用**独立于收敛方向**的纯 `photo-foreground-extra` 唯一边界像素：同一 `partId + 独立方向组` 只取组内 max（重复 SHA / 相近方向不抬分），收敛组像素不混入佐证分数（歧义像素也不重复记给每件），原因含 `multi-view-candidate-convergence` 与 `unique-boundary-support`。不满足时只保留补拍线索，不降阈值、不硬推身份。

## 安全性

- **独立方向去重**由 `prepareContexts` 完成：SHA-256、单位球面 ≤20°、roll、极点与 0/360 环绕均正确归并；每条线索每组只记一个方向。
- **不同连通块不错误相交**：只取干净区域的候选集合，方向组内取并集、组间取交集；只有所有支持组都包含的实例才能收敛。共享底座等公共候选会保留在交集中，阻止假唯一；锁 / 薄弱 / 并列候选不会被排除出可能遮挡者集合，排除锁不会把多邻接区变成唯一。
- **部分已知邻居不冒充唯一**：tie / weak / 单可见候选区域只作补拍线索，其候选集合不进入交集。
- **独立佐证**：同组唯一边界证据不能既当收敛证据又当佐证；两个不同对象的连通块 + 同组弱线索不能提升为目标。Phase42 的 `evidence` 行按实例混合两种误差方向，43B 只消费独立的 `photoExtraEvidence`，并在收敛评分时剔除收敛方向组。
- **叠加/重复不抬分**：同一独立方向组内多帧只取 max（不逐帧相加），跨独立组才累加；收敛组像素不进入佐证分数。隔离反例覆盖同帧混合正反误差、同方向重复、同组+新组混合。
- **全锁 / 字段冻结**：`locks` 与 `nonSearchable` 中的实例不作为可行动候选；全部候选受保护时无 `ambiguities` 条目。
- **不可篡改原判据**：Phase 42 的 `analyzeView` 混合 `evidence`、`prepareContexts`、`pickReviewTargets`、锁与字段约束校验、疑点排序与截断逻辑均保持原样；`disambiguate` 打开时 `analyzeView` 只**附加**产出纯 `photoExtraEvidence`，不改变 `evidence` 一行；未打开时输出逐字不变。
- **纯几何、只读**：不读颜色、不用件号/名称贴标签、不写文件、不改模型/照片/锁/账本、不确认身份（`identityAccepted:false`、`applied:0`）。

## 最终集成：精细基线轮廓复核（仅 `disambiguate:true`）

`src/core/photos/verify-selection-geometry.js` 是 Phase42 盒投影疑点的**保守否决器**，不是新的身份判定：
它只在当前基线模型的真实官方 DAT 三角面整机投影，于**所有已登记、已配准、可信的原始视角**上，在**已经给定的机位与固定取景**（`prepareContexts` 产出的 `baselineFrame` + `warpStep`）下，充分解释照片二值前景轮廓时才生效。绝不重搜相机、不拟合变换、不用任意更好分替换配准。

### 生效条件（全部满足才否决）

1. 至少 2 个独立方向组，且每一个可信视角都过残差门槛；
2. 每个视角的精细投影无缺 DAT、无不支持姿态、无栅格越界、无越界投影（`clippedViews === 0`）；
3. 残差同时满足三重保守上界：边界带比例 ≤ 0.30、较小前景比例 ≤ 0.02、绝对残差 ≤ 512 px；并新增空间约束：残差像素不得落在照片与精细掩膜的 1px 轮廓带之外（`maxOffBandResidualPixels = 0`），且至少 0.5 的残差像素须同时邻接两套掩膜各自的边界（`minDualBoundaryResidualRatio = 0.5`）；
4. 预算显式：视角数沿用 `maxContexts=64`、零件数 256、整机三角面 200000；任一超界即弃权。

任一条件不满足、缺证据或大模型预算不足时，返回 `available:false / explainsAllSilhouettes:false`，**保留原盒投影判断**并给出 `warnings[].code === 'fine-geometry-verification-unavailable'` 与通用原因码，不降低任何门槛。

### 否决后的输出

- `selection.selectedPartIds = []`、`selection.suspects = []`、`selection.ambiguities = []`；
- `selection.reasons = ['fine-baseline-explains-all-views']`；
- `selection.stats.geometryVeto = true`，`stats.fineGeometryVerification` 含紧凑计数（views / groups / passedViews / residualPixels / maxBoundaryRatio / maxForegroundRatio / triangles / clippedViews）；
- `warnings` 含 `'fine-geometry-silhouette-explained'`，`blocked` 含 `'fine-geometry-box-artifact'`；
- `identityAccepted:false`、`applied:0`，不宣称身份确认，不修改模型 / 照片 / 锁。

否决只针对由方盒近似造成的轮廓误差。真实误装（精细基线无法解释全部照片）一律保留原疑点与补拍线索；`slopeB` 线索与 `brickPlateAuto` 命中 `postB` 均保持不变。

## 已知限制

- 固定正交相机与二值轮廓：透视畸变、纯表面差异、同形件不可区分。
- 不在照片中重新拟合相机，也不做 3D 体积重建；收敛依赖已登记视角的可见性与归属。
- 污染区域（-2 / 弱可见 / 单候选）只知道部分邻居，因此永远不能靠它确认身份，只能提示补拍。
- 真实几何样本中共享底座常被 review 依赖锁保护，候选交集常含底座等非目标实例，因此正向收敛很少触发；这是保守弃权，不是漏检。可验证成功路径由隔离单测覆盖。
- 线索中的 `pixels` 是区域规模，不是任何实例的误差分数。
- 43B 的佐证评分只消耗纯 `photo-foreground-extra` 且独立于收敛方向的像素；Phase42 的混合 `evidence` 仍按原逻辑输出，未开 `disambiguate` 时输出完全不变。组内多帧去重取 max 会丢失同方向内的多次观测增量，这是防止重复视角抬分的保守设计。
- 43A 负责在自动模式传参并透传；43C 负责用线索规划补拍；本模块不调用 CLI、不规划拍摄动作。
- 精细基线复核是轮廓一致性检查而非身份判定：真实摄影中的透视、光照、掩膜误差或真实 DAT 凸点越界会让它保守弃权（保留旧疑点），不会降低阈值去追求命中。
- `verifySelectionGeometry` 的阈值只能收紧：`minIndependentGroups` 不得低于 2，任何非有限数值（NaN/Infinity）回退硬默认，内部缺口/局部突起即使残差总量很低也因缺少双侧量化边界特征而弃权。

## 验证

- `node --check src/core/photos/select-review-targets.js`
- `node --check src/core/photos/occlusion-attribution.js`
- `node --check test/phase43-occlusion.test.mjs`
- `node --test test/phase43-occlusion.test.mjs`（23 项：原 16 项 + 4 项 43B 最终集成 + 3 项空间约束/阈值防绕过反例，覆盖内部缺口、局部突起、minIndependentGroups 与 NaN 防绕过）
- `node --test test/phase42-auto-targets.test.mjs`（17 项旧选择回归）
