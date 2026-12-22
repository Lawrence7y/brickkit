# Phase 44：锁保留、跨底面自动证据与严格联合验证

> 版本提示（2026-12-17）：主工作区已合入 **44A v2、44B/C、44D v2 与 44E 严格联合修正版**。本页是当前算法、结果与边界的入口；Phase 43 旧七场景基线保留在 [phase43-verification.md](phase43-verification.md)，Phase 42 初版自适应上限保留在 [phase42-adaptive-search.md](phase42-adaptive-search.md)。旧 44A–C 中间结果与原 44E `0/8` 口径只作历史对照，不代替本页当前数据。

## 1. 当前状态与使用入口

### 职责边界

- **44A**：结构化锁来源与冻结父件兼容。只有纯 `snap-parent` 自动保护、直接父件及声明锚点不变、所有旧父端点仍被真实连接器扣合、不同 footprint 且真实新增父端点时，才允许 wider-footprint 例外；显式/人工锁、确认、观测锁、机构/模块/支撑/mount/subassemblyAnchor、字段冻结、未知或畸形来源、非父件、同 footprint、无新增接触等一律保持旧精确配对相等要求。锁定目标不试换。
- **44B/C**：自适应搜索有界化、物理等价去重、多目标选项/组合硬上限、`counts` 直读与 44C-05 计数修正；候选模块只增加 `counts` 统计累加，不改枚举与旧接口。
- **44D v2**：仅在自动三旗标、正预算且原同底面候选域被真实证明截断时，补充有界的**跨底面 silhouette 形状证据候选**。它不是通用自动目标识别，也不替代原同底面候选域；不扫描可穷尽的小族，不声称全目录。
- **44E 严格联合修正**：配准恒等候选、多疑点优先提升、精细证据逐像素全等的中性组规则；均为保守边界修正，不放宽阈值、不改写身份、不写回。

### 使用入口

- **手工限定域**：`review-part-hypotheses <model> --photos <photos.json> --dir <dir> --part-id <实例> --alternatives <件号,...> [--disambiguate]`。基准场景报告的 `mode.alternativesDisclosed` 仅是该基准场景报告的披露件号列表；真实 CLI `review-part-hypotheses` 对应字段 `stats.inputs.alternatives` 记录**每个实例的替代件数量**（实例→数量），不是 `mode.alternativesDisclosed` 的件号列表。这是限定域复核，不是自动目录识别；此路径不启用 44D 跨底面形状证据。
- **自动模式**：基础入口为 `review-part-hypotheses <model> --photos <photos.json> --dir <dir> --auto-targets`；开启 `--disambiguate` 即进入候选消歧与 44E 多疑点优先，**44E 多疑点优先不要求 `--adaptive`**。44D 跨底面形状证据另需 `--auto-targets --adaptive --disambiguate` 且 `maxTrials>0`、并由真实同底面最大轮次证明原目录域截断；未同时满足（例如仅 `--auto-targets`、缺 `--adaptive` 或 `--disambiguate`、`--max-trials 0`、显式 `alternatives`）不接收形状证据。
- **七场景合成基准**：`node tools/bench-retake-review.mjs quick` 或 `full`（`full` 为下文七场景口径；详细命令见第 6 节）。
- 独立的八场景自动域对照是另行隔离运行的已记录结果，**不是主仓库复跑命令**，不计入七场景基线或项目回归命令（见第 4 节）。

## 2. 算法调整与适用边界

### 44A：3039 完整真值位姿与锁保留

真实 `runPartReview` 会因多个 `snap.on=deck` 的零件把共享底座标为 protected/effectiveLocked。旧实现要求锁定父件的完整 matched-pair 列表精确相等：基线 2×1 `3004` 与 `deck` 有 2 个端点，而 2×2 真值 `3039` 在同位姿有 4 个真实父端点，因此正确 `at=[6,1,0] rot=0 up=+y snap={on:'deck',stud:24,receptor:0}` 被误杀，只留下错误旋转候选。当前规则要求：来源可由结构化 `lockSources` 证明为唯一 `snap-parent`（且 `locks` 中条目确实存在）、父件为目标的直接声明父件且父件/声明锚点不变、基线父端点全部保留、footprint 确实不同且真实新增父端点；任一条件不满足即退回完整配对精确相等。`['snap-parent', null]`、空数组、缺来源、无 provenance 的锁 Map、`row.baseline.locked=true` 叠加和 active fieldGuard 均 fail-closed；手工正例与全部严格反例见 `test/phase44-pose.test.mjs`。

### 44B/C：有界搜索、去重与三目标上限

- `adaptiveRounds(maxTrials)`：`<=2` 仅 `seed`；`<=8` 跑 `seed+families`；`<=16` 沿用初版三轮固定值；`>16` 的 `expanded` 使用 `maxPartNumbers=min(48,max(12,2*maxTrials))`、`maxOptionsPerTarget=min(48,max(18,maxTrials+6))`、`maxParentAnchors=12`、`maxPosesPerDesign=6`、`perKindCap=min(6,max(3,ceil(maxTrials/8)))`。
- `multiTargetOptionLimit`：单目标保留原 cap；2 目标 `min(cap,32)`；3 目标及以上 `min(cap,24)`。`adaptiveCombinationLimit`：2 目标 `max(maxTrials*16,1024)`；3 目标及以上 `max(maxTrials*8,512)`；超限走分层/迭代有界遍历，不物化完整笛卡尔积；多目标多轮的轮预算按约 35%/70%/100% 分配。完整的旧版对照与公式说明见 [phase42-adaptive-search.md](phase42-adaptive-search.md)。
- 去重：完整 change set 跨轮按稳定签名只评估一次；`optionPhysicalEquivalenceKey` 按世界空间 boxes/connectors/up/snot 归并同形别名与对称旋转，不按件号混同；`counts` 直接回传 `noOp/frozen/rawOptions/kept`，不再解析中文诊断消息。
- **44C-05**：`matchingOptionsFor` 对 `depInfo` 为空的子件同样应用 `isOptionCompatible`。父件变化使原子件基线 snap 失效时，不可能分支不得计入可落实现组合数；反例由旧 `comboTruncated=6` 修为 `comboTruncated=2`、`incompatibleChildBaseline=1`，由 `test/phase44-search.test.mjs` 11 项测试覆盖。
- 截断始终诚实：`candidate-options-truncated`、`candidate-families-truncated`、`candidate-combinations-truncated` 及 `omitted` 均保留；`truncated=true` 时不得产生唯一复核建议。44B/C 没有降低阈值或 `maxTrials` 来追求覆盖。

### 44D v2：门控跨底面形状证据（不是全目录搜索）

- **触发条件**：`autoMode && adaptive===true && disambiguateMode===true && maxTrials>0`，目标通过基本校验，且 `sameFootprintDomainState` 用真实 `candidatePartNumbers`（宽域）与 `adaptiveRounds(maxTrials)` **最大轮次**的覆盖数证明 `full > covered`。`maxTrials=0` 为 `zero-budget` 不触发；无法核验不触发；不运行求解器、不放大预算。
- **小族取舍**：同底面域可穷尽时（`full <= covered`）完全不扫描跨底面、不新增 `shapeEvidence` 字段，也不假称完整目录。例如 1×3 的 19/19、2×6 的 6/6、8×2 的 10/10 族不会触发；这是明确的覆盖取舍，早期可穷尽夹具上的跨底面条目不会因此被覆盖。
- **有界补充**：仅在触发目标的后续轮次（`roundIndex > 0`）把 `source='shape-evidence'` 的额外设计注入候选（最多 8 个设计；触发模块另有 4096 可选 def、64 shortlist、最多 6 个已披露候选的上限）；第一轮 `seed` 不注入，保持原同底面 options/combinations/evaluated 逐值不变。形状证据不折叠进 `alternatives`，不计入原同底面目录覆盖。
- **内部真实对象才生效**：review 只把带模块内部 Symbol、格式/版本和匹配 `maxTrials` 触发证明的原始对象交给 solver；JSON 往返后的展示副本、`null`/`[]`/错格式/错预算均被忽略。非自适应、显式 `alternatives`、`maxTrials=0` 不接收形状证据。
- **真实扣合与锁**：形状模块只做轮廓筛查与候选件号提议，不求解位姿、不检查/解除锁、不确认真值、不写回；候选仍必须经过真实 `snapPart`/连接器、碰撞、严格 validate/recompute 与 `locks`/fieldGuard。锁定目标、`field-search-empty` 与目标依赖仍按原规则跳过；`identityAccepted:false`、`applied:0` 恒定。
- **截断与多组**：形状模块只做有界召回，所有省略计数/警告披露；`shape-evidence-expansion-bounded` / 独立视角不足进入 `nonExhaustiveReasons` 与 `stats.truncated`，此时仍必弃权。独立视角组超过 32 时不裁剪，最多到共享 `prepareContexts` 的 64 组上限并发出 `shape-evidence-many-independent-groups`/`groupsOver32:true`；任一独立组回退即否决该候选。
- **实际结果**：`slopeAutoUnlocated` 在第 2 轮由真实 CLI 建议方向首次命中 `3298`（最终 truthRank=3、完整接口回放），但因 `truncated=true` 与方盒/精细几何不可分，最终仍 `ambiguous/bestId:null`；`brickPlateAuto` 保持同底面真值 `3004` rank1 但同样因截断不产生唯一建议。

### 44E 严格联合修正：配准、多疑点优先与精细中性组

- **配准恒等候选**：`registerViews` 只在原有 scale 搜索区间包含 `1` 时额外评估 `{scale:1,dx:0,dy:0,roll}`，且只有 IoU 严格提高（`> best.iou + 1e-9`）才采用；对所有调用 `registerViews` 的路径生效（不仅自动目标），不改配准阈值、不改 owner/投影语义、不新建相机模型。它是配准搜索中的一个小候选，不是对真实照片相机误差的证明。
- **多疑点优先规则**：仅在自动目标（`--auto-targets`）且 `disambiguate` 路径生效，**不要求 `--adaptive`**；精细几何核验没有一票否决全部轮廓（非 `explainsAllSilhouettes`）、核验覆盖全部可用视角、疑点多于 1，且当前首位没有任何非伪影的直接所有者独立组（`directNonArtifactGroups===0`）时，才检查是否存在**唯一**同时满足：非伪影直接所有者独立组 `>= minIndependentViews(2)`、包含 `photo-foreground-extra`、且独立视角覆盖数严格大于所有非伪影直接组 `<2` 的间接疑点的最大覆盖数的疑点；若有则把它提升到疑点排序首位后再走原 `pickReviewTargets`。原分值、各阈值、锁/字段过滤与单目标语义不变；缺 DAT、核验不完整、单视角噪声（<2 组）不触发提升，仍保守失败关闭。
- **精细逐像素全等中性组与门槛**：`DISAMBIGUATE_THRESHOLDS` 保持 `minIndependentGroups=2`、`minSupportGroups=2`、`minDiscriminativeGroups=2`、`minGroupDeltaMargin=8px`、`minTotalDeltaMargin=16px`。对每个其它候选，唯一胜者必须覆盖对方所有支持组，在至少 2 个独立组上逐组 delta 领先 `>=8px`，且总 delta 领先 `>=16px`。若对方在同一组也支持且领先不足 8px，通常否决；唯一例外是该组为**逐像素全等中性组**：必须是本次真实 `compareFinePartEvidence` 对象的同进程逐视角 warped mask 逐字节全等（WeakMap 私有等价类，伪造/JSON 拷贝不可读取）、同一 photoId/group、双方均为 `support`、未裁切、该组无 regression 且逐视角 delta 相等。中性组不否决，但**不计入区分票**；仍必须另有至少 2 个区分组达到 8px 组余量且总余量达到 16px。中性组不足、裁切、不可用、缺几何、精细截断或任何伪造数据均回退 `ambiguous`/`bestId:null`，不降门槛。

## 3. 当前七场景合成结果（44A–E）

入口：`node tools/bench-retake-review.mjs full`（7 场景，`available:true`；全部 `ok:true`、`exit:0`、`applied:0`、`identityAccepted:false`、输入字节前后一致）。下表是当前结果；手工场景是公开候选域的限定复核，自动场景无答案提示：

| 场景 | 模式 | 候选/评估与视角（前→后） | 真值完整回放 | 判定/补拍与结论 |
|---|---|---|---|---|
| `snotVsBrickManual` | 手工限定 `postA`，域 `3005,4070` | 7→7；独立组 1→3 | `H01=4070 [3,1,0]`，前后均 `matchesTruth`、poseDiff=0、接口误差=0；truth rank 1/1 | 2 轮 CLI 建议 `(45,35)→(45,0)`；`insufficient,bestId:null`→`review-candidate/H01`（ranking 与 disambiguation 均 true）；`firstReliableUniqueSuggestion=true`，无截断 |
| `slopeManual` | 手工限定 `postB`，域 `3004,3039,3023` | 3→3；独立组 1→3 | 真值 `H02=3039 at=[6,1,0] rot=0 up=+y snap={deck,24,0}`，poseDiff=0、接口误差=0；truth rank 1/1（补拍前后） | 2 轮 `(270,35)→(315,35)`；`insufficient,bestId:null`→`review-candidate/H02`；`firstReliableUniqueSuggestion=true`，`fineOnly=false`，无截断 |
| `dupShaControlManual` | 手工限定同上 + 重复 SHA/同向对照 | 3→3；独立组 1→2 | 真值 `H02=3039`，rank 1/1，poseDiff=0、接口误差=0 | 1 轮 `(270,35)`；`insufficient`→`review-candidate/H02`；两对照独立组 `2→2`、support `[2,0,0]→[2,0,0]`、maxSupport `2→2`、decision 不抬高、truthRank `1→1`、`applied:0`、输入不变；`duplicate-sha-control-inflated:0` |
| `brickPlateAuto` | 自动三旗标（无答案提示） | 24 候选/24 evaluated/24 ranked，`combinations=29`，`truncated=true`；独立组 8 | `H01=3004 [6,1,0]` matchesTruth，truth rank 1/1；但 ranking/disambiguation 均 `ambiguous,bestId:null` | 补拍 0（仅 `detail` 无实测角度）；无唯一建议，仍弃权；无写回 |
| `slopeAutoUnlocated` | 自动三旗标（无答案提示） | 24 候选/24 evaluated；before `combinations=31`、after 30；`truncated=true`；独立组 8→11 | before 真值不在榜；**第 2 轮**首次命中 `H09=3298 at=[6,1,0] rot=0 snap={deck,24,0}`，最终 rank 3/3，**完整回放 matchesTruth、poseDiff=0、接口误差=0、matchedPairs=4** | 真实 CLI 串行建议 `(315,35)→(135,0)→(225,35)`；after 仍 `ambiguous,bestId:null`、`firstReliableUniqueSuggestion=false`（`no-gain-kept` 保留）；截断不冒充唯一 |
| `correctBaselineAuto` | 自动三旗标，正确基线 | 0 候选/0 evaluated；`insufficient` | 无真值错配 | `selected:[]`，无补拍（`no-view-suggestion`），无误选、无写回 |
| `lockedManual` | 手工 `postB` 真实锁定 | 0 候选/0 evaluated；`insufficient` | 不试换 | `target-locked`，不生成候选、不补拍 |

- 当前 findings：`first-reliable-unique-suggestion:3`（`snotVsBrickManual`、`slopeManual`、`dupShaControlManual`），`ranking-also-unique-after-retake:3`，`truth-ranked-before:4`（上述三者加 `brickPlateAuto`），`truth-ranked-after:4`（上述三者加 `slopeAutoUnlocated`），`ranked-first-not-recommended:4`，`truncated-candidate-space:3`（`brickPlateAuto/before`、`slopeAutoUnlocated/before`、`slopeAutoUnlocated/after`），`no-gain-kept:1`（`slopeAutoUnlocated`），`lost-unique:0`、`fine-only-unique:0`、`false-positive-selection:0`、`false-positive-suggestion:0`、`input-bytes-changed:0`、`auto-applied-writeback:0`、`duplicate-sha-control-inflated:0`。
- **口径强调**：3 个获得首次唯一建议的场景全部是手工限定候选域，其中 `dupShaControlManual` 是重复 SHA/同向对照，三者都是合成场景，**不是 3 个独立实物验证**；本页七场景的自动模式没有新增唯一建议（`brickPlateAuto`/`slopeAutoUnlocated` 仍是截断弃权，`correctBaselineAuto`/`lockedManual` 保持零候选或零试换）；另行八场景对照的 6 个错件场景中有 2 个成功（`narrowPlateToBrick_1x3`→`3622`、`widePlateToBrick_2x6`→`2456`，见第 4 节），其余 4 个仍弃权。`3298` 的价值是“第 2 轮首次命中并完成完整位姿/接口回放”，不是唯一推荐。

## 4. 八场景独立自动域对照（另行隔离记录）

以下为另行隔离执行的固定 8 场景对照的**已记录结果**，用于检验 44D/44E 严格联合修正版相对 44A–C 基线的自动域变化；它不是主仓库复跑命令，不与上面七场景混算，也不作为主树全量测试结果。场景为 6 个错件场景 + 2 个对照：`narrowPlateToBrick_1x6`、`narrowPlateToBrick_1x3`、`widePlateToBrick_2x6`、`widePlateToBrick_2x3`、`narrowPlateToBrick_1x4`、`widePlateToBrick_2x4`，以及 `correctBaseline_1x3`（正确基线对照）与 `duplicateDirection_1x3`（重复方向/同向不同 SHA 对照）；共享 16×8 底板与合成 LDraw 投影，自动三旗标、`maxTrials=24`、`maxRetakes=3`，baseline 为 44A–C 臂、treatment 为 44D v2+44E 严格修正臂。

| 场景（footprint/全族数） | 选中目标（B/T） | 评估/覆盖/目录截断/truncated（B→T） | 真值 rank（B/T） | `disambiguation`（B→T） | 唯一成功（B/T） |
|---|---|---|---|---|---|
| `narrowPlateToBrick_1x6`（1x6/6） | postB/postB | 5/6/0/false → 5/6/0/false | 1/1 | ambiguous/ambiguous | false/false |
| **`narrowPlateToBrick_1x3`（1x3/15）** | railS→postB | 24/29/124/true → **11/12/0/false** | null→**1** | ambiguous→**review-candidate**（真值 `3622`，H01） | false/**true** |
| **`widePlateToBrick_2x6`（2x6/22）** | postB/postB | 16/17/0/false → 16/17/0/false | 1/1 | ambiguous→**review-candidate**（真值 `2456`，H01） | false/**true** |
| `widePlateToBrick_2x3`（2x3/25） | railS→postB | 24/29/124/true → 22/23/0/true | null/10 | ambiguous/ambiguous | false/false |
| `narrowPlateToBrick_1x4`（1x4/29） | postB/postB | 24/25/0/true → 24/25/0/true | 7/4 | ambiguous/ambiguous | false/false |
| `widePlateToBrick_2x4`（2x4/76） | postB/postB | 24/32/28/true → 24/31/28/true | 1/1 | ambiguous/ambiguous | false/false |
| `correctBaseline_1x3`（1x3/15，正确基线） | railS→`[]` | 24/29/124/true → **0/—/—/false** | null/null | ambiguous→**insufficient** | false/false |
| `duplicateDirection_1x3`（1x3/15，重复方向对照） | railS→`[]` | 24/29/124/true → **0/—/—/false** | null/null | ambiguous→**insufficient** | false/false |

- 汇总：`baselineUniqueSuccessCount=0`、`treatmentUniqueSuccessCount=2`（新增 `narrowPlateToBrick_1x3`、`widePlateToBrick_2x6`），`newlyExhaustiveScenarios=[narrowPlateToBrick_1x3, correctBaseline_1x3, duplicateDirection_1x3]`，总耗时 `195,141 ms`，`zeroWritebackAll=true`，全程 `allReplayedStrictValid=true`。
- **八个场景的完整结论**：6 个错件场景中仅 2 个在 treatment 得到正确唯一建议（`narrowPlateToBrick_1x3` 的 `3622`→`H01`，`widePlateToBrick_2x6` 的 `2456`→`H01`；均 `poseDiffCount=0`、`interfaceErrorCount=0`、`bestMatchesTruth=true`）；其余 4 个（`narrowPlateToBrick_1x6`、`widePlateToBrick_2x3`、`narrowPlateToBrick_1x4`、`widePlateToBrick_2x4`）在 treatment 仍 `ambiguous`/无唯一建议（其中 1x4、2x4 仍是截断，2x3 仍截断且 truthRank 10，1x6 虽无截断但方盒/精细不可分、truthRank 1 仍 `bestId:null`）。`correctBaseline_1x3` treatment 为 `selected:[]`、0 次试算、`insufficient`（`fine-baseline-explains-all-views`）；`duplicateDirection_1x3` treatment 也为 0 次试算、`insufficient`，两个重复/同向对照均未增票（`dupSha`/`sameDirDiffSha` 在 treatment 均 `insufficient`）；`duplicateDirection_1x3` 旧臂初始为 `[]`/0 次，补拍后误选 `railS` 并评估 24 次、`ambiguous`。
- **`negativeControlClean=false` 的解释**：该汇总是同时检查 **baseline 旧臂与 treatment 处理臂** 的 `evaluated===0`；`correctBaseline_1x3` 的旧臂曾误选 `railS` 并评估 24 次（旧臂问题），而 treatment 正确模型 `selected:[]`/0 次评估/`insufficient`，**不是 treatment 的误报**；同样 `duplicateDirection_1x3` treatment 为 0 次、旧臂曾评估 24 次。不得把该汇总值写成处理臂正确模型失败。
- **未隐去的边界**：44D 跨底面证据只在证明同底面截断时触发；`brickPlateAuto`（同底面真值）和 `slopeAutoUnlocated`（3298）在七场景仍因截断/不可分弃权；八场景只有 2 个正确唯一，不能外推自动域已普遍解决；44D 不是全目录搜索，也不替代 44E 的精细/疑点限制。

## 5. 历史口径（保留，不喧宾夺主）

- **Phase 43 旧七场景基线**：`snotVsBrickManual` 是当时唯一 `first-reliable-unique-suggestion`；`slopeManual`/`dupShaControlManual` 只有 2 个候选、3039 真值姿态缺失并均为 `keep`；`brickPlateAuto` 12 候选（截断），truthRank=1（榜首 `H01` 回放匹配真值）但 bestId=null、判定 `ambiguous`；只有 `slopeAutoUnlocated` 11 候选（截断）、truthRank=null。完整旧表、旧 findings 与旧口径保留在 [phase43-verification.md](phase43-verification.md)。
- **44A–C 中间口径（44D/44E 前）**：手工限定域 `slopeManual`/`dupShaControlManual`/`snotVsBrickManual` 已出现 3 个正例；自动域 `brickPlateAuto` 24 候选/`combinations=29`/截断仍 `ambiguous,bestId:null`，`slopeAutoUnlocated` 24 候选/截断、truth 不在榜（truthRank `null`）、无收益（独立组 8→11）。这正是 44A–C 阶段的口径，不能用它解释 44D v2 之后的 `3298` 命中。
- **原 44E 的 `0/8` 历史口径**：在 44D v2/44E 严格联合修正版之前，独立八场景对照（旧基线 vs 44B/C 处理臂）两臂均 `0/8` 唯一成功，旧处理臂在 `1x3`、`2x3`、正确基线 `correctBaseline_1x3` 等误选 `railS`。该记录是历史口径；当前 44D v2+44E 的 treatment 结果为第 4 节的 2/8，两者不可混写。旧自动域问题（目标选择 residual、box-fine 冲突、精细预算/裁切）仍在第 4 节和局限中如实保留，不宣称自动域普遍完成。

## 6. 验证入口、回归与局限

### 可复跑命令（主工作区）

```bash
# 语法（相关生产文件）
node --check src/core/photos/part-review.js
node --check src/core/photos/register-views.js
node --check src/core/photos/select-review-targets.js
node --check src/core/photos/verify-selection-geometry.js
node --check src/core/photos/fine-part-evidence.js
node --check src/core/photos/disambiguate-parts.js
node --check src/core/repair/part-hypotheses.js
node --check src/core/repair/part-hypotheses-candidates.js
node --check src/core/repair/part-hypotheses-evaluate.js
node --check src/core/repair/part-hypotheses-anchors.js
node --check src/core/repair/part-hypotheses-locks.js
node --check src/core/repair/part-hypotheses-shape-evidence.js
node --check src/core/repair/adaptive-part-search.js

# 七场景基准（可复跑）
node --test test/phase43-retake-bench.test.mjs
node tools/bench-retake-review.mjs quick
node tools/bench-retake-review.mjs full

# 项目内 44A–E 回归入口（按实际主工作区验收执行）
node --test --test-concurrency=2 \
  test/phase44-pose.test.mjs test/phase44-search.test.mjs \
  test/phase44-retake.test.mjs test/phase44-alignment.test.mjs \
  test/phase42-adaptive-search.test.mjs test/phase42-auto-targets.test.mjs
```

- 隔离联合集成副本的 16 文件回归为 **197/197 通过**（含 `test/phase44-retake.test.mjs` 10 项与 `test/phase44-search.test.mjs` 11 项、44C-05）；这是隔离集成验证记录，**不代表主工作区尚未完成的最终全量结果**，主工作区最终全量以另行验收为准。
- 独立八场景自动域结果是已记录的隔离对照，不在主仓库提供复跑命令，不写成项目测试/仓库命令。

### 已知局限

- 所有七场景与八场景都是合成 LDraw 三角面正交投影（224×224、固定基准取景框），不是实拍、不是盲测、不是独立实物；不能证明真实光照/纹理/透视/相机误差/人工掩膜或身份确认。`bench-retake-review` 和 44D/44E 测试只读、不写回，`applied:0`、`identityAccepted:false`。
- 44D v2 的跨底面形状证据是有界补充：只在自动三旗标、正预算和真实证明原同底面族截断时启用；同底面可穷尽的小族不扫描跨底面（例如 1×3/2×6/8×2 族），因此早期可穷尽夹具上的跨底面条目不会命中；shortlist/最多 6 条披露候选及所有省略均有限，形状证据可能漏掉短名单外的正确跨底面件；尺寸/边界近似（方盒 vs 精细三角面）也可能把正确件判为回退，不声称全目录。
- 自动域仍有限：七场景 `brickPlateAuto`/`slopeAutoUnlocated` 截断或不可分而 `ambiguous,bestId:null`，其中 `slopeAutoUnlocated` 只在第 2 轮命中 `3298`、最终 rank 3（非唯一）；八场景 treatment 仅 `2/8` 正确唯一，四个错件场景仍弃权。不能把 `truthRank`、候选命中或覆盖率提升写成唯一推荐。
- 44E 的配准恒等候选只在 scale 区间包含 1 且 IoU 严格更高时采用；多疑点优先只在自动目标且 `disambiguate` 路径（不要求 `--adaptive`）、核验覆盖全视角且唯一疑点满足直接非伪影组≥2/邻接缺失/覆盖更广时生效，锁/字段规则不变；中性组仅限真实同进程精细结果的逐像素全等 warped mask，JSON/伪造/裁切/缺失/不可用均回退，且仍必须满足 2 组×8px 与总 16px 门槛。未改评分、阈值、原基准、原测试、真实照片、正式留出或账本。
- 文档仅说明现状；旧 Phase 43 数据与 44A–C/原 44E `0/8` 历史保留于对应链接和本页第 5 节，不删除历史。
