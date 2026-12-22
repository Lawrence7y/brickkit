# Phase 54 P54-6 / P54-7：显式开发侧正式证据输入快照

`tools/formal-evidence-snapshot.mjs` 用于在**调用方显式指定的新目录**里运行可安全隔离的本地生产者，收集开发侧证据输入并生成受限脱敏的 `snapshot-manifest.json`（格式 `brickkit-formal-evidence-snapshot/1`）。

> **重要边界**：本快照产物**仅是开发侧证据输入**，绝不满足 `blind-test-passed` 或 `physical-reassembly-passed`，也绝不代表版本可发布（`releaseReady` 恒为 `false`、`identityAccepted` 恒为 `false`、`applied` 恒为 `0`）。

## 用法

```bash
# 仅跑隔离后的 catalog-verify + 指定测试文件，并联动只读门禁检查（预期 pending / exit 4）
node tools/formal-evidence-snapshot.mjs \
  --out /tmp/bk-snapshot-01 \
  --test-file test/phase53-release.test.mjs \
  --check --json

# 额外只读校验一个已构建的 Beta 包目录（不重新构建）
node tools/formal-evidence-snapshot.mjs \
  --out /tmp/bk-snapshot-02 \
  --beta-dir out/beta \
  --test-file test/phase53-release.test.mjs \
  --check --json

# P54-7：显式执行隔离 Beta 构建（--isolated-out <out>/beta，所有暂存留在隔离目录内部，不写入仓库 out/）
node tools/formal-evidence-snapshot.mjs \
  --out /tmp/bk-snapshot-03 \
  --build-beta \
  --test-file test/phase53-release.test.mjs \
  --check --json
```

### 约束与拒绝规则

- 必须显式传 `--out <不存在的新目录>`；**没有默认路径**，绝不默认写入仓库 `out/`。
- 目标已存在一律拒绝（退出码 `2`，不覆盖）；父目录不存在同样拒绝（不递归建父目录）。
- 仅记录安全相对产物名、生产者名、退出码与状态，不含原图、真值 payload、绝对路径、holdout、ledger 或实物复拼记录。
- 可选 `--check` 会调用 `tools/formal-release-check.mjs --json` 且**不传** holdout / physical / dataset / plan / ledger；若缺失外部证据则必须保持 `pending`（exit `4`）。若意外出现 `release-ready` / exit `0`，本工具会按失败关闭拦截（exit `1`）。

## 各生产者处理方式

| 生产者 | 行为 | 是否改写仓库状态 |
|---|---|---|
| `tools/build-beta.mjs` | 默认跳过（`build-beta-not-requested`）；传 `--build-beta` 时调用 `node tools/build-beta.mjs --isolated-out <out>/beta`（所有暂存与 `_tmp` 均在该隔离目录内部，绝不回退仓库 `out/`）。传 `--beta-dir` 时只读复制其中已有的 `.beta-build.json`。 | 否 |
| `tools/check-beta.mjs` | 对显式传入的 `--beta-dir` 或刚构建的 `<out>/beta` 只读运行 `--json`；写出 `beta-report.json` 时将 `dir` 归一为相对路径或占位符。 | 否 |
| `cli/brickkit.mjs catalog-verify` | 将 `catalog/ldraw` 复制到系统临时目录副本后运行 `catalog-verify --dir <tmp>`，再把副本里的 `verification.json` 存为 `catalog-report.json` 并立即清理副本。可用 `--skip-catalog` 跳过。 | 否（受跟踪的 `catalog/ldraw/verification.json` 不变） |
| `tools/test-evidence.mjs` | 仅在显式提供 `--test-file` 或 `--test-exec` 时运行，产出 `test-evidence.json`（并将 `files` 归一为相对路径/basename）。 | 否 |

## 退出码

- `0`：所有已调用生产者均成功（若加 `--check`，则门禁诚实返回 `pending` / exit `4`）。
- `1`：任一已调用生产者失败，或 `--check` 返回 `release-blocked` / 异常 `release-ready`。
- `2`：用法错误、目标已存在或父目录缺失（未写入任何文件）。

## 回归测试

```bash
node --check tools/build-beta.mjs tools/formal-evidence-snapshot.mjs
node --test test/phase25-beta-build.test.mjs test/phase48-version.test.mjs test/phase54-evidence-snapshot.test.mjs
```
