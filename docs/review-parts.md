# review-parts：逐零件视觉证据 + 物理假设复核

`review-parts` 把已有的本地证据审计、局部外观比对与 Phase 34 的逐细节照片扫描、逐零件假设审阅、隐藏同姿态试换串联成一条**只读**复核流水线。它输出结构化 JSON，不修改模型，不确认假设，不改变 `diff` / `validate` 的任何判定，也不访问浏览器或网络。

## 命令

```bash
node cli/brickkit.mjs review-parts <model.brick.json> \
  --photos <photos.json> \
  --dir <photos-root> \
  [--observations <obs.json>] \
  [--regions <regions.json>] \
  [--parts-dir <custom-root>] \
  [--max-trials 24] \
  [--pretty]
```

`node cli/brickkit.mjs review-parts --help` 以 JSON 返回完整用法、退出码、字段与局限声明；`node cli/brickkit.mjs --help` 也包含该命令摘要。

### 参数

| 参数 | 必需 | 含义 |
| --- | --- | --- |
| `<model.brick.json>` | 是 | 待复核的 brickbuild 模型文件。 |
| `--photos <photos.json>` | 是 | 照片清单；`detail` / `module` / `interior` 条目会做本地原图校验。 |
| `--dir <photos-root>` | 是 | 照片根目录。相对路径防逃逸（含符号链接/目录联接），并按清单里的 `sha256` 做逐文件字节校验。 |
| `--observations <obs.json>` | 否 | 观察清单，参与 `auditLocalEvidence` 的关联审计。 |
| `--regions <regions.json>` | 否 | 人工标注的局部色块数组 `[{photoId, partId, rectNorm:[x,y,w,h]}]`，坐标为原图左上角归一化值。引用不存在的照片/零件、非法矩形或非本地照片类型都会在下游处理前失败。 |
| `--parts-dir <custom-root>` | 否 | 模型专用零件库目录；CLI 会按既有规则与全库目录合并，编号冲突会按已有用法错误退出。 |
| `--max-trials <n>` | 否 | 物理试换次数上限，整数 `0..100`，默认 `24`。越界、非整数、空值均按用法错误（退出码 2）处理。 |
| `--pretty` | 否 | 美化 JSON 输出；默认紧凑单行输出。 |

## 输出

顶层结果固定带 `format: "brickkit-part-review/1"`：

- `ok`：没有任何输入/完整性/审计/扫描/审阅/试换错误时为 `true`。存在待处理 `actions` 不影响 `ok`。
- `errors` / `warnings`：顶层数组是**去重后的唯一 issue**，带 `stage` 字段。审阅阶段从 `audit` / `scan` / `appearance` 原样回传的 issue 会归回原始阶段，只计一次；真正的审阅原生 issue 按 `source` / `partId` / `photoId` / inventory item / region / `priority` / 阶段区分。`stats.repeatedIssuesSuppressed` 与逐阶段 `repeatedWarnings` / `repeatedErrors` 记录被合并的重复数。
- `stats`：全局计数、按阶段计数（`warningsByStage` / `errorsByStage` 为顶层数组中的唯一计数，`rawWarningsByStage` / `rawErrorsByStage` 为各阶段原始报告计数，`propagatedWarningsByStage` / `propagatedErrorsByStage` 为审阅回传的上游计数）、各阶段原始 stats 摘要、动作数（`requestedActions` / `appliedActions=0`）、试换数（`physicalTrials` / `physicalEvaluatedTrials`）与 `noTrialsEvaluated`。
- `stages`：显式阶段边界，每阶段均有 `status`（`passed` / `failed` / `skipped` / `not-requested`）、`ok`、`rawErrors` / `rawWarnings`（原始报告数）、`errors` / `warnings`（顶层唯一贡献数）、`propagatedErrors` / `propagatedWarnings` 与 `repeatedErrors` / `repeatedWarnings`；跳过时给出 `reason`。任一阶段 `ok=false`（含 `physical`）都会让顶层 `ok=false`。
- `actions`：`buildPartReview` 产生的**建议动作**，仅列出，不执行。
- `requests` / `parts`：逐零件物理假设请求、审阅后的零件视图；`parts` 使用 `buildPartReview` 输出的 `partId` / `part` 字段。
- `photos`：**只列局部照片**，按 `photoId` 把审计行、文件完整性、`buildPartReview` 的逐照片审阅摘要和 `scanDetailPhotos` 的细节扫描摘要合成一行；包含 `id` / `kind` / `partIds` / `fileIntegrity` / `linkCount` / `linkedPartIds` / `overbroad` / `flags` / `duplicateOf` / `duplicateCount` / `visibleEvidence` / `scan` / `review`。`scan` 是紧凑摘要，保留 `rectNorm` / `topTieCount` / `reasons` / 候选的 `comparisonOnly`，并把过长的候选/理由数组截断为前 12 条，用 `candidateCount` / `candidatesTruncated` / `reasonsTruncated` 记账；完整报告只在 `scan` 顶层保留一份。
- `scan`：细节扫描原始报告，附 `stage` 与阶段状态。
- `physical`：独立的物理试换报告（`format: "brickkit-part-review-physical/1"`），含 `trials` / `stats` / `errors` / `warnings`，以及 `partHypotheses`（按 `partId` 与候选件号 `(partId, candidate)` 关联 `trialSubstitutions` 的 `status` / `reasons`，未试到则标 `untested`）。`noTrialsEvaluated=true`（或 `trialEvaluation.reasonCode='no-trials-evaluated'`）表示本次没有实际执行任何试换，只保留基线检查与预检结论，不得把任何 `feasible` 当成通过证据。
- `fileIntegrity`：`verifyLocalPhotoFiles` 的原始结果，区分 `metadata-only` / `on-disk-sha256`、`verified` / `hash-mismatch` / `missing` / `path-escape` 等状态。
- `scopeAndLimitations`：只读、无确认、无全局打分、无几何确认、无浏览器/网络的显式声明。

### 阶段与 fail-closed

流水线按以下顺序执行，任一阶段出现 error 即停止后续依赖阶段，并在 `stages` 中标记 `skipped` 与原因；错误不会静默吞掉：

1. `inputs`：模型/照片清单/必需目录/目录目录/max-trials 与 regions 结构校验。
2. `integrity`：`verifyLocalPhotoFiles`。缺文件、哈希不匹配、路径逃逸一律判 error。
3. `audit`：`auditLocalEvidence` 的局部证据关联审计。
4. `appearance`：仅当提供 `--regions` 时调用 `compareLocalAppearance`；未提供时标 `not-requested`。
5. `scan`：`scanDetailPhotos`，对 detail 照片做单零件细节估计。
6. `review`：`buildPartReview` 生成逐零件假设与建议动作。
7. `physical`：`trialSubstitutions` 生成隐藏同姿态试换报告。

## 退出码

| 码 | 含义 |
| --- | --- |
| `0` | 复核流程完成，即使产生了待处理动作或警告。 |
| `1` | 任一阶段 error、SHA-256 不匹配、输入语义错误，或核心模块不可用。 |
| `2` | 用法错误：缺少参数、路径不存在、JSON 结构不符、`--max-trials` 越界等。 |

结果 JSON 通过 stdout 完整写入后才设置退出码；输出可被管道或重定向完整接收。命令不写任何默认文件。

## 范围与局限

- 只按**单零件局部照片**做细节估计，不外推为整机真实外观；不提供全局分数，也不修改任何已有全局分数。
- 物理假设只在**隐藏的同姿态**下试换零件，不是真实装配运动、受力或公差仿真。
- `status=feasible` / 被接受的假设仍是假设；不会写入 `status: "confirmed"`，不会回写模型。
- `noTrialsEvaluated=true` 时，基线校验和候选预检仍然保留，但没有候选完成实际隐藏同姿态试换，任何候选都不得视为已通过。
- 元数据关联、SHA-256 字节一致、局部色块外观比对通过都**不等于**三维几何确认。
- 不放松 `diff` / `validate` 的任何阈值或判定；本命令只产出复核证据与建议。

## 示例

```bash
# 1) 只读复核：必填参数 + 本地原图校验
node cli/brickkit.mjs review-parts out/model.brick.json \
  --photos out/photos.json --dir out/photos --pretty > review.json

# 2) 带人工色块与专用零件库，限制试换预算
node cli/brickkit.mjs review-parts out/model.brick.json \
  --photos out/photos.json --dir out/photos \
  --observations out/observations.json \
  --regions out/regions.json \
  --parts-dir out/parts-pack --max-trials 12 > review.json
```

`--parts-dir` 的目录结构与全库合并规则见 `cli/brickkit.mjs --help` 中的说明；它与其它命令共用同一套目录目录加载逻辑。
