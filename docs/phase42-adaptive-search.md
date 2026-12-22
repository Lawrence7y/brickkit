# Phase 42 C — 按预算自适应的零件候选搜索

> **版本提示（Phase 44A–E 后）**：本页保留 Phase 42 C 原始算法与当时固定上限/对照数字。Phase 44B/C 已扩展高预算 `expanded` 上限、加入物理等价去重、多目标选项/组合硬上限、`counts` 直读与 44C-05 计数修正；44D v2 的门控跨底面形状证据、44E 的配准/多疑点/中性组修正见新页。下方旧表与旧数字标注为当时口径，**不是当前行为**。当前公式、44C-05 反例、实测结果与自动域边界见 [phase44-verification.md](phase44-verification.md)。

`solvePartHypotheses(model, catalog, options)` 新增可选 `options.adaptive === true`。未启用时与原 Phase 41 B 完全兼容（输出、排序、统计逐字节不变）；启用后在**同一真实物理解算器**之上把枚举空间按预算分轮展开，不改变返回协议，不确认身份，不写回模型/照片/锁。

## 用法

```js
const result = solvePartHypotheses(model, catalog, {
  partIds: ['a'],
  review,                 // 新鲜复核对象，必需
  alternatives: { a: ['3023', '11458'] }, // 可选显式候选
  maxTrials: 24,          // 0..100，硬预算
  adaptive: true,
});
// result.hypotheses / errors / warnings / blocked / stats 仍为原协议
// result.stats.adaptive 为本阶段新增的精简摘要
// result.applied === 0、result.identityAccepted === false 恒定
```

CLI 的 `--adaptive` 由 42A 接入；本模块只提供求解器开关。

## 解决的问题

Phase 41 B 的枚举常量固定：同底面最多 8 个件号、每目标最多 12 个选项、10 个父锚点、每设计 4 个位姿。预算大时无法用满这些上限之外的合法设计，预算小时又可能把预算花在同一设计的位姿变体上。

自适应模式按固定、有上限的轮次展开（下表为 Phase 42 C 旧版固定口径；`maxTrials <= 16` 仍沿用这些固定值）：

| 轮次 | 件号上限 | 每目标选项 | 父锚点 | 每设计位姿 | 目的 |
| --- | --- | --- | --- | --- | --- |
| `seed` | 4 | 6 | 4 | 2 | 先覆盖不同真实 `kind` 的几何族与显式候选的同位同锚方案 |
| `families` | 8 | 12 | 10 | 4 | 与 Phase 41 B 常量一致，补齐常规搜索空间 |
| `expanded` | 12 | 18 | 12 | 6 | 预算未用尽时在硬上限内继续扩搜 |

轮次数由预算决定：`maxTrials <= 2` 只跑 `seed`，`<= 8` 跑前两轮，`<= 16` 三轮沿用上表固定值。**Phase 44B/C 起**，`maxTrials > 16` 的 `expanded` 改为有界公式：`maxPartNumbers = min(48, max(12, 2*maxTrials))`、`maxOptionsPerTarget = min(48, max(18, maxTrials+6))`、`maxParentAnchors=12`、`maxPosesPerDesign=6`、`perKindCap = min(6, max(3, ceil(maxTrials/8)))`；并增加 `multiTargetOptionLimit`（2 目标 `min(cap,32)`、3+ 目标 `min(cap,24)`）、`adaptiveCombinationLimit`（2 目标 `max(maxTrials*16,1024)`、3+ 目标 `max(maxTrials*8,512)`）；超组合上限时诚实截断而非全量笛卡尔积。去重、轮预算、`counts` 与 44C-05 修正见 [phase44-verification.md](phase44-verification.md)。

## 关键不变量

- 真实 snap、连接器、碰撞、seam/motion、`strictAssembly`、装配重算、冻结端点、用户事实锁与新鲜 review 锁全部沿用 Phase 41 B，绝不绕过。
- 每个完整 change set 跨轮只评估一次（按稳定签名去重）；重试不会重复计费。`stats.evaluated <= maxTrials`（0..100）。预算只在遇到**真正新的唯一分支**时停止；重复出现的旧分支先跳过，不计预算也不误报剩余。
- `stats.combinations` 与 `stats.adaptive.remainingCombinations` 按跨轮唯一分支并集计算，不用每轮上限或最大轮数量代替并集。精确耗尽 3 个唯一分支时 `remainingCombinations=0`、`truncated=false`；真实 3/4 时才为 1 且 `truncated=true`。
- 每轮的候选/目录配额剪枝只作为该轮日志与临时排除键；若后续轮已覆盖同一分支，最终 `blocked`、`stats.candidatesTruncated` 与 `nonExhaustiveReasons` 不再把它算成剩余限制。未解决的目录上限按真实目录件号集合与最终覆盖差集计算（按目标独立），不把三轮 98+94+90 累加成 282，也不退化成只计 1 个原因种类。
- 显式同锚/同位候选、不同几何族代表优先；其余候选保持公平轮转顺序。硬约束不合（几何不支持、no-op、冻结父件锚点不符、位移越界）在配额前筛除。
- 目录截断与预算耗尽都如实反映在 `stats.truncated`，并由 `review-part-hypotheses` 原样传给 41A 排名；截断时 41A 不会给出唯一复核候选。预算不足/0 或 field-guard 中止时，所有已见目录排除仍视为未解决，守卫不会因某轮候选少而被清零。
- 只读、同步、确定性：不联网、不加依赖、不构建、不提交、不改输入。

## `stats.adaptive`

```json
{
  "enabled": true,
  "rounds": [
    { "round": "seed", "limits": { "maxPartNumbers": 4, "maxOptionsPerTarget": 6, "maxParentAnchors": 4, "maxPosesPerDesign": 2 },
      "optionsGenerated": 6, "combinations": 5, "unseenCombinations": 5, "evaluated": 5, "feasible": 5, "rejected": 0, "skipped": 0, "unresolvedExclusions": 0, "budgetLeft": 19 }
  ],
  "partNumbersCovered": 7,
  "prefiltered": { "noOp": 0, "frozen": 0 },
  "remainingCombinations": 0,
  "stopReason": "exhausted",
  "exhaustive": false,
  "nonExhaustiveReasons": ["candidate-families-truncated", "candidate-options-truncated"],
  "limits": [ { "name": "seed", "...": "..." } ]
}
```

`stopReason` 取 `exhausted` / `budget-exhausted` / `trial-budget-zero` / `hard-cap` / `field-guard-bailed`。`nonExhaustiveReasons` 明确列出为何**不能**宣称唯一或穷尽；`exhaustive` 仅当该列表为空时为真。每轮 `unseenCombinations` 只表示该轮首次出现的唯一分支数；`unresolvedExclusions` 只表示该轮仍被配额排除的稳定键数量，不能直接相加成全局限制。

## 测试

```bash
node --check src/core/repair/part-hypotheses.js
node --check src/core/repair/part-hypotheses-candidates.js
node --check src/core/repair/adaptive-part-search.js
node --check test/phase42-adaptive-search.test.mjs
node --test test/phase42-adaptive-search.test.mjs
node --test test/phase41-part-hypotheses.test.mjs
node --test test/phase41-recovery.test.mjs
```

`test/phase42-adaptive-search.test.mjs` 使用生产合并目录、`createBuilder` 与生产 `runPartReview` 夹具，覆盖：

- 未启用逐字节兼容、启用后协议不变；
- 同一真实预算下固定搜索遗漏、自适应找到额外合法件号 `11458` 并严格回放通过；
- 显式窄域安全穷尽、超预算如实弃权且截断标记透传 41A；
- 0 预算、显式多件号顺序、锁与冻结端点、确定性、输入不变、无 no-op、重复候选去重与固定轮次上限。

## 对照数字（Phase 42 C 当时本地结果；历史口径，Phase 44 见新页）

| 场景 | 未启用 | 启用 |
| --- | --- | --- |
| `builderFixture` 自动目录，`maxTrials=16`，生产 review | `evaluated=7`，`truncated=true`，无 `11458` | `evaluated=11`，`truncated=true`，找到 `11458` 的合法刚性回放候选 |
| 同一夹具显式 `3023,11211,11458`，`maxTrials=24` | `evaluated=3=combinations`，`truncated=false` | `evaluated=3=combinations`，`truncated=false`，`stopReason=exhausted` |
| 同一夹具自动目录，`maxTrials=3` | `evaluated=3`，`truncated=true` | `evaluated=3`，`truncated=true`，`stopReason=budget-exhausted`，41A 收到 `truncated=true` |

### 返修前后（同一 `builderFixture` + 生产 review）

| 场景 | 返修前（启用自适应） | 返修后（启用自适应） |
| --- | --- | --- |
| 显式 `3023,11211,11458`，`maxTrials=3` | `evaluated=3`、`combinations=3`、`remaining=3`、`truncated=true`、`stopReason=budget-exhausted` | `evaluated=3=combinations`、`remaining=0`、`truncated=false`、`stopReason=exhausted` |
| 显式六项 `3023,11211,11458,2877,30136,98283`，`maxTrials=6/16/24` | `evaluated=6=combinations`、`remaining=0`，但 `truncated=true`、`candidatesTruncated=1`、`exhaustive=false`（首轮 5/6 配额被当成最终限制） | 三个预算均为 `truncated=false`、`candidatesTruncated=0`、`exhaustive=true`、`nonExhaustiveReasons=[]`，六项均严格回放通过 |
| 自动目录，`maxTrials=16` | `candidatesTruncated=282`（98+94+90 累加，目录族实际 102） | `candidatesTruncated=90`（真实目录 102 件号，三轮最终覆盖 12 个，`catalogCoverage=[{full:102,covered:12,omitted:90}]`），`remaining=0`，`stopReason=hard-cap`，仍 `truncated=true`；最终 `blocked` 保留 `candidate-families-truncated` 且 `omitted:90`、`partId:'a'`，冻结/错误姿态等非截断诊断不丢 |
| 自动目录，`maxTrials=0/1/2` | 易把截断清零或误报剩余 | `remaining=4/3/2`、`candidatesTruncated=98`、`stopReason=trial-budget-zero/budget-exhausted`、`truncated=true`，保护与唯一性门禁不变 |
| 双目标自动目录 `lower+upper`，`maxTrials=16` | 同类截断只算 1，多目标混淆 | `catalogCoverage` 两实例分别 `76/12/64`（full/covered/omitted），`candidatesTruncated=128`（64+64），`blocked` 两条均含实例 id 与真实 `omitted` |

## 限制

- 自适应改变的是**候选排序与有限展开**，不是新的身份证据；物理可行、排名靠前或补拍建议都不等于确认真值。
- `expanded` 仍是有限硬上限；目录族极大时仍会如实报告 `candidate-families-truncated` / `candidate-options-truncated`。
- 多目标笛卡尔积仍受每目标选项上限与总试算预算约束；联合可行分支可能排在预算之后，此时必须弃权而不是猜测。
- 视觉排名、现场证据与正式盲测/账本均未改动；本阶段不碰真实数据、锁或 `out/`。
