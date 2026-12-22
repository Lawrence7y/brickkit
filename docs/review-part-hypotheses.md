# Phase 41 D / 42 A / 43 A — 零件候选复核 CLI（含 `--auto-targets` 与 `--disambiguate`）

`review-part-hypotheses` 把零件候选求解、同现场视觉排名与补拍规划接到现有 CLI。它只生成人工复核草稿：不确认零件身份，不写回模型/照片/锁，不把建议当成模型验收或实物验收。

> 版本提示：Phase 44A–E 已合入（锁来源收紧、有界搜索/去重/44C-05、44D v2 门控跨底面形状证据、44E 配准/多疑点/逐像素中性组）；CLI 参数、退出码与原协议不变。当前自动域适用边界、结果与历史口径见 [phase44-verification.md](phase44-verification.md)。

入口有两种，互斥：

- 手工目标：`--part-id p1[,p2,p3]`（可配单目标 `--alternatives`），默认路径与旧版输出/退出码完全一致。
- 自动目标：`--auto-targets`，不指定实例和替代件，先对全模型做有界轮廓几何归因，再把最可疑的 **1 个** 实例交给原物理/排名/补拍流程。

## 命令

```bash
node cli/brickkit.mjs review-part-hypotheses <model.brick.json> \
  --photos <photos.json> \
  --dir <本地原图目录> \
  (--part-id p1[,p2,p3] | --auto-targets) \
  [--alternatives 3001,3020] \
  [--max-trials 24] \
  [--max-retakes 3] \
  [--adaptive] \
  [--fine-geometry] \
  [--disambiguate] \
  [--mask-dir <掩膜目录>] \
  [--parts-dir <零件库目录>] \
  [--observations <obs.json>] \
  [--regions <regions.json>] \
  [--field-constraints <JSON 或 sidecar.json>] \
  [--pretty]
```

- `--auto-targets`：布尔开关；与 `--part-id` 和 `--alternatives` 互斥（同时给出时 exit 2）。原“什么都不给”的调用仍然 exit 2。
- `--adaptive`：布尔开关；调用原 `solvePartHypotheses` 时多传 `adaptive: true`（42C 独占求解器），搜索统计透传在 `physical.stats.adaptive`。
- `--fine-geometry`：布尔开关；额外动态加载 `../photos/fine-part-evidence.js` 的同步 `compareFinePartEvidence(model, catalog, contexts, solved.hypotheses, { maxCandidates })`（`maxCandidates` 默认 8，仅小模型且双开关时按候选数在 8..16 扩展，见下），结果只读放在 `report.fineGeometry`。
- `--disambiguate`：显式布尔开关（也可 API `options.disambiguate === true`）；隐含 `fineGeometry:true` 但**不隐含** `adaptive`，手工与自动目标都适用。开启时原 `ranking`、`fineGeometry` 保持各自原始口径不变，另增 `report.disambiguation`：只在原方盒并列/不可分/证据不足时用已核验固定相机精细证据收窄参考排序；精细缺失、截断、缺几何、裁切、回退/冲突、重复方向或单方向时保守回退并写明原因；不确认身份、不写回。未开启时（包括只开 `--fine-geometry`）报告字段、阈值、排名与既有测试完全不变。

查看完整参数说明：

```bash
node cli/brickkit.mjs review-part-hypotheses --help --pretty
node cli/brickkit.mjs --help | grep review-part-hypotheses
```

仓库自带可运行例子（v10 灯笼模型的 88 个实例均为 `status:confirmed`，p001 会被锁住；这个例子只证明锁定、弃权与阶段诊断链路生效，**不会给出正向零件身份结果**）：

```bash
node cli/brickkit.mjs review-part-hypotheses \
  examples/lantern.reconstructed.v10.brick.json \
  --photos examples/lantern.photos.gt.json \
  --dir examples/lantern-photos-gt \
  --part-id p001 --max-trials 24 --pretty
```

预期要点：4 张整机原图完成登记，`physical.blocked` 含 `target-locked`，`physical.stats.evaluated === 0`，`ranking.decision === "insufficient"`、`ranking.reasons === ["no-hypotheses"]`，`retakes.summary` / `retakes.budget` 明确说明未规划补拍。不要把 `photo-init` 为新照片目录生成的清单直接套到旧模型：照片清单的 `id`、文件 SHA-256、主体框与 `note` / `evidence` 必须和该模型实际证据匹配；不匹配会在新鲜现场阶段失败关闭。

自动目标的最小调用（不提供任何真值件号、实例编号或替代件）：

```bash
node cli/brickkit.mjs review-part-hypotheses \
  <model.brick.json> --photos <photos.json> --dir <本地原图目录> --auto-targets --pretty
```

`--part-id` 必须是模型里真实存在的实例编号；可传 1–3 个，逗号分隔。`--alternatives` 只允许单目标使用，且每个件号必须在 CLI 合并后的目录中。`--max-trials` 取 0–100，`--max-retakes` 取 0–5；预算为 0 时如实弃权或返回空建议，不消耗预算、不伪造证据。`--field-constraints` 沿用 `docs/field-constraints.md` 的声明格式，校验后传给物理求解。

自动模式省略 `partIds`，`maxTrials` / `maxRetakes` 未给时默认 24 / 3（与 CLI 默认一致），新鲜零件复核始终 `reviewBudget=0`（零预算），`--auto-targets --max-trials 0` 仍不试换。

## 自动目标选择（`--auto-targets`）

`reviewPartHypotheses(model, photoSet, catalog, { ...options, autoTargets: true })` 省略 `partIds`（与 `partIds` 或非空 `alternatives` 同时提供会在 options 阶段失败关闭）；`adaptive` / `fineGeometry` 只认严格的 `=== true`（非布尔值失败关闭）。

归因只使用已有 `loadFreshCorrectionContext` 一次取得的新鲜 `review` / `locations` / `contexts`，不新建第二条加载路径，沿用原路径、SHA-256、掩膜与视角登记信任要求。`src/core/photos/select-review-targets.js#selectReviewTargets` 以 `prepareContexts` 逐像素复现的基准轮廓与 `registration.owners` / `registration.ids` 做全模型有界归因：

- 两类误差均能定位：`photo-foreground-extra`（照片前景多出、模型缺少体积，只能按邻接的**唯一可见实例边界**归因）与 `model-foreground-extra`（模型前景多出、照片背景缺失，按唯一 owner 直接归因）。
- 排除项：并列归属（`owner = -2`）、邻接多个实例或弱可见实例、孤立噪点（小于 `minComponentPixels` 的连通块）、未通过登记/配准的不可信机位；不读颜色，不按零件名称或件号贴标签。
- 独立方向：同 SHA 或单位球面 ≤20° 同向的视角合并计票，至少 **2 个独立方向** 才成为 `suspects`，按 `score` 降序、`views` 降序、`partId` 升序稳定排序。
- 锁与约束：复用 41B `collectHypothesisLocks` 与 `field-guard`；模型锁/受保护/冻结、可开合机构运动件、观测 `user-confirmed` 锁与字段约束声明都不可作为可变目标；**空选也验证**这些约束，错误一律失败关闭。字段声明通过校验后，显式列出且 `search` 为空的实例被标记为**不可搜索**（`blocked` 记 `field-search-empty`），不作为本轮目标；未列出、`entries: []` 与部分字段允许（如 `search: ["identity"]`）保持原语义，且不放宽已有锁。
- 目标选择在**完整**疑点集合（稳定排序）上进行：先选最高分可用疑点（锁定、冻结、机构、观测锁与空 `search` 声明均跳过，首位不可选时选下一合法疑点），再按上限输出；若已选目标排在 `maxSuspects=32` 之外，用最后一个名额把它补入报告 `suspects` 名单并写明截断（`report.selection.truncated=true`、`stats.suspectsTotal` / `stats.suspectsTruncated`，以及 `suspects-truncated` / `selection-blocked-truncated` 警告），不扩大报告。
- Phase 44E 多疑点优先（仅自动目标且开启 `--disambiguate`）：当精细几何核验**未整体否决**（非 `explainsAllSilhouettes`）且覆盖全部可用视角、疑点多于 1，且当前首位无非伪影直接所有者独立组时，若存在唯一疑点满足非伪影直接组 `>= minIndependentViews(2)`、含 `photo-foreground-extra` 且独立视角覆盖更广，则先把它提升到疑点排序首位再走原锁/字段过滤与 `pickReviewTargets`。原分值、阈值、锁和单目标语义不变；缺 DAT、核验不完整或单视角噪声（<2 组）不提升。配准仅在原 scale 搜索区间含 `1` 时额外评估 `{scale:1,dx:0,dy:0,roll}`，且 IoU 严格更高才采用，不放宽阈值；它对所有调用 `registerViews` 的路径生效（不仅自动目标）。
- Phase 44D v2 跨底面形状证据（仅 `--auto-targets --adaptive --disambiguate` 且 `maxTrials>0`）：仅当真实 `candidatePartNumbers` 与 `adaptiveRounds(maxTrials)` 最大轮证明原同底面目录域**截断**时，才在后续轮向候选补充有界、已披露的 `source='shape-evidence'` 设计（第一轮 `seed` 保持原域不变；同底面可穷尽时不扫描、不加 `shapeEvidence`；非自适应、显式 `alternatives`、零预算忽略）；不替代原同底面域、不声称全目录，触发模块/预算/省略/视角不足都会进入非穷尽并保守弃权。形状模块不求解位姿、不解除锁；真实连接器/碰撞/validate/recompute/锁仍由 solver 执行，结果强制 `identityAccepted:false`、`applied:0`；最多 6 条已披露候选、最多 8 个 evidence 设计，具体边界见 [phase44-verification.md](phase44-verification.md)。
- 每轮只取最可疑的 **1 个** 可用实例作为本次复核目标（`selectedPartIds`），其余疑点保留在 `suspects` 供用户查看，不把无关实例拼成联合请求。
- 无疑点、目标全保护、全部疑点不可搜索或独立方向不足时仍 `ok:true` 但如实弃权：空候选、`physical.stats.evaluated=0`、`ranking.decision="insufficient"`、`bestId=null`、`retakes.suggestions=[]`，并在 `selection.reasons`、`ranking.reasons`、`retakes.summary.reason` 给出明确原因（如 `no-suspects` / `all-suspects-locked` / `all-suspects-not-searchable` / `no-selectable-suspects` / `insufficient-independent-views`）；这只表示“没有可自动定位的疑点”，不等于复核通过。

自动模式额外输出顶层 `report.selection`：

```json
{
  "selectedPartIds": ["p017"],
  "suspects": [{ "partId": "p017", "score": 8920, "views": 4, "reasons": ["photo-foreground-extra", "multi-view-consistent"] }],
  "blocked": [{ "code": "target-locked", "partId": "p003", "msg": "…" }, { "code": "field-search-empty", "partId": "p004", "msg": "…" }],
  "reasons": ["most-suspect-selected", "other-suspects-retained"],
  "truncated": false,
  "warnings": [],
  "stats": { "usableViews": 7, "independenceGroups": 7, "suspects": 1, "suspectsTotal": 1, "suspectsTruncated": false, "selected": 1, "blockedOmitted": 0, "trials": 0 },
  "limitations": ["…"]
}
```

`selection.blocked` 为紧凑数组（锁定目标、独立方向不足、并列归属像素、模糊边界、孤立噪点、无可用视角等）。报告仍是只读紧凑摘要：不含原始帧、掩膜、像素归属、绝对路径或二进制缓冲，`identityAccepted:false`、`applied:0`。

## `--adaptive` 与 `--fine-geometry` 并行合同

- `--adaptive`：调用原 `solvePartHypotheses(model, catalog, { ..., adaptive: true })`；`stats.adaptive` 搜索统计随 `physical.stats` 原样透传。求解器未返回 `stats.adaptive` 时如实给 `adaptive-stats-missing` 警告，不伪造统计。Phase 44B/C 的内部轮上限、多目标上限、去重、`counts` 与 44C-05 修正，以及 Phase 44D v2 的门控跨底面形状证据、44E 的配准/多疑点/中性组修正均不改变本页 CLI 合同；当前公式、实测与边界见 [phase44-verification.md](phase44-verification.md)。
- `--fine-geometry`：`ok` 后额外动态加载 `../photos/fine-part-evidence.js`，同步调用 `compareFinePartEvidence(model, catalog, contexts, solved.hypotheses, { maxCandidates })`，以 `report.fineGeometry` 紧凑返回 `{ ok, errors, warnings, available, rows:[{id, delta, support, regress, views}], stats, limitations, budget, identityAccepted:false, applied:0 }`。约束：
  - **候选预算（统一口径）**：`fineGeometryCandidateBudget(model, contexts, hypotheses, options)` 默认返回 8；仅当 `adaptive === true` 且 `fineGeometry === true`、模型实例数 ≤16 且已登记 `contexts.length ≤ 12` 时，按实际物理合法候选数扩展为 `Math.min(16, Math.max(8, solved.hypotheses.length))`（上限 16，低于 42B 的 `hardMaxCandidates` 硬限，不新增用户选项，不修改 42B 硬限）。其它情况（未开 `--adaptive`、模型 >16 实例、已登记视角 >12）仍为 8。同一 `maxCandidates` 统一写入模块调用参数、协议校验（`rows.length ≤ maxCandidates`、`result.stats.maxCandidates === maxCandidates`）、`report.fineGeometry.budget = { maxCandidates, hypotheses, expanded }`、`stats.stages.fineGeometry.{budget, expanded, candidates}`（空选 skipped 分支也用同一预算函数）。**全部 `solved.hypotheses` 原样传给 `compareFinePartEvidence`，绝不预切**；候选数超过预算时由 42B 如实截断并返回 `available:false`，保留 `fine-geometry-unavailable` / `candidates-truncated` 可读警告，不提高排名、不改写身份证据、不能解除物理搜索截断。
  - 不修改 `physical` / `ranking` / `retakes`，不提升原排名，不让精细几何推翻物理门禁；`rows[].id` 必须引用已求解候选，行数不得超过本次 `maxCandidates`，否则协议失败关闭。
  - 模块缺失或未导出 → `available:false`、`ok:false`、`errors` 含 `fine-geometry-unavailable`，顶层给可读警告，不冒充成功；模块返回 `available:false`（如预算截断或独立视角不足）时原样保留并附 `fine-geometry-unavailable` 警告，`fineGeometry.stats` 中保留真实截断原因。
  - 没有物理候选（空选/弃权）时不调用比对：`fineGeometry = { ok:false, available:false, skipped:true, reason:"no-hypotheses", rows:[] , errors:[{code:"fine-geometry-skipped", ...}] }`。
  - `fineGeometry.errors` 只是附加参考失败，不改变顶层 `ok` 或退出码；协议畸形（非对象、缺字段、`identityAccepted=true`、`applied!==0`、行引用未知候选、超预算）仍失败关闭。

## 候选消歧（`--disambiguate`，Phase 43 A）

`reviewPartHypotheses(model, photoSet, catalog, { ...options, disambiguate: true })`（CLI 为 `--disambiguate`）显式启用候选消歧：隐含 `fineGeometry: true`（因此 `report.fineGeometry` 仍按原 `--fine-geometry` 口径返回），**不隐含** `adaptive`（自适应搜索仍需显式 `--adaptive`），手工与 `--auto-targets` 都适用。`options.disambiguate` 非布尔值在 options 阶段失败关闭（`disambiguate-invalid`）。

### 报告字段 `report.disambiguation`

只有开启 `--disambiguate` 时才出现；未开启（含只开 `--fine-geometry` 或默认调用）时完全不存在该键、输出与旧版逐字段一致。

```json
{
  "ok": true,
  "decision": "review-candidate",
  "bestId": "H-round",
  "ranked": [
    { "id": "H-round", "baseRank": 1, "rank": 1, "delta": 540, "support": 3, "regress": 0, "reasons": ["fine-supported", "fine-dominant"] }
  ],
  "reasons": ["resolved-by-fine", "fine-discriminative-groups"],
  "usedFine": true,
  "truncated": false,
  "identityAccepted": false,
  "applied": 0
}
```

- `decision` 沿用四枚举 `review-candidate` / `ambiguous` / `insufficient` / `keep`；`bestId` 仅在唯一 `review-candidate` 时非 `null`，其余决策恒为 `null`。
- `ranked` 按消歧后的新优先级覆盖**全部**原始物理候选 ID（`baseRank` 为原始方盒排名序号，`rank` 为新序号，`delta` / `support` / `regress` 来自原始精细证据行）；`reasons` 同时保留原始证据原因与消歧标记，可逐项核对原 `report.ranking` 与 `report.fineGeometry`。精细证据未被采用（回退）时 `delta` / `support` / `regress` 为 `null`，**绝不把未评竞争者或缺失数据当 0 分**。
- `usedFine` 表示已核验精细证据是否被实际采用；缺失、不可用、截断、缺行、缺件、未知竞争者、语义不一致或单方向时恒为 `false`，并在 `reasons` 写明回退原因（如 `fine-missing` / `fine-unavailable` / `fine-truncated` / `fine-candidates-skipped` / `fine-incomplete` / `fine-insufficient-independent-groups` / `fine-view-semantics-mismatch` / `fallback-base-ranking`）。`truncated` 反映原始物理搜索或精细证据的截断状态；为 `true` 时绝不产出唯一推荐。

### 判定门禁（保守）

- 只消费同一批物理可行候选（真实 `solvePartHypotheses` 输出）+ 原始方盒排名（真实 `rankPartHypotheses`）+ 已核验固定相机精细证据（真实 `compareFinePartEvidence`）；不重新求解物理候选、不重配准相机、不修改原 `ranking` / `fineGeometry`。
- 精细证据必须 `ok:true`、`errors:[]`、`available:true`、`stats.truncated === false`、`stats.candidatesSkipped` 为空、`stats.candidates === candidatesEvaluated === hypotheses.length`、`rows` 对全部候选 ID **全量且无重复（无未知竞争者）**，并校验 `rows[].views` 的 `group`（非负整数）与 `verdict`（`support` / `regression` / `neutral` / `unusable`）语义：按独立组重建的 `support` / `regress` 必须与行字段一致；`stats.independentViewGroups >= 2` 且 `stats.usableViews >= 2`。
- 只有同时满足以下条件的候选才可能成为唯一 `review-candidate`：原始方盒与精细行均无显著回退（`regress === 0` 且非 `regressed`）、无裁切（`clipped`）、无可视不可用（`unusable`）、至少 2 个真正独立组的支持；对每个其它候选，对方不得在领先者不支持的组上有支持，且至少 2 个独立组存在逐组 `delta` 领先 ≥ `DISAMBIGUATE_THRESHOLDS.minGroupDeltaMargin`（8px）、总 `delta` 领先 ≥ `minTotalDeltaMargin`（16px）的明确噪声余量。
- 若对方在同一组也支持且逐组领先不足 8px，通常否决；唯一例外是**逐像素全等中性组**：必须是本次真实 `compareFinePartEvidence` 输出中逐视角 warped mask 逐字节全等（同进程 WeakMap 校验，浅拷贝/JSON/伪造不可冒充）、同一 photoId/group、双方均为 `support`、未裁切、无 regression 且逐视角 delta 相等。中性组不否决，但**不计入区分票**；仍必须另有至少 2 个区分组逐组领先 ≥8px 且总 delta ≥16px，缺失/裁切/不可用/截断/回归/伪造均保守回退。
- 微小总分差、同形同证据、重复帧/同向视角、单方向、裁切、缺失行/缺件、未知竞争者、物理搜索截断或精细截断都**不会**被当成唯一；仍可如实给出参考排序（`bestId:null`）。与原始方盒结论冲突（例如方盒 `review-candidate` 的候选被精细判回退/裁切，或方盒 `keep` 而精细强支持某候选）时保守降级为 `ambiguous` 并写明 `box-fine-conflict`。
- 空选（无物理候选/自动目标未选出）返回 `decision:"insufficient"`、`bestId:null`、`ranked:[]`，`reasons` 保留 `no-hypotheses` 与上游弃权理由；绝不写回、不确认身份（`identityAccepted:false`、`applied:0`）。

### 并行对接（43B / 43C）

- 开启消歧时调用 `selectReviewTargets` 会多传 `disambiguate: true`；若其返回 `selection.ambiguities`，报告透传该数组（紧凑上限 32 条），原有 `selection` 字段与旧报告不变。
- 调用 41C `planPartRetakes` 之前先计算 `fineGeometry` 与 `disambiguation`，并改为按需动态 `import('../photos/plan-disambiguation-retakes.js')` 的同步 `planDisambiguationRetakes(model, catalog, { partIds, hypotheses: solved.hypotheses, ranking: ranked, disambiguation, contexts, maxRetakes, photoSet, selection })` 替代原规划；`report.retakes` 结构不变，`report.retakes.summary.decision` 此时必须匹配 `report.disambiguation.decision`（不匹配即协议失败关闭）。
- 自动目标未选出（`selectedPartIds: []`）但 `selection.ambiguities` 非空时也调用新规划，允许返回只涉及歧义邻接实例的保守指引（`partIds` 限定在歧义邻接与本次目标范围内），但**不作为物理选择**：`physical` 仍为空、`ranking.decision` 仍为 `insufficient`、原 `selectedPartIds` 不变；无信号/全锁时不调用、不虚构，`maxRetakes=0` 时不得产出任何建议。
- 并行模块 `../photos/plan-disambiguation-retakes.js`（43C）缺失或未导出 `planDisambiguationRetakes` 时给出显式诊断 `plan-disambiguation-retakes-unavailable` 并失败关闭（退出码 1），绝不静默回退旧 `planPartRetakes`；`../photos/disambiguate-parts.js` 缺失/抛错/协议畸形同样失败关闭。

## 执行链

1. CLI 读取模型文件字节并计算 `modelSha256`；照片清单、观察清单与局部色块只作为本地 JSON 读取并传入，不落盘、不改写。
2. 通过 `src/core/repair/suggest-corrections.js#loadFreshCorrectionContext(model, photoSet, catalog, options, sink)` **一次**取得新鲜复核结果和已登记现场上下文。传入的 `options` 只包含 `dir`、可选 `maskDir` / `observations` / `regions` 与 `modelSha256`；`sink` 沿用 `{errors, warnings, seen, stats, views}`。缺文件、哈希不符、路径越界、掩膜失效、视角不足等都在这一阶段失败关闭。
3. 自动模式（`--auto-targets`）先延迟加载并同步调用 `src/core/photos/select-review-targets.js#selectReviewTargets`（`--disambiguate` 时多传 `disambiguate:true`），得到 `report.selection`（含可选透传的 `selection.ambiguities`）与唯一复核目标；`selectedPartIds` 为空时直接如实弃权（不调用求解/排名/补拍；开启 `--disambiguate` 且 `selection.ambiguities` 非空时仍调用 43C 新规划给出只涉及歧义邻接实例的保守指引，但不作为物理选择），否则把该实例当作本次 `partIds`。
4. 按需延迟加载并同步调用并行模块（`--auto-targets` 时 `partIds` 为自动选出的那 1 个实例）：
   - `src/core/repair/part-hypotheses.js#solvePartHypotheses`（`--adaptive` 时多传 `adaptive:true`）
   - `src/core/photos/part-hypothesis-evidence.js#rankPartHypotheses`
   - 未开 `--disambiguate` 时：`src/core/photos/plan-part-retakes.js#planPartRetakes`
5. `--fine-geometry` 或 `--disambiguate` 时再动态加载 `../photos/fine-part-evidence.js#compareFinePartEvidence`，只把结果放在 `report.fineGeometry`；未开 `--disambiguate` 时保持原顺序（先 41C 规划再精细参考），不改写前三阶段结论。
6. 开启 `--disambiguate` 时：先按上条算 `report.fineGeometry`，再动态加载 `../photos/disambiguate-parts.js#disambiguateParts` 产出 `report.disambiguation`（不改写原 `ranking` / `fineGeometry`），最后按需动态加载 `../photos/plan-disambiguation-retakes.js#planDisambiguationRetakes` 替代 41C 规划；`report.retakes` 结构不变且 `summary.decision` 必须匹配 `report.disambiguation.decision`。
7. 每个阶段的 `ok`、`errors`、返回结构、预算统计和候选引用都会被校验（包括 `selection` 的疑点/目标引用/ambiguities、精细几何的行引用与消歧排序全覆盖）；任一错误、协议畸形、并行接口缺失或预算越界都返回 `ok:false`，不回落到伪造证据或跳过阶段。

## 输出

顶层字段：

- `format`: `brickkit-review-part-hypotheses/1`
- `modelSha256`: 输入模型文件字节的 SHA-256
- `context`: 上下文摘要与紧凑视角列表，不含原始帧、路径或二进制缓冲
- `physical`: 物理求解的 `hypotheses`、`stats`、`blocked`；启用字段约束时另有 `fieldChecks`；`warnings` / `warningCount` / `warningsOmitted` 保留阶段级限制，不被顶层警告截断淹没
- `ranking`: `decision`、`bestId`、`ranked`、关键 `reasons`、`stats`、`truncated` 及阶段级 `warnings`
- `retakes`: 补拍 `suggestions`、`summary`、`budget` 及阶段级 `warnings`；`summary` 保留 `null` / 布尔语义，含 41C 的 `uncoveredInstances`、`truncatedByBudget` 与同形不可辨原因
- `selection`（仅 `--auto-targets`）：自动目标选择摘要，含 `selectedPartIds`、`suspects`、`blocked`、`reasons`、`truncated`、`warnings`、`stats`、`limitations`，开启 `--disambiguate` 且上游返回时另透传 `ambiguities`（上限 32 条）；默认手工调用与未返回 `ambiguities` 时字段不变
- `fineGeometry`（仅 `--fine-geometry` 或 `--disambiguate`）：精细几何证据单独字段 `{ ok, errors, warnings, available, rows, stats, limitations, budget:{maxCandidates,hypotheses,expanded}, identityAccepted:false, applied:0 }`；不出现该键时与旧版输出逐字段一致
- `disambiguation`（仅 `--disambiguate`）：`{ ok, decision, bestId, ranked:[{id,baseRank,rank,delta,support,regress,reasons}], reasons, usedFine, truncated, identityAccepted:false, applied:0 }`；未开启时不出现该键，只开 `--fine-geometry` 时也不出现
- `stats`: 阶段、预算、输入开关与去重/截断统计（`stats.stages.selection` / `stats.stages.fineGeometry` / `stats.stages.disambiguation` 在对应开关启用时出现）
- `errors` / `warnings`: 规范化问题列表
- `limitations`: 限制说明
- `applied: 0`、`identityAccepted: false` 恒定

报告只输出紧凑摘要：`DROP_KEYS` 会剔除原始帧、上下文、路径、文件、时间戳和大缓冲；语义摘要使用保 `null` 的清洗，但不会保留原始图、绝对路径或二进制缓冲。补拍 `detail` 建议沿用 41C 原生语义，`azimuth` 与 `elevation` 保留为 `null`，表示不伪造机位。上游若返回 `identityAccepted=true`、`applied !== 0`、非布尔 `truncated`、非法 `decision` / `bestId` 组合、重复或漏排、目标外实例变更，会先返回 `ok:false`；`enforceIdentityFalse` 只是最终防线，不用于掩盖矛盾。

退出码：

- `0`：流程完成，包含弃权、空候选或空建议（含自动模式无疑点/全保护的空选）
- `1`：输入校验失败、现场阶段错误、阶段协议错误或组件不可用
- `2`：用法错误（缺参数、参数无值或格式错误，含 `--auto-targets` 与 `--part-id` / `--alternatives` 互斥冲突）

## 测试

```bash
node --check cli/brickkit.mjs
node --check src/core/repair/review-part-hypotheses.js
node --check src/core/photos/select-review-targets.js
node --check test/phase41-review-cli.test.mjs
node --check test/phase42-auto-targets.test.mjs
node --test test/phase41-review-cli.test.mjs
node --test test/phase42-auto-targets.test.mjs
node --test test/phase43-disambiguation.test.mjs
node --test --test-name-pattern='自动目标：不提供真值 ID|正确基线无误报|模型前景多余方向|多疑点只选最疑似' test/phase42-auto-targets.test.mjs
```

`test/phase42-auto-targets.test.mjs` 复用 `test/phase41-recovery.test.mjs` 的夹具思路（真值 3004、误装 3023、非对称底座 + 静止地标），夹具由 `createBuilder` 与真实合并目录生成，照片/掩膜写 `os.tmpdir()` 并按 SHA-256 双绑定；驱动真实 `cli/brickkit.mjs`，**自动调用不提供真值件号、目标实例编号或替代件**。覆盖：自动找错（缺失方向与模型多余方向）、正确基线无误报、模型 `locked`/`frozen`/观测 `user-confirmed` 锁与机构各自独立不可选、字段声明显式空 `search` 不可搜索（未列出 / `entries: []` / 部分字段如 `identity` 保持原语义）、多疑点首位不可选（空 search 或冻结）时选下一合法疑点、重复方向/同 SHA 合并计票、`--auto-targets` 互斥与帮助、手工路径兼容、只读与确定性、多疑点只选 1 个不拼联合请求、零预算与 API 缺省/互斥/非布尔失败关闭、`--adaptive` 透传与 `--fine-geometry` 只读附加合同；`pickReviewTargets` 纯函数用例覆盖前 32 均锁/后面有合法疑点时不得假称 `all-suspects-locked`、选中目标补入 32 条名单、截断与 blocked 上限不扩大报告。精细预算相关用例：小模型（ 3 实例、7 视角）`--adaptive --fine-geometry --max-trials 12` 上 12 个可用物理候选 → `budget=12, expanded=true, rows=12, available=true` 且排名与不带 `--fine-geometry` 的自适应运行逐字段一致；候选 >16 时预算封顶 16、全部候选仍传给模块（`stats.candidates=17,truncated=true`）、`available=false`、排名仍与自适应对照一致；未开 `--adaptive` 仍为默认 8；已登记视角 >12（16 视角夹具）仍固定 8 并如实截断；另有 `fineGeometryCandidateBudget` 边界单测与 3298 斜坡/3004 的如实弃权负例。

测试用 `tools/bench-corrections.mjs#buildFixture` 生成合法合成模型，用本地解析投影写 PNG 照片与掩膜，驱动真实 CLI：覆盖非零物理候选与逐项排名 id 对齐、锁与零预算各自独立、弃权理由与补拍摘要、字段约束传播、真实灯笼原图登记、帮助/输入错误/哈希错配、确定性与输入字节不变。所有临时文件都在 OS 临时目录创建并清理，不碰正式数据、实物、锁或 `out/`。

## 限制

- 候选“物理可行”、排名靠前或补拍建议都只是人工复核线索，不能据此认定零件身份或宣布完成。
- 自动目标选择也只基于已登记整机视角的轮廓几何误差：不读颜色、不识别件号语义、不重拟合相机；同形件、纯内部差异或被遮挡实例可能无法定位（邻接不唯一时弃权而不是猜测）。
- 自动模式每轮最多选 1 个实例：`suspects` 中的其他疑点仅供人工查看，不会并入联合请求；没有疑点、目标全保护或独立方向不足时的空选不算复核通过。
- 字段声明的 `search: []` 仅表示该实例不可搜索、不作为自动目标，并不增加原有锁；`entries: []`、未列出与部分字段允许（如 `identity`）保持原语义；报告中的 `suspects` 最多 32 条（超出时截断并在 `selection.truncated` / `selection.stats.suspectsTruncated` / `warnings` 写明），`blocked` 最多 32 条，总规模不随模型疑点数膨胀。
- `--fine-geometry` 依赖 `../photos/fine-part-evidence.js`（42B 并行模块）；模块未就位、缺 DAT、预算截断或证据不足都会以 `available:false` / `ok:false` / `errors` / `warnings` 如实标记，不能冒充成功、不提升排名、不推翻物理门禁；其 `errors` 不改变顶层 `ok` 或退出码（协议畸形除外）。预算扩展只在 `adaptive+fineGeometry+≤16 实例+≤12 已登记视角` 时发生且封顶 16，其他情况保持默认 8；超预算时仍交全部候选并由模块截断（不预切），不可用结果不解除搜索截断。
- 自动定位有明确边界：例如 3298（3×2 斜坡的台阶盒）误装为 3004 时，8 个声明视角有 2 个因同字节被 `duplicate-sha256` 跳过，剩余 6 个已登记视角中 5 个的基准轮廓与真值照片逐像素一致（0 误差），仅 `left-up` 有 1522px 缺失前景且其边界同时邻接 `postB` 与 `deck`（多邻接，按规则不猜），且仅 1 个独立方向（<2）——所以如实 `no-suspects` 弃权（`ambiguous-foreground-boundary`），不降低门槛、不硬编码型号。
- `--disambiguate` 只在原方盒并列/不可分/证据不足时收窄参考排序，不替代人工复核或实物验收；它隐含 `fineGeometry:true` 但不隐含 `adaptive`，原 `ranking` 与 `fineGeometry` 保留独立原始口径。精细证据缺失、截断、缺行/缺件、未知竞争者、裁切、重复方向/单方向、微小总分差或与方盒冲突时保守回退（`usedFine:false` 或 `ambiguous`），不按 ID 稳定排序或微小分数差宣称唯一；需 43C `../photos/plan-disambiguation-retakes.js` 就位，缺失时显式诊断并退出码 1，不伪造补拍建议。
- `--adaptive` 的搜索统计（`physical.stats.adaptive`）由 42C 求解器提供；未提供时只给可读警告 `adaptive-stats-missing`，不伪造统计。
- 只有至少两个独立朝向且通过路径、哈希、掩膜与登记校验的现场视角能进入排名或自动归因；证据不足时弃权是正确行为。
- 合成测试只能证明链路与协议可复现，不构成真实场景收益或实物验收结论。
- 不联网、不上传、不安装依赖、不构建、不写回；三个并行模块未就位时命令返回退出码 1，测试中的缺模块断言会失败而不会跳过。
- 单目标显式替代件的可复现合成回归：`node --test --test-name-pattern='真实单目标 --alternatives 3022' test/phase41-review-cli.test.mjs`。它使用未改造的 `writeFixture(tmp, { kind: 'single', shift: 1 })`，只经真实 CLI 传 `--part-id target --alternatives 3022 --max-trials 24 --max-retakes 3`；应有语义是退出 0、`ok:true`、`errors:[]`，物理候选至少含一项 `partId=target` 且 `after.part=3022`，`hypothesis-no-op` 不出现，`ranking.ranked` 的 id 与 `physical.hypotheses` 逐一对应。测试不改夹具、不过滤排名错误；若失败，根因在 41B 的变更生成或 41A 的 no-op 判定，不在 41D。
