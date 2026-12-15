# BrickKit Phase 28 工程基线与盲测准备报告

日期：2026-12-15（UTC 快照时间见各日志）。  
执行范围：本地读文件、只读 git 查询、Node/npm、新增本报告及指定目录日志。未做 git 写操作（未 add / commit / checkout / stash / clean / push / fetch）、未修改既有文件、未安装依赖、未启动代理、未跑全量套件。当前工作区由多人共享；另两人只处理照片分割和规划器，本报告不收录或改动他们的成果。

## 1. 工程基线

| 项 | 实测值 |
|---|---|
| 当前分支 | `main` |
| HEAD | `59f16d4a8d123fa6dc8192b18b0aac03cc755977`，`2026-12-13T22:10:16+08:00`，`feat: compare round plate hypotheses with closeups and material evidence` |
| origin/main | `0e975087df03be07480397f57aefdd43c3814e55`，`2026-12-14T18:04:59+08:00`，`chore(repo): 从历史剥离 dist/viewer.html 与 catalog/assets-v1 的旧版本` |
| 上游状态 | `git status -sb`: `## main...origin/main [ahead 122, behind 125]` |
| 共同祖先 | **无**：`git merge-base HEAD origin/main` 无输出且 exit 1；不是简单快进/回退关系 |
| 最终树差异 | `git diff HEAD origin/main`：5 files changed, 111 insertions(+), 10 deletions(-) |
| 差异文件 | `A .github/workflows/ci.yml`；`M README.md`；`M src/core/identify-part.js`；`M src/core/sample-color.js`；`M test/photo-convert-boundary.test.mjs` |
| 工作区已跟踪修改 | `git diff HEAD`：32 files changed, 1687 insertions(+), 518 deletions(-) |
| 工作区总状态 | `git status --porcelain -uall`：5,234 条（32 条 M，5,202 条 `??`）；测试期间哈希 `f025cc9ce0119c8d9b0566a79e9c99c72430868da39dc003c6b0dd08b623d024` |
| 运行环境 | Node `v22.22.2`，npm `10.9.7` |

结论：README/TEST_READY 所记的 `main@1a6eaaed` 历史全绿不是当前 HEAD，也不是当前脏工作区的验收结果。当前 HEAD 与 origin/main 还是无共同祖先的分叉史；5 个文件的最终树差异不能用来替代历史分叉/合并风险。

## 2. 未跟踪归档与源码分类

`git status --porcelain -uall` 展开后的 5,202 个未跟踪条目按顶层目录分类：

| 类别 | 数量 | 说明 / 建议 |
|---|---:|---|
| `reconstructions/` | 5,112 | 大量重建 JSON 归档/证据。默认不收录；如确需留证，单独打包，不与源码同批。 |
| `test/` | 29 | 新测试，含 Phase 25–27 五个文件及 `test/fixtures/astra-mecha/`。与功能同批收录才有回归意义。 |
| `src/` | 21 | 新源码模块；其中 10 个是当前已跟踪改动的运行时依赖（见 §3），其余 11 个属照片分割/规划器他人的工作范围。 |
| `docs/` | 13 | 新文档/阶段报告，如 `docs/phase26-geometry.md`、`docs/phase27-technic-pairs.md`。可单独作为文档组收录。 |
| `tools/` | 12 | 新工具脚本；其中 `tools/build-beta.mjs`、`tools/check-beta.mjs` 属 Beta 正式构建/验收工具链，必须随完整交付收录；部分工具运行会写工作区（见 §5 跳过项）。 |
| `beta/` | 6 | `index.html`、`style.css`、`home.js`、`photos.html`、`photos.js`、`photos.css` 是 `tools/build-beta.mjs:15-20` 明列的必需静态源码输入（首页/拍摄页 A/C），不是生成产物；正式构建输出到 `out/beta/`。因此 `beta/` 不能归档排除，必须随完整交付收录。 |
| `scripts/` | 5 | Astra 生成/修复/回放脚本。 |
| `examples/` | 2 | `lantern.6.1luna` 照片清单与重建结果，证据样例。 |
| `0` | 1 | 0 字节，误重定向产生的空文件；不是源码。 |
| `nul` | 1 | 60,736 字节，内容实为 `tools/astra-compare.mjs` 生成的 JSON 报告，Windows 误命名为 `nul`；不是源码。 |

单测夹具与正式打包必须分开看：`test/phase25-beta-build.test.mjs:2-6` 明说不要求 `beta/` 六文件已存在，全部临时夹具写在系统临时目录；`test/phase25-beta-contract.test.mjs:1-7` 也用合成夹具测 `tools/check-beta.mjs`。这些夹具只能证明工具决策/验收逻辑，不能代替正式包。正式包由 `beta/` 六个静态源码输入 + `tools/build-beta.mjs` 构建到 `out/beta/`，再由 `tools/check-beta.mjs` 验收。

未跟踪源码按归属再分：

- **运行时闭包（10 个，不能漏收）**：`src/core/builder/catalog-source.js`、`src/core/collision/phase26-geometry-data.js`、`src/core/connectors/compatibility.js`、`src/core/diff/{calibrate,mask-evidence,photo-scope,pose-record,report,roll-evidence}.js`、`src/core/mechanism-pose.js`。
- **照片分割/视觉（他人负责，勿在本任务收录）**：`src/core/photos/{auto-foreground,auto-foreground-fixtures,auto-foreground-model,auto-foreground-region,part-visual}.js`。
- **规划器/修复（他人负责，勿在本任务收录）**：`src/core/repair-visible.js`、`src/core/repair/{hinge,planner,planner-steps,seam,visibility}.js`。

## 3. 漏收会让“检出后无法运行”的改动

以下结论来自静态 import 审计（`import-audit.log`）；**未做删除/检出实验**，因为那会改动工作区。当前 `HEAD` 自身的对应文件没有这些 import，风险发生在“只收录已跟踪修改、漏掉未跟踪依赖”的补丁/提交/检出中。

| 已跟踪改动 | 必须的未跟踪依赖 | 证据 |
|---|---|---|
| `src/core/diff.js` | `src/core/diff/{photo-scope,roll-evidence,mask-evidence,pose-record,report,calibrate}.js` | `src/core/diff.js:29-34`；`cli/brickkit.mjs:9` 与 `bench/run-photo-benchmark.mjs:51` 都 import `src/core/diff.js`，因此 CLI/基准同样会 `ERR_MODULE_NOT_FOUND` |
| `src/core/builder/mirror-pair.js` | `src/core/builder/catalog-source.js` | `src/core/builder/mirror-pair.js:30,33` |
| `src/core/collision/boxes.js` | `src/core/collision/phase26-geometry-data.js` | `src/core/collision/boxes.js:6` |
| `src/core/connectors/matching.js`、`src/core/geom/angled-subassembly.js` | `src/core/connectors/compatibility.js` | `src/core/connectors/matching.js:5`、`src/core/geom/angled-subassembly.js:6` |
| `src/core/mcp-visual.js`、`src/core/diff/diff-ext.js`、`src/core/diff/render-session.js`、6 个 `src/editor/*`、2 个 `src/viewer/*` | `src/core/mechanism-pose.js` | `src/core/mcp-visual.js:21`、`src/core/diff/diff-ext.js:15`、`src/core/diff/render-session.js:9`、`src/editor/document-store.js:16` 等、`src/viewer/main.js:56` |

另外，`dist/viewer.html` 是已修改的打包产物。若不重新构建而直接交付查看器，必须把它与源码状态对齐；若重新构建，则应先完整收录源码依赖，再在隔离干净工作区运行 `node build.mjs` 并复核产物差异。本任务未运行构建，因为它会覆盖 `dist/viewer.html`。

`bench/manifests/{cottage,lantern-gt,mecha}.v1.json` 与 `src/core/diff/**` 同时为已跟踪修改，且 manifest 按 git blob 哈希冻结多个 `src/core/diff/*` 路径。两者必须同批收录/重冻，不能单独拿其中一边。

## 4. README、TEST_READY 与真实测试范围

- 真实脚本（`package.json`）：`test` = `node --test --test-concurrency=2 "test/*.test.mjs"`；`test:e2e` = `node --test --test-concurrency=1 "test/e2e/**/*.test.mjs"`；`test:all` = 前两者依次执行；`test:fast` = `node tools/run-fast-tests.mjs`。
- 真实快速清单：`node tools/run-fast-tests.mjs --list --json` 为 **20 个文件**，包含 `test/phase16-cli-gates-and-model-tier.test.mjs`；清单刻意排除 `test/e2e/**`、60239 重型套件、`phase13-low-elevation-visual-hull`、`phase15-low-contrast-mask-and-fast-test`、`photo-benchmark` 等。
- **文档漂移**：`README.md:60` 写“19 个核心文件、实测 57.7 s”，`README.md:68` 也写“19 个核心文件”；`TEST_READY.md:202` 写“19 个、195 pass / 4 skip、57.7 s”。这些是 Phase 15 旧口径。
- **较新但仍属历史**：`README.md:5` 与 `TEST_READY.md:8` 记 `main@1a6eaaed` 的 `npm run test:fast` 227/227、20 文件，以及 `npm run test:all` 2,674/2,674 全绿。这些不是当前 HEAD/工作区的结果。
- 本次实测 `npm run test:fast` 为 **229 用例**（228 pass / 1 fail / 0 skip / 73.3 s），与上述历史数字都不同；差异来自后续新增用例与当前脏工作区触发的 P16T.20。
- Phase 25–27 五个测试文件均为未跟踪文件，且不在 `test:fast` 清单内；但 `npm test` 的 `test/*.test.mjs` glob 会直接发现顶层未跟踪测试，不必逐文件执行才算覆盖。§5.2 的逐文件命令是为隔离定位与单次耗时记账，不是覆盖前提；本次未跑 `npm test`，不能把 glob 的覆盖能力当作已执行结果。
- `TEST_READY.md:279` 关于 holdout pending、线上 VLM pending、第三方盲拼待采集的描述，与当前空 plan / 0 字节 ledger 一致；仍未采集。

## 5. 实际执行的测试

测试前先做副作用审计（`side-effect-audit.log`）：所选文件只写 `os.tmpdir()` 或 `out/phase7-ceilings-*` 临时目录并在 `t.after` 清理；`phase16` 只调用只读 `git status` / `git diff`，其它 CLI `--out-dir` 指向临时目录。测试前后 `git status --porcelain -uall` 哈希均为 `f025cc9c...`；该哈希**只能证明状态清单相同**（同一批路径与同一批状态码），不能证明任一已跟踪/未跟踪脏文件内容未变。对“本次命令没有改写既有工作区文件”的判断主要依据上面的副作用审计（只写系统临时目录、`t.after` 清理、CLI `--out-dir` 指向临时目录）；状态哈希只排除了路径/状态码层面的新增、删除、改名变化。

### 5.1 快速回归

命令：

```bash
npm run test:fast
```

结果（`test-fast.log`）：

| tests | pass | fail | cancelled | skipped | todo | duration | exit |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 229 | 228 | 1 | 0 | 0 | 0 | 73,300.813 ms | 1 |

唯一失败见 §6。不是 0 失败，因此不得写“快速全绿”。

### 5.2 Phase 25–27 定向测试

逐文件运行，避免把未跟踪新用例混入不相关并发批次：

```bash
node --test test/phase25-beta-build.test.mjs
node --test test/phase25-beta-contract.test.mjs
node --test test/phase26-catalog-collision.test.mjs
node --test test/phase26-geometry.test.mjs
node --test test/phase27-technic-pairs.test.mjs
```

结果（`phase25-27.log`）：

| 文件 | tests | pass | fail | skipped | duration | exit |
|---|---:|---:|---:|---:|---:|---:|
| `test/phase25-beta-build.test.mjs` | 25 | 25 | 0 | 0 | 1,042.466 ms | 0 |
| `test/phase25-beta-contract.test.mjs` | 30 | 30 | 0 | 0 | 21,737.924 ms | 0 |
| `test/phase26-catalog-collision.test.mjs` | 5 | 5 | 0 | 0 | 790.464 ms | 0 |
| `test/phase26-geometry.test.mjs` | 7 | 7 | 0 | 0 | 489.700 ms | 0 |
| `test/phase27-technic-pairs.test.mjs` | 14 | 14 | 0 | 0 | 427.885 ms | 0 |
| **合计** | **81** | **81** | **0** | **0** | — | **0** |

### 5.3 跳过的命令（原因）

- `npm test`、`npm run test:all`：任务明确禁止全量套件。
- `node build.mjs`：会覆盖 `dist/viewer.html`。
- `npm run assets:build`：含 `--force`，会覆盖 `catalog/assets-v1`。
- `node tools/gen-phase26-geometry.mjs`：会覆盖 `src/core/collision/phase26-geometry-data.js`。
- `node tools/archive-reconstructions.mjs`：会写归档产物。
- `node tools/eval-holdout.mjs ...` 正式评估：当前无真实 holdout 数据，且任务禁止执行正式盲测/写 ledger 或报告。

这些命令均未执行，不能计为通过或失败。

### 5.4 检查过程中的失败

导入审计有两次工具层面的失败，已在 `import-audit-retries.log` 如实记录：第一次内联 Node 脚本被 shell 引号破坏（bash 语法错误）；第二次 `git status --porcelain -uall` 输出超过 Node `execFileSync` 默认 1 MiB buffer，报 `ENOBUFS`。第三次调整脚本与 buffer 后成功，结果见 `import-audit.log`。两次失败未产生仓库改动，也未产出可用的审计结论；最终结论只基于第三次成功运行。

## 6. P16T.20 实际名称与当前阻塞

实际用例名：`P16T.20: 工程卫生 —— 不碰冻结文件、不写套装硬编码、不起黑窗、doc/工具在允许边界内`，定义于 `test/phase16-cli-gates-and-model-tier.test.mjs:1243`；冻结清单在 `test/phase16-cli-gates-and-model-tier.test.mjs:1138` 附近。`P16T.20b` 在本次运行中通过。

失败原因不是模型质量、也不是本任务新增文件；该用例读 `git status --porcelain`，指出 14 个冻结路径在任务开始前已是 modified/untracked：

```text
bench/manifests/cottage.v1.json [frozen]
bench/manifests/lantern-gt.v1.json [frozen]
bench/manifests/mecha.v1.json [frozen]
src/core/diff.js [frozen]
src/core/diff/attribution.js [frozen]
src/core/diff/diff-ext.js [frozen]
src/core/diff/mask-extract.js [frozen]
src/core/diff/render-session.js [frozen]
src/core/diff/calibrate.js [frozen]
src/core/diff/mask-evidence.js [frozen]
src/core/diff/photo-scope.js [frozen]
src/core/diff/pose-record.js [frozen]
src/core/diff/report.js [frozen]
src/core/diff/roll-evidence.js [frozen]
```

其中前 8 个（含 `src/core/diff.js`）是已跟踪修改，后 6 个是未跟踪新模块。用例还检查 CLI 新增行套装硬编码、`windowsHide`、pdfjs legacy 构建等；本次断言首先/直接失败在冻结路径隔离，完整 diff 见 `test-fast.log:1203-1249`。

当前阻塞是**提交边界/工作区卫生**：在共享脏工作区中无法转绿，且转绿通常需要 commit/clean 等 git 写操作，本任务禁止。新增本报告和日志不属于冻结路径，不会解除该失败。不得据此声称全绿，也不得把 P16T.20 失败归咎于 Phase 25–27 定向用例。

## 7. 并发工作区快照边界

- 测试前、快速回归后、Phase 25–27 后的状态哈希均为 `f025cc9c...`，**只能说明三个时点的 git 状态清单相同**（同一批路径和同一批状态码）；不能排除同一路径的脏文件内容被原地改写，因此不能单独用来证明“本次命令没有改写既有工作区文件”。副作用判断见 §5 的代码审计。
- 但另两人在同一树中并行处理照片分割与规划器；上述结果只是该时刻的**共享工作树快照**，不是干净 checkout、不是合并后结果、不是 origin/main 结果。
- 本报告与日志新增后哈希会变化；新增内容仅限 `docs/phase28-baseline.md` 与 `out/orca-phase28/baseline/`。

## 8. 安全的分组收录与回归顺序

建议只作为后续在隔离/干净工作区执行的操作序列；本任务不执行任何 git 写操作。

### 8.1 分组

1. **G0 基线证据**：保留 §1 的 HEAD/origin/main/分叉/状态哈希及全部日志，作为核对起点。
2. **G1 运行时闭包（必须同批）**：32 个已跟踪修改中的 `src/**` + `cli/brickkit.mjs`，加上 §3 的 10 个未跟踪依赖；`bench/run-photo-benchmark.mjs` 与三份 `bench/manifests/**` 同批，避免代码/哈希冻结错配。漏收 G1 中任一未跟踪依赖，CLI/viewer 构建/基准会在模块解析阶段失败。
3. **G2 Beta 正式交付（必须同批，不能归档排除）**：`beta/` 六个静态源码输入 + `tools/build-beta.mjs` + `tools/check-beta.mjs`，以及 `tools/build-beta.mjs:15-20` 输入白名单中的 `examples/`、`catalog/`、`dist/viewer.html`、`cli/brickkit.mjs` 与相关模型/照片资产。`beta/` 是输入，`out/beta/` 才是输出；单测的 `os.tmpdir()` 合成夹具不是正式包，不可替代这组输入/工具。
4. **G3 产物区分**：`dist/viewer.html` 作为 G1 的构建产物单独标记；要么与 G1 同收录并保持手工一致，要么在干净隔离区从 G1 重建后复核，不能只收源码而假定旧 dist 已同步。`out/beta/` 是 G2 的正式输出，不在源码收录中当作输入。
5. **G4 回归证据**：3 个已修改跟踪测试 + 5 个 Phase 25–27 未跟踪测试及其工具，随 G1–G3 收录。`test:fast` 不包含 Phase 25–27，但 `npm test` 的 `test/*.test.mjs` glob 会直接发现它们；逐文件命令只用于定位与耗时记账。
6. **G5 他人工作**：照片分割（`src/core/photos/**`、`tools/auto-foreground.mjs`、`tools/part-visual.mjs` 等）与规划器（`src/core/repair/**`、`tools/plan-repair.mjs` 等）交给各自负责人收录；本报告不触碰。
7. **G6 归档/杂项**：`reconstructions/`、`examples/` 中非 Beta 输入的历史证据、`docs/` 新报告分别打包或按需收录；`0`、`nul` 不收录。
8. **G7 holdout**：plan、dataset、ledger 维持现状；未采集前不得改字段、不得填假照片/假真值/假分数、不得跑正式盲测。

### 8.2 回归顺序（在 G1–G4 完整收录后的干净工作区）

1. `git status --porcelain` 应为干净；先单跑 `P16T.20`（例如 `node --test --test-name-pattern 'P16T\.20' test/phase16-cli-gates-and-model-tier.test.mjs`）。若仍红，先查冻结路径与包边界，不进入后续门禁。
2. `npm run test:fast`：干净收录后应无 P16T.20 脏工作区阻塞；若红，按原始输出定位，不接受“历史 227/227”替代。
3. §5.2 的五条 Phase 25–27 定向命令用于快速定位与耗时记账，应继续 81/81、0 skipped；这些顶层未跟踪测试也会被后续 `npm test` 的 glob 覆盖，不必逐文件执行才算纳入全量。
4. 由照片分割/规划器负责人分别跑其 untracked 测试（如 `test/general-foreground*.test.mjs`、`test/general-planner*.test.mjs` 等），确认 G5 与 G1 的接口没有互相破坏。
5. 在隔离区运行 `node build.mjs` 并复核 `dist/viewer.html` 差异；完整收录 G2 后，正式打包按 `node tools/build-beta.mjs` 生成 `out/beta/`，再用 `node tools/check-beta.mjs --dir out/beta` 只读验收。这些命令会写输出目录，不在当前共享树执行。
6. 复核三份冻结基准哈希/绑定关系；当前空 plan 下 `eval-holdout` 仍只能 `exit 4 / holdout-not-collected`。
7. 最后才考虑 `npm run test:all`；本任务未执行，且不能用历史 2,674/2,674 代替。

## 9. Holdout 独立实物采集最小清单、封存与验收

依据 `docs/holdout-run-protocol.md` 与 `bench/fixtures/holdout.plan.v1.json`：

- 当前状态：`status: "declared"`、`families: []`；`bench/fixtures/holdout.run.v1.ledger.jsonl` 为 0 字节；文档明确 `pending ≠ pass`，正确结论是 `holdout-not-collected` / exit 4，**不是**能力失败，也不是可写分数。
- 本任务未执行 `eval-holdout`、未填假数据、未创建/修改 plan、dataset、ledger 或正式报告。

### 9.1 最小采集清单（至少 1 个新 family / 1 个对象）

| 项 | 最小要求 |
|---|---|
| `familyId` | 全新 family，不能出现在 dev 清单或任何 bench manifest。 |
| `plannedObjectIds` | 至少 1 个真实采集对象 ID；plan 中每个 ID 都必须真的采到。 |
| `plannedSourceType` | `real-photo`；不能用仓库渲染合成图或已公开照片。 |
| `plannedTruthLevel` | `physical-build`；必须有实物搭建真值模型，不以旧模型改标冒充。 |
| 照片与哈希 | 多视角真实照片，逐张 `sha256`；与 dev 照片哈希不重复。 |
| 尺度锚 | 同深度并排 1×2 标尺砖照片，或经人工核验的长边/高度测量；写入 `expectedDims: { xStuds, zStuds, yPlates }` 与 `scaleReferenceNote`。缺锚的对象无法贡献 `blind-test-passed`。 |
| 封存字段 | `sealedBy`、`sealedAt`、`note`；采集完成后才能把 plan `status` 改为 `collected`。 |
| 数据集 | 独立 holdout 清单，对象 `split: holdout`；不得把 `dataset.dev.v1.json` 的对象改标为 holdout。 |

### 9.2 封存步骤

1. 采集者在新对象上完成照片、尺度锚、实物真值模型与哈希登记；采集完成前不向调参者展示照片/真值。
2. 新建/更新 plan 时登记 family/object/sourceType/truthLevel/sealedBy/sealedAt/note；保持 `v1` 诚实空夹具不动。
3. 把对象写入独立 holdout dataset；逐项核对 plan 与 dataset 双向包含、family 不在 dev、照片哈希不跨 split 重复、无 bench manifest 泄漏。
4. 封存后，评估完成前“采集者以外的角色不得查看照片与真值”；任何代码/阈值/掩膜/先验修改都会让该 family 转成 dev，必须移出 holdout、保留 ledger 历史，并重新采集更晚 `sealedAt` 的新 family。

### 9.3 验收步骤（未来执行，不在本任务）

1. 结构/泄漏自查：`node tools/eval-dataset.mjs <ds.json> --strict`；`node tools/eval-dataset.mjs <ds.json> --holdout-status <plan.json> --report <report>`；人工只读 `wc -l bench/fixtures/holdout.run.v1.ledger.jsonl`。
2. 正式评估只在 `collected` 且数据合法后执行：`node tools/eval-holdout.mjs --dataset <holdout-ds> --plan <plan> --pred <candidate> --run-id <fresh-id> --report <report>`。`runId` 必须全新；同一 runId 或同一 family 第二次评估返回 exit 2。
3. 一次性凭据必须是 `{ oneShot: true, runId }`；ledger 只能由 `eval-holdout` append-only 写入，人工不得编辑。
4. 门槛：part F1 ≥ 0.8、diff score ≥ 0.6、`structuralGate.passed === true`、逐轴尺度 ±15%、体积比 ≥ 0.55、真值模型与尺度锚齐备。
5. 退出码语义：0 = `blind-test-passed`；1 = `holdout-blocked` / `blind-test-failed`；2 = plan/consumed/数据错误；4 = `holdout-not-collected`。`verdict` 必须与退出码一致；pending 报告不得出现任何 partF1/diffScore/scale 分数字段。
6. 不要把 `bench-passed` 或 `scale-passed` 写成 `blind-test-passed`；当前无独立实物，唯一诚实状态是 pending。

## 10. 风险与未完成项

- **红项未解除**：`npm run test:fast` 228/229，P16T.20 因任务开始前脏冻结路径失败；本任务没有 git 写权限，不能转绿。
- **检出风险**：10 个未跟踪运行时依赖若漏收，CLI/diff/viewer 构建会模块解析失败；未做破坏性验证。
- **合并风险**：HEAD 与 origin/main 无共同祖先；5 文件最终树差异不等于历史分叉可安全合并。
- **并发风险**：测试结果仅为共享工作树快照；照片分割/规划器两人后续改动可能改变结论。
- **文档漂移**：README/TEST_READY 仍有 19 文件/57.7s 旧口径，也有 `main@1a6eaaed` 历史全绿口径；均不能替代当前实测。
- **盲测未完成**：真实独立实物、plan `collected`、dataset、尺度锚、一次性 runId、ledger 行和正式盲测报告全部未产生；未填假数据、未执行正式盲测。
- **全量测试未完成**：按指令未跑 `npm test` / `npm run test:all`；历史 2,674/2,674 不代表当前工作区。

## 11. 可复核日志

均位于 `out/orca-phase28/baseline/`：

- `git-state.log`：HEAD/origin/main、分叉、状态、已跟踪差异、全量 `-uall` 状态。
- `head-origindiff.log`：无 merge-base、5 文件最终树差异。
- `side-effect-audit.log`：测试写入/子进程副作用审计。
- `status-before-tests.log`、`workspace-concurrency.log`：状态哈希与并发快照。
- `test-fast.log`：`npm run test:fast` 原始输出与 P16T.20 失败详情。
- `phase25-27.log`：五条定向测试原始输出。
- `head-import-check.log`：HEAD 版本与工作树版本 import 差异对照。
- `import-audit.log`、`import-audit-retries.log`：静态 import 依赖与两次工具失败记录。
- `docs-scope.log`：README/TEST_READY 与真实清单核对。
- `holdout-read.log`：plan、ledger、协议字段核对。

本任务只新增本报告和上述目录内日志；未修改任何既有文件、测试、基准、ledger、git 状态、分支或远端。
