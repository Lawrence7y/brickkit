# 一次性 Holdout 盲测运行协议（`brickkit-holdout-plan/1` / `brickkit-holdout-report/1`）

本文件定义 BrickKit 的最小盲测协议：怎么声明留出集、怎么跑一次、怎么记账、怎么读结论。

- 判定实现：[`src/core/optimize/holdout.js`](../src/core/optimize/holdout.js)
- 运行器：[`tools/eval-holdout.mjs`](../tools/eval-holdout.mjs)
- 清单字段：[eval-dataset-schema.md](eval-dataset-schema.md) §10
- 诚实 pending 夹具：[`bench/fixtures/holdout.plan.v1.json`](../bench/fixtures/holdout.plan.v1.json)（空 families）
- 空账本夹具：[`bench/fixtures/holdout.run.v1.ledger.jsonl`](../bench/fixtures/holdout.run.v1.ledger.jsonl)（0 字节）

---

## 0. 一句话前提：`pending ≠ pass`

**没有采集到真实留出数据时，机器结论必须是 `holdout-not-collected`，退出码 4。**
「有一份 plan 文件」「跑过一次 eval-holdout」「ledger 里有一行」都不构成通过证据——
只有「已采集 + 交叉验证一致 + 一次性凭据完整 + 全部门槛达标」才可能得到 `blind-test-passed`。

当前仓库状态就是 pending：`holdout.plan.v1.json` 的 `families` 是空数组，`eval-holdout` 只能 exit 4。
这不是能力缺陷的掩盖，而是如实状态；要消灭它只能去采集真实留出实物。

---

## 1. 三层结论，不许互相冒充

| 结论 | 谁产生 | 证明什么 | 不证明什么 |
|---|---|---|---|
| `bench-passed` | `bench/run-photo-benchmark.mjs` 对冻结 manifest | 已知模型的冻结基准**没有退化** | 不证明真实照片自动复原正确，也不证明绝对尺度正确（`diff` 打分会按掩膜面积比缩放，均匀偏小的模型照样高分） |
| `scale-passed` | `evaluateScaleGate` / `evaluateScaleBundle`（CLI scaffold、photo-loop validate、bench `expectation.scale`） | 产物 bbox 与独立锚（声明值 / `expectedDims` / 基准真值）逐轴落在 ±15%、体积比 ≥ 0.55 | 不证明零件正确，也不证明没有对 dev 过拟合 |
| `blind-test-passed` | **只有** `tools/eval-holdout.mjs` 在合法 `collected` 状态下完成一次评估 | 在从未参与调参的留出实物上，件级 F1 / 轮廓 / 绝对尺度同时达标 | 不证明泛化到其他实物类别，也不证明第三方能盲拼 |

同一轮里三者可以各不相同，报告必须分开写。写「基准通过」时不要顺手说「盲测通过」。

---

## 2. 四个文件的角色

| 文件 | schema | 谁写 | 说明 |
|---|---|---|---|
| dataset 清单 | `brickkit-eval-dataset/1` | 人工 | **已采集**的对象。holdout 对象与 dev 对象不能同 family。 |
| holdout plan | `brickkit-holdout-plan/1` | 人工 | **计划采集**的 family 与封存信息。未采集时 `families: []`、`status: "declared"`。 |
| ledger | `brickkit-holdout-run/1`（JSONL） | **只能**由 `eval-holdout` 追加 | 一行 = 一次已完成的评估。人工只读，不写。 |
| report | `brickkit-holdout-report/1` | `eval-holdout` | 每次运行的完整判定结果（含 pending / blocked 分支）。 |

---

## 3. plan 字段与示例

```json
{
  "schema": "brickkit-holdout-plan/1",
  "id": "holdout.plan.v2",
  "status": "collected",
  "families": [
    {
      "familyId": "space-cruiser-01",
      "plannedObjectIds": ["space-cruiser-01-r1"],
      "plannedSourceType": "real-photo",
      "plannedTruthLevel": "physical-build",
      "sealedBy": "collector-A",
      "sealedAt": "2026-12-10T09:00:00Z",
      "note": "采集后即封存，采集者以外的角色在评估完成前不得查看照片与真值"
    }
  ]
}
```

**当前仓库里的诚实版本**（`bench/fixtures/holdout.plan.v1.json`）：

```json
{
  "schema": "brickkit-holdout-plan/1",
  "id": "holdout.plan.v1",
  "status": "declared",
  "families": []
}
```

空 `families` 是合法状态，`validateHoldoutPlan` 返回 `ok: true`，但 `holdoutReadiness` 返回
`state: 'declared'`、`verdict: 'holdout-not-collected'`、`holdoutObjects: 0`。

### 3.1 `declared` → `collected` 需要同时满足（缺一条就是 `invalid`）

1. plan 自身合法（字段齐全、`status` 在枚举内、seal 信息在位）；
2. dataset 里**至少一个** holdout 对象；
3. dataset 里**每个** holdout 对象都在 `plannedObjectIds` 里；
4. plan 里**每个** `plannedObjectIds` 都真的采集到了（否则 `holdout-planned-object-missing:<id>`）；
5. plan 里**每个** `familyId` 都没出现在 dev（否则 `holdout-plan-family-in-dev:<id>`）；
6. dataset 自身没有分组泄漏。

任一不满足 → `state: 'invalid'`。**`invalid` 不会降级成 `declared`**：那会把「有人只改了字段」
伪装成「还在正常待采集」。

---

## 4. 运行：一次评估的完整命令

```bash
# 1) 未采集时（当前仓库状态）：只能 exit 4
node tools/eval-holdout.mjs \
  --dataset bench/fixtures/dataset.dev.v1.json \
  --plan bench/fixtures/holdout.plan.v1.json \
  --report out/holdout-pending.json --json
# → exit 4，report.verdict = "holdout-not-collected"，report.results = []，ledger 不写一行

# 2) 采集完成后的正式评估（必须给 pred 与一次性 runId）
node tools/eval-holdout.mjs \
  --dataset bench/fixtures/dataset.holdout.v1.json \
  --plan bench/fixtures/holdout.plan.v2.json \
  --pred out/candidate.brick.json \
  --run-id holdout-run-2026-12-10-a \
  --report out/holdout-report.json
# → exit 0 = blind-test-passed / exit 1 = blind-test-failed 或数据阻断
```

### 4.1 退出码语义（固定，不要另立）

| 退出码 | 报告 `verdict` | 含义 |
|---|---|---|
| `0` | `blind-test-passed` | 真实留出评估完成且全部门槛达标。**这是唯一允许说「盲测通过」的情形。** |
| `1` | `holdout-blocked` / `blind-test-failed` | 清单有 error、分组泄漏、跨基准泄漏，或评估未达标。区别看 `blockedBy`：有它就是「数据坏了/泄漏了」，没有才是「跑了但没达标」。 |
| `2` | `holdout-invalid-plan` / `holdout-already-consumed` / `holdout-blocked` | 参数或 schema 错误、plan 与 dataset 交叉验证不一致、缺少 `--pred`/`--run-id`、ledger 损坏、runId 或 family 已被消费。 |
| `4` | `holdout-not-collected` | holdout 尚未采集。**这是默认诚实结论，不是失败**，重跑多少次都不会改变。 |

`eval-dataset --holdout-status` 只打印 readiness，**不**用 exit 4 表达 pending（它的 1 只表示「数据坏了」）：
pending 的专属退出码留给 `eval-holdout`，避免两条命令的退出码语义互相污染。

### 4.2 报告字段（`brickkit-holdout-report/1`）

```json
{
  "schema": "brickkit-holdout-report/1",
  "generatedAt": "2026-12-04T13:33:24.755Z",
  "dataset": { "id": "dataset.dev.v1", "path": "...", "digest": "…" },
  "plan": { "id": "holdout.plan.v1", "path": "...", "status": "declared", "digest": "…" },
  "rubric": { "minPartF1": 0.8, "minDiffScore": 0.6, "requireStructuralGate": true, "scaleTolerance": 0.15, "minVolumeRatio": 0.55, "requireTruthModel": true, "requireScaleAnchor": true },
  "rubricDigest": "…",
  "validation": { "ok": true, "errorCount": 0, "warningCount": 4, "errors": [], "warnings": [], "stats": {} },
  "leakage": { "leaks": [], "ok": true },
  "benchLeaks": [],
  "benchChecked": ["cottage.v1.json", "lantern-gt.v1.json", "mecha.v1.json"],
  "readiness": { "state": "declared", "verdict": "holdout-not-collected", "...": "…" },
  "coverage": { "...": "…" },
  "scaleAnchors": { "total": 3, "withExpectedDims": 2, "withoutExpectedDims": 1, "undocumented": 0, "objects": [] },
  "scoringCapabilities": { "appearance": false, "perPart": false, "connectionGraph": false, "physicalBuild": false, "scale": false },
  "verdict": "holdout-not-collected",
  "pendingReasons": ["holdout-objects-empty", "holdout-plan-status-declared"],
  "scoreNote": "holdout 尚未采集：本报告不含 part F1 / diff score / scale verdict，不得作为盲测证据。",
  "results": []
}
```

关键约束：

- `verdict === 'holdout-not-collected'` 时，`results` **必须**为空数组，报告里**不得**出现
  `partF1` / `diffScore` / `score` / `blindTestPassed` 等任何分数字段。缺失字段本身就是结论。
- `scoringCapabilities` 说明「这份数据**能**报什么」：`holdoutObjects === 0` 时全部为 `false`，
  下游据此拒绝生成任何指标，而不是拿 dev 的分数凑。
- `scaleAnchors` 逐对象列出 `provenance`（`documented` / `undocumented` / `missing`），
  缺锚的留出对象无法产生 `scale-passed`。

### 4.3 ledger 行（`brickkit-holdout-run/1`，JSONL）

只有真正完成一次评估（exit 0 或 1）才追加。每行：

```json
{
  "schema": "brickkit-holdout-run/1",
  "runId": "holdout-run-2026-12-10-a",
  "at": "2026-12-10T10:12:33.001Z",
  "verdict": "blind-test-failed",
  "datasetId": "dataset.holdout.v1",
  "planId": "holdout.plan.v2",
  "datasetDigest": "…",
  "datasetBlob": { "...": "整份清单快照" },
  "planDigest": "…",
  "planBlob": { "...": "整份方案快照" },
  "rubricDigest": "…",
  "rubric": { "...": "本次口径" },
  "modelDigest": "…",
  "modelPath": "out/candidate.brick.json",
  "familyIds": ["space-cruiser-01"],
  "objectIds": ["space-cruiser-01-r1"],
  "results": [{ "objectId": "space-cruiser-01-r1", "ok": false, "reasons": ["diffScore 0.58 < 0.6"], "partF1": 0.91, "scale": { "ok": true }, "diff": { "score": 0.58 } }]
}
```

存整份 dataset/plan 快照是为了**可复算**：日后要核对「当时到底是哪一版清单、哪一套口径」，
不必依赖工作树当时的未提交状态。

---

## 5. 一次性规则（凭据、消耗、转 dev）

### 5.1 oneShot 凭据

`evaluationView(manifest, { objectId, attestation })` 是 holdout 对象的**唯一**消费入口，必须持：

```js
{ oneShot: true, runId: 'holdout-run-2026-12-10-a' }
```

缺凭据、`oneShot !== true`（严格布尔，字符串 `"true"` 不算）、`runId` 不是非空字符串 → 一律
`{ ok: false, reasons: ['attestation-required'] }`。**没有降级视图**：这不是「忘了传参数就少给点东西」，
而是「没有一次性声明就不许看」。

### 5.2 消耗规则

- **同一个 `runId`** 第二次运行 → `exit 2` `holdout-already-consumed`，ledger 不追加。
- **同一 family** 第二次以 holdout 身份评估 → 同上。family 是消耗单位，不是 objectId：
  同族的换色重拍、补拍共享同一个消耗额度。
- ledger 是 **append-only**：运行器只 `appendFileSync`，从不重写。坏行（无法解析）会让运行
  以 `exit 2` `holdout-blocked`（`ledger-corrupt`）失败——**不会**静默跳过，因为静默跳过等于让
  「已消费」记录凭空消失，重放保护就此失效。

### 5.3 「看过 holdout 之后调参」= 转 dev

如果某次评估之后你根据结果改了任何代码、阈值、掩膜参数、候选零件先验，那么：

1. 该 family **不再是 holdout**。在 plan 里把它从留出移出（或新建 plan 版本，去掉这个 family）；
2. 在 dataset 里把对应对象的 `split` 改成 `dev`（**不是**删掉对象、假装没跑过）；
3. 在 ledger 里**保留**那一行原样（append-only），历史不可改写；
4. 另选/重采一个全新的 family 作为留出，`sealedAt` 必须晚于上次评估时间。

判断标准一句话：**如果看这个信息之后你改了任何代码或参数，它就属于 dev。**

---

## 6. 标尺照片 → `expectedDims` → scale gate 的采集链路

留出集的绝对尺度不能靠事后补，必须在采集时一起做：

```
采集时：留出实物旁同深度并排放一块 1×2 砖（或测长边/高度后记录依据）
   ↓ 写入 dataset 对象
{ "expectedDims": { "xStuds": 10, "zStuds": 10, "yPlates": 36 },
  "scaleReferenceNote": "1×2 标尺同框照 + 人工核验（同深度并排，见 <photoId>）" }
   ↓ validateDataset（严格形状：三轴必须数值且 > 0） → expected-dims-invalid
   ↓ holdoutReadiness.scaleAnchors / scoringCapabilities.scale
   ↓ evaluationView 透出 expectedDims（持 oneShot 凭据）
   ↓ eval-holdout：computeModelSpan(pred) vs expectedDims
   ↓ evaluateScaleGate（逐轴 ±15%，体积比 0.55）
   → scale.ok true/false（写进 ledger 的 results[].scale）
```

没有锚时：

- `evaluationView` 返回 `expectedDims: null`；
- `eval-holdout` 把 `scale` 标成 `{ ok: false, skipped: 'expected-dims-missing' }`，
  并在 `results[].reasons` 写 `expected-dims-required`，**该对象的 `ok` 因此为 `false`**；
- 也就是说：缺锚的留出对象**无法**贡献 `blind-test-passed`。这是刻意的取舍——一次性的盲测机会
  不应该在「尺寸根本没量过」的情况下被判通过；缺锚是采集缺陷，宁可先补锚再跑。
- 确实只想报外观时可显式传 `--rubric`（`requireScaleAnchor: false`），此时改记 `notes`。
  `rubricDigest` 会把这个选择写进报告与 ledger，事后可追溯。

`evaluateScaleBundle` 的旁路语义保持一致：完全没有锚时 `available:false` + `ok:true`（不阻断流程），
但必须显式带 `note`「本次未执行量纲验收」，不得被读成「尺度已核验」。
（`eval-holdout` 比它更严：一次性评估里「没量过」就等于「这条不能过」，因为重跑的机会已经消耗掉了。）

---

## 7. 输入侧防泄漏（holdout 不许进优化/调参链路）

| 入口 | 拦截点 | 行为 |
|---|---|---|
| `photo-loop` | `tools/photo-loop/cli-args.mjs` 的 `--dataset --object-id` | 对象属于 holdout → 抛 `PhotoLoopError('holdout-exposed', status 2)`；同时从对象读取 `expectedDims` 供 scale gate |
| 档位评测 | `tools/bench-model-tiers.mjs` 的 `runPlaybookSuiteBenchmark({ datasetPath })` | 在**打开 MCP 子进程之前**跑 `assertOptimizerInputSplit`；命中 → `failureStage: 'holdout-exposed'`、`tiers: []` |
| 优化器 | `optimizerView` | holdout 对象一律 `holdout-not-exposed`，不出照片、不给真值 |
| 冻结局 | `linkBenchManifest` + `eval-holdout --bench-dir` | holdout 照片/真值模型出现在任何 bench manifest → `holdout-photo-in-bench` / `holdout-model-in-bench` → exit 1 |

`failureStage: 'holdout-exposed'` 与 `tiers: []` 是刻意的证据形态：**空数组表示「这次没有产生任何档位数据」**，
不能被读成「跑了但分低」。

---

## 8. 自查清单

采集与评估前后各跑一遍：

```bash
# 清单结构 / 分组泄漏 / 覆盖率 / 尺度锚
node tools/eval-dataset.mjs <ds.json> --strict
# holdout 就绪判定（未采集时只报 pending，不冒充通过）
node tools/eval-dataset.mjs <ds.json> --holdout-status <plan.json> --report out/dataset.status.json
# 跨基准泄漏 + 一次性评估
node tools/eval-holdout.mjs --dataset <ds.json> --plan <plan.json> --report out/holdout-report.json --json
# ledger 只增不减（人工只读）
wc -l bench/fixtures/holdout.run.v1.ledger.jsonl
```

- [ ] plan 的 `status` 与 dataset 里实际的 holdout 对象**一致**（`collected` 必须有对象，`declared` 必须没有）
- [ ] 每个 holdout `familyId` 都不在任何 dev 清单 / 任何 bench manifest 里
- [ ] 每个 holdout 对象的 `sha256` 与 dev 照片不重复（`duplicate-photo-hash-across-splits`）
- [ ] `expectedDims` 有来源说明（`scaleReferenceNote` 写清标尺或测量依据）
- [ ] `--run-id` 是新的（第二次同 id 会 exit 2）
- [ ] 报告 `verdict` 与退出码一致；`holdout-not-collected` 时报告里没有任何分数
- [ ] 结论文案用的是 `bench-passed` / `scale-passed` / `blind-test-passed` 中**正确的那一层**
