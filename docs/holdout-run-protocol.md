# 一次性 Holdout 盲测运行协议（`brickkit-holdout-plan/1` / `brickkit-holdout-report/1`）

本文件定义 BrickKit 的最小盲测协议：怎么声明留出集、怎么跑一次、怎么记账、怎么读结论。

- 判定实现：[`src/core/optimize/holdout.js`](../src/core/optimize/holdout.js)
- 运行器：[`tools/eval-holdout.mjs`](../tools/eval-holdout.mjs)
- 清单字段：[eval-dataset-schema.md](eval-dataset-schema.md) §10
- 诚实 pending 夹具：[`bench/fixtures/holdout.plan.v1.json`](../bench/fixtures/holdout.plan.v1.json)（空 families）
- 空账本夹具：[`bench/fixtures/holdout.run.v1.ledger.jsonl`](../bench/fixtures/holdout.run.v1.ledger.jsonl)（0 字节）

---

## 0. 一句话前提：`pending ≠ pass`（并且 `partial ≠ pass`）

**没有采集到真实留出数据时，机器结论必须是 `holdout-not-collected`，退出码 4。**
「有一份 plan 文件」「跑过一次 eval-holdout」「ledger 里有一行」都不构成通过证据——
只有「已采集 + 交叉验证一致 + 一次性凭据完整 + 预测逐对象绑定正确 + 四道门（件级真值 / 尺度 / 轮廓 / 结构）全跑全达标」
才可能得到 `blind-test-passed`。

同理，**跳过轮廓对账（`--no-diff`）跑出来的结论最多是 `partial-evaluation`（exit 3）**，
不是失败，也**不是**通过证据；它不是 `blind-test-passed`，不得写进任何「盲测通过」的结论。

当前仓库状态就是 pending：`holdout.plan.v1.json` 的 `families` 是空数组，`eval-holdout` 只能 exit 4。
这不是能力缺陷的掩盖，而是如实状态；要消灭它只能去采集真实留出实物。

---

## 1. 四层结论，不许互相冒充

| 结论 | 谁产生 | 证明什么 | 不证明什么 |
|---|---|---|---|
| `bench-passed` | `bench/run-photo-benchmark.mjs` 对冻结 manifest | 已知模型的冻结基准**没有退化** | 不证明真实照片自动复原正确，也不证明绝对尺度正确（`diff` 打分会按掩膜面积比缩放，均匀偏小的模型照样高分） |
| `scale-passed` | `evaluateScaleGate` / `evaluateScaleBundle`（CLI scaffold、photo-loop validate、bench `expectation.scale`） | 产物 bbox 与独立锚（声明值 / `expectedDims` / 基准真值）逐轴落在 ±15%、体积比 ≥ 0.55 | 不证明零件正确，也不证明没有对 dev 过拟合 |
| `partial-evaluation` | `tools/eval-holdout.mjs` 在合法 `collected` 状态下评估，但跳过了轮廓对账（`--no-diff`） | 仅此：件级真值与尺度两道门跑过且达标；**轮廓外观没评过** | 不证明轮廓外观达标，因此**不得**当作 `blind-test-passed` |
| `blind-test-passed` | **只有** `tools/eval-holdout.mjs` 在合法 `collected` 状态下完成**完整**评估（未跳门） | 在从未参与调参的留出实物上，件级 F1 / 轮廓 / 绝对尺度同时达标 | 不证明泛化到其他实物类别，也不证明第三方能盲拼 |

同一轮里四者可以各不相同，报告必须分开写。写「基准通过」时不要顺手说「盲测通过」；
写 `partial-evaluation` 时只能写「部分评估」，不能写成通过。

---

## 2. 四个文件的角色

| 文件 | schema | 谁写 | 说明 |
|---|---|---|---|
| dataset 清单 | `brickkit-eval-dataset/1` | 人工 | **已采集**的对象。holdout 对象与 dev 对象不能同 family。 |
| holdout plan | `brickkit-holdout-plan/1` | 人工 | **计划采集**的 family 与封存信息。未采集时 `families: []`、`status: "declared"`。 |
| ledger | `brickkit-holdout-run/1`（JSONL） | **只能**由 `eval-holdout` 追加 | 一行 = 一次已完成的评估（含 `partial-evaluation`）。人工只读，不写。 |
| report | `brickkit-holdout-report/1` | `eval-holdout` | 每次运行的完整判定结果（含 pending / blocked 分支）。 |
| 预测清单 | 无独立 schema（`{"predictions":{...}}`） | 人工 | `--pred-manifest` 的输入：逐对象指定预测模型（多对象 holdout 必填）。 |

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
  --report /tmp/bk-holdout-pending.json --json
# → exit 4，report.verdict = "holdout-not-collected"，report.results = []，ledger 不写一行

# 2) 采集完成后的正式评估（必须给 pred 与一次性 runId）
node tools/eval-holdout.mjs \
  --dataset bench/fixtures/dataset.holdout.v1.json \
  --plan bench/fixtures/holdout.plan.v2.json \
  --pred out/candidate.brick.json \
  --run-id holdout-run-2026-12-10-a \
  --report /tmp/bk-holdout-report.json
# → exit 0 = blind-test-passed / exit 1 = blind-test-failed 或数据阻断

# 3) 多对象 holdout：必须 --pred-manifest 逐对象绑定（单个 --pred 只能绑单对象）
node tools/eval-holdout.mjs \
  --dataset bench/fixtures/dataset.holdout.v2.json \
  --plan bench/fixtures/holdout.plan.v2.json \
  --pred-manifest out/predictions.manifest.json \
  --run-id holdout-run-2026-12-11-a \
  --report /tmp/bk-holdout-report-2.json
# → exit 0 全部门跑完且达标 / exit 1 未达标或数据阻断 / exit 2 预测绑定缺漏·多余·无效或两参数互斥

# 4) 只跑件级真值 + 尺度（--no-diff）：结论最高 partial-evaluation
node tools/eval-holdout.mjs \
  --dataset bench/fixtures/dataset.holdout.v2.json \
  --plan bench/fixtures/holdout.plan.v2.json \
  --pred-manifest out/predictions.manifest.json \
  --run-id holdout-run-2026-12-11-b \
  --no-diff --report /tmp/bk-holdout-report-3.json
# → exit 3 partial-evaluation（不是 blind-test-passed）/ exit 1 blind-test-failed（失败原因照旧保留）
```

### 4.0.2 报告输出路径：`--report` 必须显式给出（`eval-holdout` 与 `formal-holdout-run` 同一契约）

P54-9 起两个运行器都**没有默认报告路径**，也**绝不默认写仓库 `out/`**。`--report <file>` 必须由调用方显式指定，且：

| 情形 | 行为（`blockedBy.code` / 退出码 2，不读输入、不写任何字节） |
|---|---|
| 未给 `--report` | `report-required` |
| 指向仓库根或仓库 `out/`（含其中任何路径） | `report-protected` |
| 目标文件已存在（包括已有报告/预检报告/任何产物） | `report-exists`（拒绝覆盖） |
| 目标父目录不存在，或父路径不是普通目录/是符号链接 | `report-parent-missing` / `report-parent-not-directory`（不递归建父目录） |
| 祖先链中的符号链接/junction 把真实路径折回仓库根或仓库 `out/`（含其子目录） | `report-protected`（以 `realpath` 后的真实路径二次判定） |

该检查先于任何输入读取（`dataset`/`plan`/`pred`/`ledger`）与任何写入，故被拒时既不落报告也不碰 ledger。
输出路径会先经 `realpath` 摊平祖先链再判定是否落在受保护目录；父目录自身是符号链接的也照旧拒。
`--dry-run` 预检报告受同一约束：它同样不能默认写进仓库 `out/`，也不能覆盖已有文件。

#### 4.0.3 objectId 输出边界：`object-id-unsafe`（失败关闭，不写任何字节）

holdout 对象的 `objectId` 会被直接用作轮廓对账的输出目录名（`<报告同目录>/<objectId>-diff/`）。
含路径分隔符、`..`、盘符或绝对路径前缀的值会把 diff 产物写到报告目录**之外**（路径穿越）。
因此 `runHoldout` 在评估开始前对全部 holdout 对象 id 做局部边界检查（白名单：字母/数字/点/下划线/连字符，
不得以点结尾；这是运行器自身的边界防御，不改动 dataset schema，也不替代 `validateDataset`）：

- 任一 id 不合法 → exit 2 结构化错误 `object-id-unsafe`，**不写报告、不写 ledger、不产生任何 diff 产物**
  （失败关闭发生在任何字节写出之前）；编程调用返回 `{ exitCode: 2, report: null, reportFile: null, error }`，
  CLI 在 stderr 打印同一 code 后 exit 2，`formal-holdout-run` 原样上抛。
- 另：真值文件（`truth.modelPath`）读不到时不再裸抛 ENOENT（会带绝对路径与调用栈溢出到 CLI），
  而是与「无真值」同分支处理：按 `rubric.requireTruthModel` 判定，并在 `results[].notes` 留 `truth-unreadable`。

### 4.0 预测绑定：`--pred` 还是 `--pred-manifest`

多对象 holdout 里把同一份预测套给每个对象，等于拿 A 的预测给 B 打分——报告里有分数，实际什么都没评估。
因此预测必须**逐对象绑定**：

| 情形 | 用哪个 | 行为 |
|---|---|---|
| holdout 只有 1 个对象 | `--pred <model.brick.json>`（沿用旧写法） | 绑定到该对象；`report.model` 为 `{path,digest}`、`predManifest` 为 `null` |
| holdout 有多个对象 | `--pred-manifest <file>`（**必须**） | 每个对象必须恰好一条预测；缺漏/多余都不行 |
| 两参数同时给 | — | **互斥**：exit 2 `pred-and-pred-manifest-mutually-exclusive`（与数据集是否 pending 无关） |
| 多对象却只给 `--pred` | — | exit 2 `pred-manifest-required-for-multi-object` |
| 零/单对象却没给可用的 `--pred` | — | exit 2 结构化 `pred-missing`（不抛 TypeError，不泄漏调用栈） |

预测清单格式（`--pred-manifest` 的文件内容）：

```json
{
  "predictions": {
    "space-cruiser-01-r1": "candidates/space-cruiser-01-r1.brick.json",
    "walker-02-r1": "candidates/walker-02-r1.brick.json"
  }
}
```

- 键是 `dataset.objects[].objectId`（holdout 对象），值是该对象的预测模型路径；其他顶层字段被忽略。
- `--pred-manifest` / `--pred` 的**参数本身**按仓库根解析（与其他 CLI 参数一致）；
  清单内的**枚举值**若为相对路径，按**清单文件所在目录**解析（不是仓库根，也不是 cwd）。
- 绑定解析只读清单与预测文件：**不读任何真值**（`truth.modelPath`），也**不写 ledger**。
  缺漏/多余/无效预测一律在读真值**之前**以 exit 2 拒绝：

| `blockedBy.code` | 含义 |
|---|---|
| `pred-and-pred-manifest-mutually-exclusive` | 两个参数同时给出 |
| `pred-manifest-required-for-multi-object` | 多对象 holdout 只给了 `--pred` |
| `pred-manifest-unreadable` | 清单文件读不到 / 不是合法 JSON |
| `pred-manifest-invalid` | 形状不是 `{"predictions":{"<objectId>":"<非空路径>"}}` |
| `pred-mapping-missing` / `pred-mapping-extra` / `pred-mapping-mismatch` | 预测表与 holdout 对象不一一对应（`blockedBy.missing` / `blockedBy.extra` 点名） |
| `pred-missing` | 零/单对象且没有可用的 `--pred`（结构化用法错误；失败原因只有 code + 描述，不携带路径） |
| `pred-unreadable` | 某个对象的预测文件读不到 / 不是合法 JSON（`blockedBy.objectId` 点名；`blockedBy.path` 记录**清单/参数里的声明值**，不回显解析后的绝对路径） |
| `pred-invalid-model` | 预测不是可计算的 `.brick.json` 模型（最低结构检查不过；见 §4.0.1：`blockedBy.objectId` / `path` / `details.index` / `details.field` 点名） |

**错误消息脱敏口径（两个 holdout 运行器一致）**：所有 fs / JSON 读取失败（dataset / plan / 预测清单 /
预测文件 / ledger 坏行 / `--rubric`）的消息都是**稳定的原因码描述**，形如
`dataset 无法读取（ENOENT）：系统错误详情已省略`——只含 label 与原因码
（`ENOENT` / `EISDIR` / `EACCES` / `EPERM` / `json-parse` / `io-error`），
**绝不包含** `err.message` 原文或任何绝对路径；定位信息由报告里本就存在的用户参数回显字段
（`dataset.path` / `plan.path`）与行号 / objectId / 声明路径等有界上下文承担。

CLI 对两参数互斥会在参数校验阶段直接 exit 2 并打印用法（不写报告、不碰 ledger，与缺失 `--dataset`/`--plan` 一致）；
其余绑定错误由 `runHoldout` 写一份 `verdict: 'holdout-blocked'` 的报告后 exit 2。两种情况都不入账。

#### 4.0.1 预测模型的最低结构检查（`validatePredictionModelShape`）

「是 JSON 对象」不够：`{}`、`{parts:[]}`、`{parts:"not-an-array"}` 都能过那一关，然后一路读真值、
跑评测得出一个没有意义的 0 分（真值白暴露一次）；`{parts:[null]}` 更会在评测里直接 TypeError 崩掉。
所以 `--pred` 与 `--pred-manifest` 两条路径读进预测后，都在读真值**之前**先过最低结构检查；
不过即 exit 2 `pred-invalid-model`、不写 ledger、`results: []`。

检查口径（对齐 `schema/brickbuild.schema.json` 的 parts 条目，取**最低**必要条件）：

| 层级 | 要求 |
|---|---|
| 顶层 | JSON 对象；`parts` 是**非空**数组（空数组 = 什么都没预测，0 分不是结果） |
| 每件 | JSON 对象，含：`id` 非空字符串且不重复、`part` 非空件号字符串、`color` 有限数字、`at` 是 3 个有限数字 `[x, 层, z]` |
| 可选字段（写了的才算） | `rot` 有限数字、`up` ∈ `+y/-y/+z/-z/+x/-x`、`snot` 整数 |

**不检查**（那属于评分/审计，不属于结构）：件号是否在目录里、颜色是否在色表里、`at` 是不是整数层/合法落点、
朝向是否物理成立、件数/位置是否对得上真值、任何评分高低；`step` / `status` / `evidence` 等不影响计算的字段也不要求。
也就是说：结构合法但物理评分低的预测照常进入评测并如实得低分（exit 1 / 3），不会被当成用法错误拒绝。

失败时 `blockedBy` 形如：

```json
{ "code": "pred-invalid-model", "objectId": "walker-02-r1", "path": "out/candidates/walker-02-r1.brick.json",
  "details": { "index": 2, "field": "at" }, "msg": "…parts[2].at 必须是 3 个有限数字的 [x, 层, z]（收到 …）…" }
```

`details.index` 是出错件在 `parts` 里的下标（顶层错误为 `null`），`details.field` 是出错字段
（`''`（顶层对象本身）/ `parts` / `id` / `part` / `color` / `at` / `rot` / `up` / `snot`）。
坏对象排在 `parts` 数组最后也照常被抓到（不会只查前几件）；`blockedBy.objectId` 指出是哪个 holdout 对象的预测坏了。

### 4.1 退出码语义（固定，不要另立）

| 退出码 | 报告 `verdict` | 含义 |
|---|---|---|
| `0` | `blind-test-passed` | **完整**留出评估完成（四道门都跑了）且全部门槛达标。**这是唯一允许说「盲测通过」的情形。** |
| `1` | `holdout-blocked` / `blind-test-failed` | 清单有 error、分组泄漏、跨基准泄漏，或评估未达标。区别看 `blockedBy`：有它就是「数据坏了/泄漏了」，没有才是「跑了但没达标」。 |
| `2` | `holdout-invalid-plan` / `holdout-already-consumed` / `holdout-blocked` | 参数或 schema 错误、预测绑定缺漏/多余/无效/互斥/缺失（`pred-missing`）、plan 与 dataset 交叉验证不一致、缺少 `--pred`/`--pred-manifest`/`--run-id`、ledger 损坏、runId 或 family 已被消费、报告路径缺失/指向仓库 `out/`/已存在（§4.0.2）、objectId 不能安全用作 diff 输出目录名（`object-id-unsafe`，§4.0.3；此情形不写任何字节）。所有读取失败的错误消息均为脱敏后的原因码描述，不含绝对路径（§4.0）。 |
| `3` | `partial-evaluation` | 评估跑完但**跳过了轮廓对账**（`--no-diff`），且已判定的门全部达标。不是失败，也**不是**正式通过：退出码刻意与 `0` 分开，使脚本没法把部分评测当成盲测通过。 |
| `4` | `holdout-not-collected` | holdout 尚未采集。**这是默认诚实结论，不是失败**，重跑多少次都不会改变。 |

### 4.1.1 失败 / 部分 / 成功 三档语义（对照）

| 档 | 条件 | `verdict` | 退出码 | 写 ledger |
|---|---|---|---|---|
| 失败 | 任一**已判定**条件不达标（无论 diff 是否跑过） | `blind-test-failed` | `1` | 是（消耗 runId / family） |
| 部分 | `--no-diff` 跳过轮廓对账，其余已判定条件全达标 | `partial-evaluation` | `3` | 是（同样消耗） |
| 成功 | 未跳门且全部门槛达标 | `blind-test-passed` | `0` | 是 |

- `--no-diff` **永远**到不了 `blind-test-passed`：判词固定为 `partial-evaluation`，`report.verdictNote` 写明原因，
  `report.evaluation = { diffEnabled: false, scope: 'partial', missingGates: ['diff'] }`。
- `--no-diff` 下如果零件 F1 / 尺度等已判定条件不达标，结论是 `blind-test-failed`（exit 1），
  **失败原因照旧保留在 `results[].reasons`**（并额外附 `verdictNote` 点明 diff 被跳过）——不能用「只是部分评测」掩掉失败。
- 跳过的门在行内显式留痕：`results[].diff = { score: null, skipped: 'no-diff' }`，不是静默缺字段。
- 部分评测仍是**一次真实消耗**：真值已被暴露给该次结果，所以照样写 ledger、照样占用 `runId` 与 `family`（见 §5.2）。
- CLI 人读输出在 `--no-diff` 下**不会**逐行孤立地写「通过」：先打一行
  `逐对象（--no-diff：轮廓对账未执行，「条件达标」≠ 通过）：`，达标的行写「条件达标（轮廓未评）」，
  未达标的行写「未通过（原因）」。完整评估（`scope: 'full'`）时才写「通过」。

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

评估路径（进入结果计算后）额外字段：

```json
{
  "runId": "holdout-run-2026-12-11-a",
  "evaluation": { "diffEnabled": false, "scope": "partial", "missingGates": ["diff"] },
  "model": null,
  "predManifest": { "path": "out/predictions.manifest.json", "digest": "…" },
  "predictions": [
    { "objectId": "space-cruiser-01-r1", "declared": "candidates/space-cruiser-01-r1.brick.json",
      "path": "out/candidates/space-cruiser-01-r1.brick.json", "digest": "…", "source": "pred-manifest" }
  ],
  "verdict": "partial-evaluation",
  "verdictNote": "partial-evaluation：本次跳过了轮廓对账（--no-diff），…",
  "ledger": { "file": "…", "appended": true },
  "results": [
    { "objectId": "space-cruiser-01-r1", "familyId": "space-cruiser-01",
      "prediction": { "objectId": "space-cruiser-01-r1", "declared": "…", "path": "…", "digest": "…", "source": "pred-manifest" },
      "ok": true, "reasons": [], "partF1": 1, "scale": { "ok": true }, "diff": { "score": null, "skipped": "no-diff" } }
  ]
}
```

| 字段 | 说明 |
|---|---|
| `evaluation` | `{ diffEnabled, scope, missingGates }`：`scope: 'full'` 才是完整评估；`--no-diff` 时固定为 `{ diffEnabled: false, scope: 'partial', missingGates: ['diff'] }` |
| `model` | 单 `--pred` 时 `{ path, digest }`；`--pred-manifest` 模式为 `null` |
| `predManifest` | 清单模式 `{ path, digest }`；单 `--pred` 时为 `null` |
| `predictions` | 逐对象绑定：`[{ objectId, declared, path, digest, source }]`（`source`：`pred` 或 `pred-manifest`；`declared`：清单/参数里写的原值；`path`：解析后的统一展示路径） |
| `results[].prediction` | 该行实际使用的预测，与 `predictions` 中对应项逐字相同 |
| `verdictNote` | `partial-evaluation` 或 `--no-diff` 失败时的说明文案；完整评估时不出现 |

`path` 的展示口径（报告与 ledger 共用同一函数，保证两处逐字一致）：文件在仓库内 → 仓库相对路径；在仓库外（例如临时目录）→ 绝对路径；均用 `/` 分隔。
`digest` = 对**解析后的模型 JSON** 取 sha256（与单 `--pred` 的 `modelDigest` 同一口径），用于事后核对「这份预测到底是不是当时那一份」。

### 4.3 ledger 行（`brickkit-holdout-run/1`，JSONL）

只有真正完成一次评估（exit 0 / 1 / 3）才追加；绑定失败、待采集、被拒的重放都不写。每行：

```json
{
  "schema": "brickkit-holdout-run/1",
  "runId": "holdout-run-2026-12-10-a",
  "at": "2026-12-10T10:12:33.001Z",
  "verdict": "blind-test-failed",
  "evaluation": { "diffEnabled": true, "scope": "full", "missingGates": [] },
  "datasetId": "dataset.holdout.v1",
  "planId": "holdout.plan.v2",
  "datasetDigest": "…",
  "datasetBlob": { "...": "整份清单快照" },
  "planDigest": "…",
  "planBlob": { "...": "整份方案快照" },
  "rubricDigest": "…",
  "rubric": { "...": "本次口径" },
  "model": null,
  "predManifest": { "path": "out/predictions.manifest.json", "digest": "…" },
  "predictions": [
    { "objectId": "space-cruiser-01-r1", "declared": "candidates/space-cruiser-01-r1.brick.json",
      "path": "out/candidates/space-cruiser-01-r1.brick.json", "digest": "…", "source": "pred-manifest" }
  ],
  "modelDigest": null,
  "modelPath": null,
  "familyIds": ["space-cruiser-01"],
  "objectIds": ["space-cruiser-01-r1"],
  "results": [{ "objectId": "space-cruiser-01-r1", "ok": false, "prediction": { "objectId": "space-cruiser-01-r1", "declared": "candidates/space-cruiser-01-r1.brick.json", "path": "out/candidates/space-cruiser-01-r1.brick.json", "digest": "…", "source": "pred-manifest" }, "reasons": ["diffScore 0.58 < 0.6"], "partF1": 0.91, "scale": { "ok": true }, "diff": { "score": 0.58 } }]
}
```

- `evaluation` / `predictions` / `model` / `predManifest` / `results` 与同一次运行报告里的同名字段**逐字相同**（同一对象写入两处）。
- 单 `--pred` 时 `model`、`modelDigest`、`modelPath` 三条记录同一份预测（兼容旧字段）；
  `--pred-manifest` 模式这三位为 `null`，逐对象绑定看 `predictions` 与 `results[].prediction`。
- `verdict` 会取 `partial-evaluation`（`--no-diff` 且已判定条件全达标）；它同样是一行已消耗记录，见 §5.2。

存整份 dataset/plan 快照是为了**可复算**：日后要核对「当时到底是哪一版清单、哪一套口径」，
不必依赖工作树当时的未提交状态。

**已知限制（未在本阶段修复，也不假装已解决）**：ledger 没有密码学身份绑定（无 HMAC/签名/带密钥的运行回执）。
能自算 `datasetDigest` / `planDigest` / `rubricDigest` / 预测 `digest` 的人也能手写一份「自洽」的 ledger 行；
目前的保护只是 append-only 约定 + `loadLedger` 对坏行 exit 2 + `runHoldout` 只追加。
真正解决需要新协议（带密钥的签名），不在本轮范围内；在那之前，ledger 只能当操作审计记录，不得作密码学来源证明。

**P54-10 补充（正式门禁侧的来源边界，无密钥、只读、fail closed）**：`tools/formal-release-check.mjs` 现在把
「有分无账」变成必然失败——凡 verdict 为 `blind-test-passed` / `partial-evaluation` 的 holdout 报告，必须：
带非空 `runId`；ledger 里存在同 `runId` 的 `brickkit-holdout-run/1` 行（且不重复）；行内 `verdict` /
`datasetDigest` / `planDigest` / `rubricDigest` 与报告逐字一致；行内 `datasetBlob` / `planBlob` 能自算出对应
digest；报告声明的 `dataset.digest` / `plan.digest` 与本次门禁实际读到的 dataset / plan 文件内容一致。
违反即 blind 门 failed（`holdout-ledger-*` / `holdout-report-*`），release-blocked exit 1。这只是把伪造
成本从「一份报告」提高到「报告 + 账本行 + 清单/方案四处逐字自洽」；能同时改写全部证据文件的人仍可
伪造一致证据，上述密码学限制不变。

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
- **`partial-evaluation`（`--no-diff`）也算一次真实消耗**：那一次已经把真值暴露给了结果（件级 F1 / 尺度已可读），
  所以它照样写 ledger、照样占用 `runId` 与 `family`。换一个 `runId`、或换一份预测清单（改了映射），
  都不能对同一 family 再跑一次——重放保护看的是 ledger 里的 `familyIds`，不是预测长什么样。
- 反过来，**绑定失败（exit 2）不是一次消耗**：缺漏/多余/无效预测根本还没读真值，所以 ledger 不写一行。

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
node tools/eval-holdout.mjs --dataset <ds.json> --plan <plan.json> --report /tmp/bk-holdout-report.json --json
# ledger 只增不减（人工只读）
wc -l bench/fixtures/holdout.run.v1.ledger.jsonl
```

- [ ] plan 的 `status` 与 dataset 里实际的 holdout 对象**一致**（`collected` 必须有对象，`declared` 必须没有）
- [ ] 每个 holdout `familyId` 都不在任何 dev 清单 / 任何 bench manifest 里
- [ ] 每个 holdout 对象的 `sha256` 与 dev 照片不重复（`duplicate-photo-hash-across-splits`）
- [ ] `expectedDims` 有来源说明（`scaleReferenceNote` 写清标尺或测量依据）
- [ ] 多对象 holdout 用 `--pred-manifest`，且 `predictions` 与 holdout 对象一一对应（缺漏/多余/无效都是 exit 2，不写 ledger）
- [ ] 每份预测都是结构合法的 `.brick.json`（`parts` 非空数组，每件有 `id` / `part` / `color` / `at`）；结构非法是 exit 2 `pred-invalid-model`，不能当成「跑了但得 0 分」
- [ ] 测试夹具借仓库的合成照片/示例模型时必须标 `sourceType` / `plannedSourceType: synthetic-render`，不得标 `real-photo`
- [ ] 报告 `evaluation.scope` 为 `full` 才能说盲测通过；`--no-diff` 只能是 `partial-evaluation`（exit 3），不能写成通过
- [ ] `predictions[].path` / `digest` 在报告与 ledger 里逐字一致，且 `digest` 指向真正被读的那份模型
- [ ] `--run-id` 是新的（第二次同 id 或同 family 会 exit 2）
- [ ] `--report <file>` 显式给出，且不指向仓库 `out/` / 不覆盖已有文件（否则 exit 2 `report-required` / `report-protected` / `report-exists`）
- [ ] 报告 `verdict` 与退出码一致；`holdout-not-collected` 时报告里没有任何分数
- [ ] 结论文案用的是 `bench-passed` / `scale-passed` / `blind-test-passed` 中**正确的那一层**
