# Phase 54 P54-1：证据生产者 → 正式门禁 往返一致性

目标：把仓库里**真实生产者**产出的摘要 JSON 原样喂给 `tools/formal-release-check.mjs`，
确认门禁能按形状识别它们，而不是因为 schema 不匹配把真实产物误拒；同时继续证明
合成/协议夹具永远不能把门禁推到 `release-ready`。

## 覆盖的 producer 与产出形状

| Producer | 命令（示例） | 产出 | 门禁消费点 |
|---|---|---|---|
| `tools/check-beta.mjs` | `node tools/check-beta.mjs --dir out/beta --json` | `{ok, counts:{pass,fail,skip}, checks:[], failures:[]}` | `--beta-report` → `beta-package` |
| `tools/build-beta.mjs` | 构建 `out/beta`（清单 `.beta-build.json`） | `{format:'brickkit-beta-build/1', tool:'tools/build-beta.mjs', assets:{…validation.ok}}` | `--build-manifest` → `build-and-catalog` |
| `cli/brickkit.mjs catalog-verify` | `node cli/brickkit.mjs catalog-verify` | `catalog/ldraw/verification.json`：`{summary:{total,verified,missing,hardErrors[]}, missing:[], results:[]}`（或 `--json` 的 CLI 形状） | `--catalog-report` → `build-and-catalog` |
| `bench/run-photo-benchmark.mjs` | `node bench/run-photo-benchmark.mjs --manifest bench/manifests/cottage.v1.json --runs-dir <tmp>` | `kind:'brickkit-photo-benchmark-run'` 的 `summary.json` | `--bench-report` → `bench-passed` |
| 测试证据 | `node tools/test-evidence.mjs <test files...>`（P54-2，见 docs/phase54-test-evidence.md） | `{format:'brickkit-test-evidence/1', ok, counts:{pass,fail,skip}}` | `--tests-report` → `tests` |

不存在的 producer 输出（如当前仓库没有 `out/test-evidence.json`）不伪造：门禁对缺失证据
如实保持 `pending`。

## 本次发现并修复的唯一形状缺陷

`bench/run-photo-benchmark.mjs` 在**未传 `--only`** 的完整 run 里写
`requested.only: ['all']`（`ONLY_MAP.all === MEASURE_STAGES`，与 `selectStages([])` 等价的
完整语义），而 `src/core/optimize/formal-acceptance.js` 原本把**任何非空 `only` 数组**都记
为 `bench-only-subset`，导致真实的完整基准报告也被判 blocked。

- 修复：`benchGate` 只把「非空且不等于 `['all']`」的 `only` 记作 `bench-only-subset`；
  `only: []` 与 `only: ['all']` 都视为完整 run。
- 后果：真实完整 run 报告现在 `bench-passed: passed`；`--only hash` 等真实子集仍
  `bench-only-subset` 失败关闭；缺 holdout/physical 时整体仍 `pending` / exit 4。

## 覆盖测试

`test/phase54-producer-roundtrip.test.mjs`（node:test，全部离线、只读）：

- `P54-1a` 真实 `check-beta` 输出 → `beta-package: passed`，其它门不因此变绿；
- `P54-1b` 真实 `.beta-build.json` + `verification.json` → `build-and-catalog: passed`；
- `P54-1c` 真实完整 bench run（`only:['all']`）→ `bench-passed: passed`，而真实子集
  `only:['hash']` 仍 `bench-only-subset`；
- `P54-1d` 合成/协议夹具证据（`synthetic`、`protocol-fixture`）永远不能 `release-ready`；
- `P54-1e` 仓库默认 `inspectFormalEvidence()` 仍 `pending` / exit 4 / `identityAccepted:false` / `applied:0`；
- `P54-1f` tests 门要求生产者格式 `brickkit-test-evidence/1`（P54-3 收紧）：旧两种手写形状
  改为 fail closed（`tests-report-legacy-shape`），失败或 synthetic 摘要仍 fail closed，缺摘要仍 pending；

## 运行

```bash
node --check src/core/optimize/formal-acceptance.js
node --test test/phase54-producer-roundtrip.test.mjs
node --test test/phase53-release.test.mjs test/phase53-readiness.test.mjs
node tools/formal-release-check.mjs --json   # 仍 pending，exit 4
```

## 边界

- 只读：不创建任何正式证据文件、不写 `out/`、不写 ledger/plan/dataset、不读 holdout 真值；
- 临时目录只放 producer 输出与 `.beta-build.json` 等构建产物；
- 不修改任何阈值、rubric 或失败关闭语义。
