# Phase 34 独立验收记录（review-parts 跨阶段复核）

本记录只描述在**本地私有样本**上的最终实测。文档不复制原图、模型 JSON 或本机绝对路径；报告原件与日志仅保存在本地 `out/phase34-hy4/acceptance/`，不作为仓库数据发布。

## 验收范围

- 命令链路：`node cli/brickkit.mjs review-parts ...`，串联文件完整性、局部证据审计、可选外观区域、detail 扫描、逐零件审阅、隐藏同姿态物理试换。
- 数据边界：15 张 `detail/module/interior` 本地照片与 6 张其余照片（顶视/底视/普通 exterior）；模型 106 个零件。
- 输入保护：运行前后对模型、照片清单、观察清单、局部区域文件、照片根目录内声明照片、专用零件库文件逐一做 SHA-256 对照，34 个文件全部一致；未编辑输入、未生成补丁模型。
- 输出边界：只保存本地报告与测试日志；无网络、浏览器、外部 API、未授权上传；未改动实现/模型/全局构建或 git 状态。

## 可复现步骤

在仓库根目录执行（`--dir` 传本机照片根目录，文档不记录该绝对路径）：

```bash
# 1) 主链路（不带人工色块）
node cli/brickkit.mjs review-parts \
  out/flight1215-v5/flight.brick.json \
  --photos out/flight1215-v5/flight.photos.json \
  --observations out/flight1215-v5/flight.observations.json \
  --dir <本地照片根目录> \
  --parts-dir out/flight1215-v5/parts-pack \
  --pretty > out/phase34-hy4/acceptance/review-flight-main-final.json

# 2) 带人工局部色块的附加链路
node cli/brickkit.mjs review-parts \
  out/flight1215-v5/flight.brick.json \
  --photos out/flight1215-v5/flight.photos.json \
  --observations out/flight1215-v5/flight.observations.json \
  --dir <本地照片根目录> \
  --parts-dir out/flight1215-v5/parts-pack \
  --regions out/phase32-check/flight-two-views.json \
  --pretty > out/phase34-hy4/acceptance/review-flight-regions-final.json

# 3) Phase 34 定向测试与新增集成测试（串行）
node --test --test-concurrency=1 \
  test/detail-scan.test.mjs \
  test/trial-substitutions.test.mjs \
  test/part-review.test.mjs \
  test/review-parts-cli.test.mjs \
  test/phase34-review-integration.test.mjs
```

上述 `out/...` 输入属于本地私有样本，不在本文档内展开；`test/phase34-review-integration.test.mjs` 不依赖它们，也不依赖绝对路径、网络或浏览器。

## 最终实测结果

两次 CLI 均 `ok=true`、`errors=0`、退出码 0；顶层唯一 `warnings=96`（94 条局部证据审计警告 + 2 条物理范围警告），`repeatedIssuesSuppressed=94`。stages 中 `inputs/integrity/audit/scan/review/physical` 为 `passed`，未带 `--regions` 时 `appearance=not-requested`，带 `--regions` 时 `appearance=passed`。

### 警告去重（本次更新）

`buildPartReview` 会把 `audit` / `scan` / `appearance` 的 issue 原样回传并标记 `source`。runner 按原始阶段归并这些传播 issue，只保留顶层唯一一份；`review` 阶段的 94 条原始回传全部归回 `audit` 阶段，`review` 的唯一贡献为 0。逐阶段可同时读到 `rawWarnings` / `warnings` / `propagatedWarnings` / `repeatedWarnings`，全局可读 `rawWarningsByStage` / `warningsByStage` / `propagatedWarningsByStage` 与 `repeatedIssuesSuppressed`。

| 指标 | 主链路 | 带 regions |
| --- | ---: | ---: |
| 顶层唯一 warnings | 96 | 96 |
| repeatedIssuesSuppressed | 94 | 94 |
| audit 原始 / 唯一 warnings | 94 / 94 | 94 / 94 |
| review 原始 / 唯一 / 回传 warnings | 94 / 0 / 94 | 94 / 0 / 94 |
| physical 唯一 warnings | 2 | 2 |

### 数量与文件完整性

| 指标 | 主链路 | 带 regions |
| --- | ---: | ---: |
| 本地照片 / 非局部照片 | 15 / 6 | 15 / 6 |
| 已按 SHA-256 验证本地照片 | 15/15 | 15/15 |
| 哈希不匹配 / 缺文件 / 路径逃逸 | 0 / 0 / 0 | 0 / 0 / 0 |
| 模型零件 | 106 | 106 |
| 显式局部链接 | 378 | 378 |
| 未链接零件 | 2 | 2 |
| 观察清单条目 / 未显式链接的局部引用 | 23 / 2 | 23 / 2 |
| 零件状态（confirmed / inferred / uncertain） | 16 / 84 / 6 | 16 / 84 / 6 |

### 细节扫描、弃权与 overbroad

`scan` 对 9 张 detail 做真实解码，5 张 module 与 1 张 interior 保持 `context`，不做单件身份判断：

- `isolated=2`、`ambiguous=7`、`context=6`、`skipped=7`；扫描阶段无 error/warning。
- 7 张 `ambiguous` 是 abstain（例如多组件或背景不可判），不输出身份结论。
- `overbroadPhotos=9`，且 9 张全部是 **detail** 照片；module/interior 的 context 没有误标为 overbroad。`usableIndependentViews=0`，没有任何视角被用于自动身份确认。
- 这 9 张照片是“链接过多、不能归属到单个实例”，不是“照片错了”；15 张本地原图全部通过字节校验。

单张 `MVIMG_20261215_211723` 仍是重点人工复核对象：

- 显式链接 **38 个零件实例**，扫描为 `isolated`，`topTieCount=6`，12 个模型链接候选被标为 `comparisonOnly`，不作独立投票。
- `overbroad.flagged=true`，阈值为 2，`flags=["overbroad-group-citation"]`，`visibleEvidence.usableForIdentity=false`，`identityAccepted=false`。
- 主链路中 46 条 action 引用该照片，要求人工逐件补拍/消歧。
- `isolated` 只表示单件区域被找到，不表示隐藏件号、颜色或内部结构被确认。

### 物理试算结果（最终版）

最终报告的试算结果与早期“0 evaluated”版本不同，以本次重跑为准：

| 指标 | 主链路 | 带 regions |
| --- | ---: | ---: |
| `requests` / `uniqueTrials` | 2 / 2 | 2 / 2 |
| 请求目标 | `left-cheese`、`right-cheese`（原 `85984`） | 同左 |
| 唯一候选 | `3563` | `3563` |
| `evaluated`（实际执行试换） | 2 | 2 |
| `byStatus.feasible` | 2 | 2 |
| `byStatus.rejected` | 0 | 0 |
| `byStatus.unverified` | 0 | 0 |
| `noTrialsEvaluated` / `reasonCode` | false / null | false / null |
| `changedModelParts` / `appliedActions` | 0 / 0 | 0 / 0 |

两条请求分别是 `85984 → 3563`，候选类别明确为 `geometric-only`，来源为 `same-size-hidden`，理由是“目录候选的标准姿态凸点/底孔接口逐点一致，仅作同姿态实物测量假设，不确认身份”。目录几何候选池为 8，但只发出 2 条请求、每条仅 1 个候选，**没有连锁 geometry-only 填充**。

两条 trial 都是 `feasible`，理由为 `no-new-structural-issues;same-pose;direct-neighbors-preserved;snap-indices-valid`，直接邻居分别为 `left-cap` / `right-cap`。`feasible` 只表示隐藏同姿态替换未引入新的结构问题，**不是证据，不能用来替换或确认 `85984`**。物理阶段仅有两条范围警告：`baseline-scope` 与 `evidence-not-geometry`。

带 `--regions` 的附加链路中，2 个局部区域都参与比对：`consistent=1`、`uncertain=1`、`contradiction=0`、`identityAcceptedAny=false`，未产生显式区域矛盾。

## 新增确定性测试

`test/phase34-review-integration.test.mjs` 只使用临时目录内即时生成的合成 PNG、合成模型与仓库已跟踪目录；不读 private `out/`、不含绝对路径、不联网。四个用例：

1. **P34-E01**：一张 isolated detail 同时链接两个无关零件实例。断言 `isolated` 区域、`comparisonOnlyCount>0`、组照被标 `overbroad`、`usableForIdentity=false`、`identityAccepted=false`、人工消歧动作、`evaluated=0`、`noTrialsEvaluated=true`、无路径泄漏与输入不变。
2. **P34-E02**：真实物理拒绝。基线合法但替换后丢失直接邻居 `d`；全局校验仍通过时，`trialSubstitutions` 必须给出 `rejected` 且理由为 `lost-direct-connection`。
3. **P34-E03**：`maxTrials=0` 时基线仍校验，但 `evaluated=0`、`byStatus.feasible=0`，唯一 trial 为 `unverified`。
4. **P34-E04**：受控端到端。极小目录只含 `3022/85984/3563`，两个未锁定目标各只有唯一同尺寸候选 `3563`，有界预算 4。断言 runner 产生 2 条请求、`evaluated=2`、`feasible=2`、无 `rejected/unverified`、无连锁填充、`changedModelParts=0`、`appliedActions=0`、候选仍标 `geometric-only`、状态未变、目录无写入、结果确定。

第 4 个用例证明物理工作确实执行，同时保留“feasible 不是确认”的约束，没有为了通过而放宽断言。串行测试结果：`tests 53 / pass 53 / fail 0`。

## 范围与局限

- 所有 `actions` 都是人工复核建议；命令不写回模型、不把任何假设改成 `confirmed`、不改变 `diff`/`validate` 判定。
- 物理试换只做隐藏同姿态替换，不是真实装配运动、受力、公差或隐藏结构确认；`feasible` 即使出现也只是“本次未拒绝”。
- `85984 → 3563` 是几何同姿态假设，不是视觉证据；不得据此替换实物件号或声称已确认隐藏细节。
- 9 张 overbroad detail 与 38 链接照片说明证据归属不足，不能据此断定任何链接照片或模型零件“错误”。
- 区域比对只覆盖 2 个局部色块；1 个 `uncertain` 不等于矛盾，也不扩大为整机结论。
- 验证期间未编辑输入、实现模型或全局构建；本文档数字只对应最终重跑，后续代码变更需重新执行上述命令。
- 报告与日志仅保存在本地 `out/phase34-hy4/acceptance/`，不上传、不嵌入原始数据。
