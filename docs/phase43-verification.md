# 43E：补拍前后收益独立对照实验

> **版本提示**：本页记录 Phase 43 期末的旧七场景基线，不代表 2026-12-17 Phase 44A–E（含 44D v2 与 44E 严格联合修正版）合入后的当前主工作区输出。Phase 44 后 `slopeManual`/`dupShaControlManual` 的 3039 正确完整位姿、`brickPlateAuto`/`slopeAutoUnlocated` 的自动域覆盖与截断，以及 `test/phase43-retake-bench.test.mjs` 的严格断言均已更新；旧数字仅保留作历史对照，不删除。当前结果、锁来源收紧、44C-05、44D v2 门控跨底面证据与 44E 严格联合修正的边界见 [phase44-verification.md](phase44-verification.md)。

本页记录 `review-part-hypotheses --disambiguate` 的真实 CLI 补拍前后对照。实验只涉及 `tools/bench-retake-review.mjs`、`test/phase43-retake-bench.test.mjs` 和本页；不修改生产模块、原有测试、未提交的 Phase40–42/43A–C 文件、用户文件、真实锁、照片、正式留出与账本。运行过程不联网、不装依赖、不构建 `dist`、不提交。

## 可复现命令

```bash
node --check tools/bench-retake-review.mjs
node --check test/phase43-retake-bench.test.mjs
node --test test/phase43-retake-bench.test.mjs
node tools/bench-retake-review.mjs quick   # stdout 为单行紧凑 JSON
node tools/bench-retake-review.mjs full    # 完整七场景实验
```

`runExperiment({ suite: 'full' | 'quick' })` 是唯一命名导出；`quick`/`full` 之外的值抛错。测试只在进程启动时执行一次 `quick`，所有断言共享同一份报告，不重复跑完整基准。模型、照片、掩膜和清单只在 `os.tmpdir()` 新建的独立目录中生成，并在 `finally` 无条件清理。stdout 是键排序后的单行 JSON，不含绝对路径、临时目录名、原始帧或二进制缓冲。

## 实验设置

- 模型：生产 `createBuilder` 构建 5 件非对称整机（3035 底板 + `railW`/`railS` 两个静止地标 + `postA`/`postB` 两个候选位）。真值与错误模型均按 `STRICT_OPTS` 校验通过；真值由“把错误模型的候选件号改为正确件号后 `recompute`”得到，和 CLI 回放候选的方式一致。
- 照片：真值照片与前景掩膜由**正确模型的真实 LDraw 三角面**（`createFineGeometryProvider` + `rasterizeFineView`）在基线 `createBaselineProjectionFrame` 同一取景框上解析正交投影生成；登记 owners 来自同一基线框的方盒投影。`photos[].sha256` 与 `foregroundMask.photoSha256`/`sha256` 双绑定，分辨率 224×224。
- 真值隔离：投影只吃几何与声明机位；不调用生产判定、不注入答案、不按候选得分挑角度。
- 手工域：`--part-id <实例> --alternatives <件号列表>`，候选域在报告 `mode.alternativesDisclosed` 中明确披露；这是**限定域复核**，不是自动目录识别。
- 自动域：只用 `--auto-targets --adaptive --disambiguate`，**不传** `--part-id`、`--alternatives` 或任何目标/答案。
- 补拍规则：每一轮只取上一轮真实 CLI 输出中第一个 `kind:'view'` 且方位/俯仰有限的建议；已知近向（球面 ≤20°）的建议被排除；只有 `detail`（角度 `null`）时记为不可自动拍并保留弃权，绝不伪造角度。原照片文件与清单行逐字节保留；每次最多 3 轮严格串行补拍。
- 独立核对：把每个 CLI 候选的全部变更回放到基线克隆，按 `recompute` + `STRICT_OPTS validate` 与生产 `partConnectors`/`connectorPairMatches` 重新计算**所有实例的件号、位姿和接触端点**。候选身份记录实例、件号、`at/up/rot/snot/snap`、接触对数量与接口误差数；`H01` 只作为当轮候选 ID，不作为名次。不可回放、截断、缺模块、`exit≠0`、零候选一律不算成功。

## 共享局限（必须随结果一起读）

合成真值与评分渲染器共用同一套 LDraw 三角面/正交投影实现：照片掩膜来自真值的精细三角面，而 CLI 的方盒排名/登记与精细证据都在同一基线取景框上比对。这能验证本地几何与消歧管线，但**不是实拍**，不能证明真实光照、纹理、透视、相机误差或人工掩膜误差下的识别效果，也不确认零件身份。

## 口径修订（相对初版日志）

初版日志把 `beforeRank/afterRank` 写成 `H01` 等候选 ID，容易被误读成数字名次；同时把“补拍后仍为 null 的 after”与“补拍前有唯一建议”组合成 `lostUnique`。现在报告改为：

- `rankingTopId/Rank/MatchesTruth` 取 `ranking.ranked[0]` 对应的整体回放；`disambiguationTopId/Rank/MatchesTruth` 取 `dis.ranked` 中 `rank===1` 的候选及其整体回放。榜首名次来自各自榜单，不取候选 ID，也不取 dis 行的 `baseRank`（box 名次）。
- `rankingBestId/Rank/MatchesTruth` 与 `disambiguationBestId/Rank/MatchesTruth` 单独记录 CLI 真正给出的唯一建议；Top 与 Best 分开，排第一不代表被推荐。
- `rankingTruthRank`/`disambiguationTruthRank` 分别记录两张榜单里回放匹配真值的数字名次（无匹配为 `null`）；`truthRank`/`beforeTruthRank`/`afterTruthRank` 保留为 ranking 口径。
- 只有 `retakePerformed:true` 才计算 `firstReliableUniqueSuggestion`、`lostUniqueSuggestion` 和 `fineOnlyGain`；未补拍时这些字段为 `null`，`after` 也为 `null`，不报告收益或损失。
- “成功”要求 `decision='review-candidate'`、真实 `bestId` 的整体回放匹配真值、搜索未截断且安全门槛干净；不因榜首匹配、`selection.selected` 等于预期实例，或 exit0 就判成功。
- `rankingAlsoUniqueAfter` 与 `fineOnlyResolvedTieAfter` 分开记录。补拍后原 ranking 也已唯一时，不算“只有精细消歧才解决并列”。本轮唯一正例属于前者。

### 榜首不是推荐：真实反例

- `brickPlateAuto/before`：`rankingTopId=disambiguationTopId=H01`，两榜均为第 1 名且整体回放 `matchesTruth:true`；但 `rankingBestId=disambiguationBestId=null`，判定分别为 `ambiguous`，候选空间截断，不能当作唯一建议。
- `snotVsBrickManual/before`：同样两榜第 1 名 `H01` 回放匹配真值，但两类 `bestId` 都是 `null`，判定为 `insufficient`，独立视角不足；补拍后才出现可靠唯一建议。

这两条是报告里的 `ranked-first-not-recommended:2`，用于防止把排名第一误算成收益或错误推荐。

正确基线场景没有删除。初版日志曾记录 6 个候选和静止地标 `railS` 的虚假疑点（`false-positive-selection:2`）；当前运行得到 0 个候选、`insufficient`、无误选，`false-positive-selection:0`。测试不把误报或固定候选数写成必须发生，而是按实际阶段计算误报 finding；当前真实结果如实记为 0。

## 全量实测（`node tools/bench-retake-review.mjs full`）——Phase 43 历史基线

> 以下为 Phase 43 期末旧数据；当前 Phase 44A–E 合入后的七场景结果见 [phase44-verification.md](phase44-verification.md)。

`available:true`，7 个场景的 CLI 全部 `ok:true`、`exit:0`、`applied:0`、`identityAccepted:false`；所有 CLI 运行的输入文件字节摘要前后一致，没有实际写回。

| 场景 | 模式 / 候选域 | 补拍方向与轮数 | 候选数（前→后） | 独立视角组（前→后） | 真值名次 ranking/dis（前→后） | 榜首 topId（前→后） | ranking / disambiguation（前→后） | 结论 |
|---|---|---|---:|---:|---:|---|---|---|
| `snotVsBrickManual` | 手工 `postA`，域 `3005,4070` | 2 轮：`(45,35)`、`(45,0)`，均来自上一轮 CLI | 7 → 7 | 1 → 3 | `1/1` → `1/1` | `H01` → `H01` | `insufficient`/`insufficient` → `review-candidate`/`review-candidate` | 真值候选两榜均第 1 名，补拍后两类 bestId 才给出 `H01` |
| `brickPlateAuto` | 自动整机，无答案提示 | 0（仅 `detail`，无实测角度） | 12 → — | 8 → — | `1/1` → — | `H01` → — | `ambiguous`/`ambiguous` → — | 定位到 `postB`，真值两榜第 1 名但两类 bestId 为 null、候选空间截断，保留弃权 |
| `slopeAutoUnlocated` | 自动整机 | 3 轮：`(45,0)`、`(225,0)`、`(135,0)` | 11 → 11 | 8 → 11 | `null/null` → `null/null` | `H03` → `H03` | `ambiguous`/`ambiguous` → `ambiguous`/`ambiguous` | 无收益，真值整体候选未进入排名 |
| `correctBaselineAuto` | 自动整机，正确基线 | 0 | 0 → — | `null` → — | `null/null` → — | `null` → — | `insufficient`/`insufficient` → — | 无误真值、无候选、无误选、无写回 |
| `lockedManual` | 手工 `postB`，真实锁定 | 0 | 0 → — | 1 → — | `null/null` → — | `null` → — | `insufficient`/`insufficient` → — | 锁定目标不试换、不补拍 |
| `slopeManual` | 手工 `postB`，域 `3004,3039,3023` | 1 轮：`(270,35)` | 2 → 2 | 1 → 2 | `null/null` → `null/null` | `H02` → `H02` | `insufficient`/`insufficient` → `keep`/`keep` | 两候选均回退；`H02` 是 3039，从第 1 名到第 2 名，`H01` 是 3023 |
| `dupShaControlManual` | 同上 + 重复 SHA / 同向对照 | 1 轮：`(270,35)`；另跑两个影像对照 | 2 → 2 | 1 → 2 | `null/null` → `null/null` | `H02` → `H01` | `insufficient`/`insufficient` → `keep`/`keep` | 对照不抬高独立组、支持票或判定 |

汇总 finding：`first-reliable-unique-suggestion:1`（仅 `snotVsBrickManual`），`ranking-also-unique-after-retake:1`，`fine-only-unique-suggestion:0`，`lost-unique-suggestion:0`，`truth-ranked-before:2`，`truth-ranked-after:1`，`retake-from-cli-suggestion:4`，`suggestion-near-known-direction:0`，`detail-or-no-view-stop:5`，`false-positive-selection:0`，`false-positive-suggestion:0`，`ranked-first-not-recommended:2`（`brickPlateAuto/before`、`snotVsBrickManual/before`），`truncated-candidate-space:3`，`input-bytes-changed:0`，`auto-applied-writeback:0`，`no-gain-kept:3`，`duplicate-sha-control-inflated:0`。

### 4070 正例细节

`postA` 真值是 1×1 侧凸点砖 `4070`，错误基线是 1×1 方砖 `3005`；披露候选域只含这两个件号，CLI 仍生成 7 个候选（侧凸点砖 4 个朝向、方砖 3 个朝向），错件与干扰项同时在榜。补拍前 `disambiguation.decision=insufficient`、独立组=1、`usedFine:false`；两榜第 1 名 `H01` 的整体回放匹配真值，但 `rankingBestId` 与 `disambiguationBestId` 都是 `null`，所以这不是唯一建议。

第 1 轮补拍 CLI 建议 `(az=45, el=35)` 后独立组=2，仍为 `ambiguous`；第 2 轮使用上一轮新建议 `(az=45, el=0)` 后独立组=3，`ranking.decision=review-candidate`、`disambiguation.decision=review-candidate`、`bestId=H01`、`usedFine:true`、`delta=177`、`support=3`、`regress=0`，同形方砖候选 `H05/H06/H07` 均为 `support=0/delta=0`。整体回放确认 `H01` 对真值位姿与接触端点零差异、`physicalGain≥1`，报告保持 `applied:0`、`identityAccepted:false`。

这里 `H01` 在第 1 轮就是榜首，但当时判定仍是 `insufficient`；第 2 轮原 ranking 与精细消歧都给出同一唯一候选。因此报告记为 `rankingAlsoUniqueAfter:true`、`fineOnlyResolvedTieAfter:false`，不把该收益归因于“只有精细排序解决并列”。

### 重复 SHA 与同向不同 SHA 对照

`dupShaControlManual` 保留原有前视重复 SHA 样本，并在补拍后追加两个独立对照，均由同一个真实 CLI 重新运行：

1. `duplicateSha`：复制 `front` 的逐字节照片与掩膜，声明方向保持 `(0,0)`，SHA 与源图相同。运行后独立组仍为 2，支持票仍为 `[0,0]`，判定仍为 `keep`。
2. `sameDirectionDifferentSha`：声明方向仍为 `(0,0)`，复制掩膜和全部几何像素，只改变掩膜外的 42,412 个背景像素，SHA 与源图不同。运行后独立组仍为 2，支持票仍为 `[0,0]`，判定仍为 `keep`。

两个对照都校验 `foregroundMask.photoSha256 === photos[].sha256`、掩膜字节不变、原图字节不变、`applied:0`、`identityAccepted:false`；因此没有把重复帧、背景噪声或同向影像当成新增独立视角。

### `slopeManual` 的正确件号是否进入物理候选

正确件号 `3039` **确实进入了物理候选，且补拍前后都是 `H02`**：补拍前 `H02` 位列第 1，补拍后同一物理候选 `H02` 位列第 2；补拍后第 1 名 `H01` 是 `3023`。`H01/H02` 是各轮内部编号，不跨轮认身份，判断依据是件号、位姿与接口回放。`H02` 的姿态是 `at=[6,1,-1]`、`rot=90`、`snap.rot=90`，而真值姿态是 `at=[6,1,0]`、`rot=0`、`snap` 无 `rot`；所有完整候选回放仍显示位姿差异和 2 个接口误差，因此 `truthRank=null`，`decision=keep`。未覆盖的是**正确位姿**，不是正确件号。候选由登记与可用接口求解，不按真值注入姿态；当前前视输入与 CLI 建议的补拍方向都没有让该正确位姿进入候选集，所以不能把件号出现当作命中。

## 无收益与失败环节

- `brickPlateAuto` 的 `truncated:true` 来自物理候选空间截断；`slopeAutoUnlocated` 前后也均为截断。没有把 exit0、缺模块、零候选或截断当成功。
- `slopeManual`、`dupShaControlManual` 的补拍只把独立组 1→2，两个候选都记为回退（`keep`），`bestId:null`；没有伪造唯一建议。
- 正例若不存在会写 `first-reliable-unique-suggestion:0` 并把卡点保留在上述场景里；本轮实际找到一个正例，无需伪造。
- 没有改生产阈值；精细候选预算仍来自 CLI 自己报告的值，缺模块/截断时如实弃权。

## 独立实物验证的边界

只读核对已获准开发集灯笼模型 `examples/lantern.reconstructed.v10.brick.json` 与现成照片 `examples/lantern.photos.gt.json`（目录 `examples/lantern-photos-gt`）：模型 SHA-256 `664c520f…2841`，照片清单 SHA-256 `1de1b6e5…2fa2d`，4 张照片字节摘要逐项记录；`--auto-targets --disambiguate --max-trials 4 --max-retakes 2` 返回 `exit:0`、`ok:true`、`selected:[]`、`rankingDecision:insufficient`、`disambiguationDecision:insufficient`、`retakes:0`（`all-suspects-locked`）、`applied:0`、`identityAccepted:false`，前后文件字节一致。**这不是新增独立实物验证**：不实拍、不改锁、不碰用户目录或正式留出、不构造实测真值。没有新的独立实物证据，结论仅限本地合成管线。

## CLI 与模块接口证据

只读记录：`src/core/photos/disambiguate-parts.js`、`plan-disambiguation-retakes.js`、`select-review-targets.js` 均存在；`review-part-hypotheses --help --pretty` 返回 0 且含 `--disambiguate`/`--auto-targets`/`--adaptive`。本实验不改这些模块；接口变化时以本页结果重新复测。
