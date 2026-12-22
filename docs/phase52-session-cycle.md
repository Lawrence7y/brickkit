# Phase 52E：独立会话循环合成基准

本文档记录 `tools/bench-session-cycle.mjs` 与 `test/phase52-bench.test.mjs` 的设计边界、8 个合成场景矩阵、安全校验项与使用方法。

## 目标与安全边界

- 复用真实 `tools/session-serve.mjs` 服务工厂（`startFromArgs`）与现有执行器 `photo-register-retake`、`photo-part-review`，在隔离临时目录内走真实 HTTP 接口与任务队列。
- 全部输入为 **synthetic** 合成模型与合成 PNG，使用中性 ID（`syn-cycle-*`、`syn-p*`、`syn-v*`、`syn-h*`、`syn-evt-*`），不读取真实实物照片、隔离集（holdout）或真值清单。
- 所有事件时间戳为固定起点（`2026-01-01T00:00:00.000Z` 起）的显式单调 ISO-8601 UTC 字符串，不使用当前时间伪造耗时。
- 报告固定携带：`synthetic: true`、`identityAccepted: false`、`applied: 0`、双 SHA（`modelSha` / `photoHash` / `photoFileSha256`）、以及脱敏后的 `limitations`。
- 不修改 A–D 模块或旧文件；动态探测 `src/core/session-review-cycle.js`、`src/core/session-intervention-metrics.js`、`tools/session-cycle-report.mjs`、`tools/session-cycle-executors.mjs`、`src/viewer/session-cycle.js`。缺失时诚实输出 `status: "pending-integration"`，不伪造输出。

## 8 个合成场景

| 场景 ID | 说明 | 关键验证 |
| --- | --- | --- |
| `initial-review` | 首轮复核 | `/api/info` 版本读取、带 `expect` 与 `idempotencyKey` 入队、重复入队返回 `duplicate: true`、执行后 `identityAccepted: false` / `applied: 0` |
| `retake-success` | 补拍成功 | 真实上传 PNG → 登记 → 重读 `/api/info` 新 `photoHash` → 重复登记被拒（`photo-already-registered`）→ 用新版本复核 |
| `retake-params-rejected` | 补拍参数拒绝 | 越界角度 `azimuth: 999`、额外键 `file`、非法摘要均报 `invalid-register-params`，清单未改、无自动重试 |
| `confirm-after-review` | 复核后确认 | 复核完成后向 `/api/corrections` 提交带 `expect` 的确认草稿，重复提交幂等，模型字节未改 |
| `user-rejected` | 用户拒绝 | 复核完成后提交拒绝记录，候选不应用，模型字节未改 |
| `model-version-changed` | 模型版本变更 | 入队后模型更新为 v2，执行结果标记 `stale` 且未调用执行器；旧 `expect` 确认返回 `409` |
| `photo-version-changed` | 照片版本变更 | 入队补拍登记后上传新照片改变 `photoHash`，执行结果标记 `stale`，原清单与原图未改 |
| `task-interrupt-failed-recovery` | 任务中断与失败恢复 | 执行器失败后不自动重试；模拟已死进程的 `running` 快照在重启时标为 `interrupted`；显式新任务恢复为 `ok` |

## 统一校验项

每个场景同时检查：

1. `idempotencyChecked`：入队幂等 / 重复登记拦截 / 确认幂等
2. `versionExpectChecked`：`expect`（`{ modelSha, photoHash }`）绑定与冲突拒绝
3. `staleChecked`：模型或照片版本变更使排队任务失效为 `stale`
4. `noAutoRetry`：失败、中断或失效任务不会自动创建重试任务
5. `inputsUnchanged`：模型字节（变更场景除外）、原清单条目与原照片字节未被改写
6. `noPathLeak`：输出不含临时目录或绝对路径模式
7. `safeFields`：`identityAccepted === false && applied === 0`
8. `noTruthHint`：输出不含 `truth` / `holdout` 字段

## 运行命令

```bash
# 运行全部 8 个合成场景（JSON 输出）
node tools/bench-session-cycle.mjs --json

# 导出报告到指定文件
node tools/bench-session-cycle.mjs --out out/phase52-bench.json

# 运行单个场景
node tools/bench-session-cycle.mjs --scenario retake-success --json

# 运行单元测试
node --test test/phase52-bench.test.mjs
```

## 局限性

- 本基准仅验证协议安全性、幂等性、版本失效与恢复语义，**不得将合成基准结果当作实物准确率**。
- 尚未合入的 A–D 模块会在报告 `integrations` 中标为 `pending-integration`，并在 `limitations` 中明确列出。
