# Phase 52C：固定白名单循环执行器与编排（session-cycle-executors）

> 本文档只描述 Phase 52C 新增的 `tools/session-cycle-executors.mjs` 与
> `test/phase52-executors.test.mjs`，不修改任何旧协议（`docs/photo-session-api.md`
> 等的既有语义全部保持不变）。

## 定位

把 Phase 43 补拍登记、Phase 50 零件复核与 Phase 51 全局装配候选串成一条**严格顺序、
可显式恢复**的人工确认循环。所有流程只生成审核草稿与任务状态：不自动确认身份、
不自动改模型、不改变物理/照片/发布门槛。

## 固定白名单与严格顺序

```
photo-register-retake -> photo-part-review -> review-global-assembly
```

- 前两步复用既有执行器（`tools/session-retake.mjs`、`tools/session-part-review.mjs`）；
  第三步是本模块新增的**只读**执行器 `createGlobalAssemblyReviewExecutor()`：
  参数仅 `mode`(bom|photo)/`maxTrials`(0..100)/`partNumbers`(仅 bom)，模型、清单、照片目录
  全部取自当前会话上下文，每次执行都通过 `loadFreshCorrectionContext` 重新取**新鲜 contexts**，
  结果恒为 `identityAccepted:false, applied:0`，行有界、路径清洗。
- `createCycleExecutors()` 返回恰好这 3 个 kind 的执行器映射，可直接注入
  `createSessionServer({ executors })` / `createTaskManager({ executors })`。

## 编排器 `createCycleOrchestrator({ tasks, store })`

| 方法 | 语义 |
|---|---|
| `enqueueStep(step, { idempotencyKey, params?, expect?, correctionKeys? })` | 显式入队一步（入口/恢复共用）。idempotencyKey 必填；参数白名单先行（400），严格顺序前置（409 `cycle-prerequisite-*`），`expect` 缺省=当前会话版本，不一致 409 `version-conflict`。 |
| `advance({ mode })` | 推进循环：每一步只在上一任务 `ok` 且其输入版本仍匹配当前版本时入队下一步；登记成功后以**刚刚重读的**当前版本（`store.getVersions()`，即 `/api/info` 同源）作为下一步 expect。`mode:'plan'` 只读推导不入队。 |
| `recordDecision({ decision, taskId, note?, by?, correctionKeys? })` | 确认/拒绝。只写 append-only `work/<id>/cycle/decisions.ndjson` 与可选 `corrections.resolution.ndjson` 行；**绝不写模型**。仅允许对最新全局复核任务、状态 ok、版本仍匹配时写入（拒绝跨版本确认 409）。 |
| `cycleStatus()` | 只读状态（= `advance({mode:'plan'})` + 当前决策）。 |

### 循环状态词表

`idle | retake-queued | retake-registered | recompute-queued | recomputed | needs-confirmation | confirmed | rejected | stale | interrupted | failed`

- `cancelled` 任务归入 `interrupted` 家族（`blocked.taskStatus` 保留 `cancelled`）。
- 任何模型/照片版本漂移都让整轮转 `stale`：旧候选、旧确认不能再显示为当前结论。

### 失败 / stale / interrupted 不自动重试

`advance()` 遇到非 ok 终态只返回 `blocked: { step, taskId, taskStatus, code, reason, recovery }`，
绝不自动重试。恢复 = 用**新的 idempotencyKey** 显式 `enqueueStep(...)`：

- failed / cancelled：在同一步显式重入队（前置仍需 ok + 版本匹配）。
- stale（版本漂移）：整轮失效，从 `photo-register-retake` 显式重开（漂移后旧轮的前置校验
  `cycle-prerequisite-stale` 会挡住同一步恢复）。

### 幂等

- 显式路径：相同 `idempotencyKey` 重复入队 → `duplicate:true` 返回既有任务。
- 自动路径：`advance()` 用派生键 `cycle:<step>:<前置任务id>`，同一步同一轮只入队一次，
  可安全重入。
- 决策：同一全局任务只允许一条决策；完全相同 → 幂等 duplicate，不同 → 409 `already-decided`
  （append-only 审计，不允许改写）。

### 决策文件格式（append-only ndjson）

```json
{"at":"…","seq":1,"session":"…","kind":"review-global-assembly","decision":"confirmed|rejected",
 "taskId":"task-000003","modelShaBefore":"…","modelShaAfter":"…","photoHashBefore":"…","photoHashAfter":"…",
 "note":"…","by":"…","correctionKeys":["…"],"decisionKey":"…"}
```

写入受 `cycle/.decisions.lock` 保护，seq 单调；note/by 做路径清洗与长度截断。
传 `correctionKeys` 时同步写 `corrections.resolution.ndjson`（confirmed→applied、rejected→rejected，
resolutionKey 幂等）。

## 安全字段（review-global-assembly 结果）

无论底层 solver 返回什么，任务结果只暴露有界白名单字段：`decision/bestId/best/rows(≤16)/
hypothesisCount/truncated/limitations(≤8)`；`identityAccepted` 强制 `false`、`applied` 强制 `0`；
所有字符串经路径清洗；原始帧、buffer、真值、私有路径一律不回传。

## 测试

`test/phase52-executors.test.mjs`（真实 `createSessionStore` + `createTaskManager`，
重实现按既有注入接口替换）覆盖：白名单与固定顺序、参数白名单、幂等（显式键 + 派生键）、
严格顺序门禁与显式恢复、真实补拍登记后重读当前版本（含登记后模型漂移 → stale）、
排队期间漂移 → 任务 stale 不执行、确认/拒绝 append-only 与跨版本拒绝、
只读执行器安全字段与失败关闭、状态机全映射。
