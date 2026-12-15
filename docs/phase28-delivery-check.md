# Phase 28 第二轮：隔离交付验证与全量回归报告

日期：2026-12-15（UTC）。本轮目标是**隔离快照**内的一次交付构建与全量回归，覆盖当前共享树中已完成的 Phase 25–30 第一批工作。结果只代表本轮冻结时刻的文件集合，**不是最终合并状态**：共享树另两位仍在开发新功能，HEAD/origin/main 未变，也没有做 merge、rebase、commit、push、checkout、worktree 或任何 Git 写操作。

## 1. 冻结时刻与原工作区保护

| 项 | 实测 |
|---|---|
| 冻结时间 | `2026-12-15T01:53:50Z` |
| 源仓库 | `/d/Project/brickkit` |
| HEAD | `59f16d4a8d123fa6dc8192b18b0aac03cc755977` |
| origin/main | `0e975087df03be07480397f57aefdd43c3814e55` |
| 冻结前 `git status --porcelain -uall` | 5,209 条 `??` + 32 条 `M` |
| 冻结前状态清单哈希 | `5ad1baef6b9e5879775be28ef3712d779836204b255e80c0c88425b9d286f8c2` |
| 全部命令后复核 | HEAD 未变；已跟踪修改仍为 32 个；未跟踪条目在完成测试后复核为 5,213，写入本报告后为 5,214（含并发工作者新增条目） |
| 本轮允许写入 | 仅 `docs/phase28-delivery-check.md` 与 `out/orca-round2/delivery/`；其余写入只在仓库外临时副本内 |

状态清单哈希只能说明同一批路径和状态码，不证明脏文件内容未变；本轮未对原仓库文件做写操作，也未执行任何 Git 写命令。

## 2. 临时交付快照

临时目录：`/tmp/brickkit-phase28-round2-sSNNRe`（Windows：`C:\Users\Administrator\AppData\Local\Temp\brickkit-phase28-round2-sSNNRe`）。副本中只有 `repo/` 与 `logs/`，`repo/` 内**没有 `.git`、没有符号链接、没有硬链接回原文件**。

组装命令（cwd 为原仓库根）：

```bash
node "$SNAP/logs/copy-snapshot.mjs" "D:/Project/brickkit" "$SNAP"
```

组装规则来自 `docs/phase28-baseline.md`：

- `git ls-files -z` 列出的 11,258 个跟踪文件按**当前工作区内容**普通文件复制；
- `git status --porcelain=v1 -uall -z` 中的必需未跟踪文件 95 个普通文件复制，覆盖 `beta/` 6、`docs/` 16、`examples/` 2、`scripts/` 5、`src/` 22、`test/` 31、`tools/` 13（含 Phase 25–30 的新源码、测试、夹具、文档与示例）；
- `node_modules` 独立复制，185,082,815 字节，聚合 SHA256 `ac16fb90b1921354bd979c977aa5af5b55a75c22f98b7d902b2e50bb5984a188`；
- 排除：`0`、`nul`、5,112 条 `reconstructions/` 归档、`out/`、任何 `.git` 元数据、凭据/密钥类路径；排除共 5,114 条；
- 没有下载或安装依赖，没有复制私有照片 `D:/bingdown/黄灰小飞船` 或任何凭据。

逐文件 SHA256 清单：`out/orca-round2/delivery/manifest.sha256.tsv`（11,355 行 = 表头 + 11,258 跟踪 + 95 未跟踪 + 1 个 node_modules 聚合行）。关键文件哈希见 `key-files.sha256`。复制统计见 `copy-summary.json`，排除清单见 `skipped.txt`。

写入风险预检：只在快照内扫描 `test/`、`src/`、`cli/`、`tools/`、`bench/`、`build.mjs`，未发现写向原仓库绝对路径的命令；唯一命中的原路径是 `test/phase16-subject-low-contrast-and-prescriptions.test.mjs:223` 的**只读可选夹具** `fs.existsSync` 回退，快照中不存在该文件时只是不启用可选用例。源 `node_modules` 无符号链接，副本也无符号链接。

## 3. 实际运行的命令与结果

所有构建/测试命令的 cwd 均为快照 `repo/`：

```bash
node build.mjs
npm run test:all
npm run test:e2e
```

`npm run test:e2e` 是因为 `npm run test:all` 的 `npm test && npm run test:e2e` 在 `npm test` 失败后被短路而单独补跑；未跳过、篡改或伪造任何测试。

### 3.1 构建

`node build.mjs` exit **0**；完整输出见 `out/orca-round2/delivery/build.log`。

```text
[build] 精选真实几何包：724 个 .dat，229 件，gzip 231 KB
[build] 全库按件几何清单：4609 件，声明 13792k 三角形 / gzip 93.5 MB（按件懒加载，不内联）
[build] 可添加零件清单：3958 件（全库 4609，剔除 651）
dist/viewer.html 9704 KB baked parts: 112
```

产物 `dist/viewer.html`：9,965,413 字节，SHA256 `8ee02956393bf4240afbed4a6a043a6113f867077e0fd4d6e242046b70797a29`。

### 3.2 全量命令 `npm run test:all`

exit **1**；完整输出见 `out/orca-round2/delivery/test-all.log`。

| tests | suites | pass | fail | cancelled | skipped | todo | duration |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 4,117 | 11 | 4,086 | 18 | 0 | 13 | 0 | 2,567,775.4263 ms（约 42 分 48 秒） |

由于 `npm test` 失败，`test:all` 中的 E2E 未由该命令执行。

### 3.3 单独 E2E `npm run test:e2e`

exit **0**；完整输出见 `out/orca-round2/delivery/test-e2e.log`。

| tests | suites | pass | fail | cancelled | skipped | todo | duration |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 142 | 0 | 142 | 0 | 0 | 0 | 0 | 150,357.2499 ms（约 2 分 30 秒） |

合计本轮独立执行：4,259 tests、4,228 pass、18 fail、13 skipped、0 cancelled。

## 4. 失败清单与分类

完整失败索引：`out/orca-round2/delivery/failure-index.txt`；逐条错误片段：`failure-details.txt`。

**首个可定位错误**（日志第 14–19 行）：`test/60239-articulated-integration.test.mjs` 在模块 import 阶段调用 `scripts/gen-60239-manual-v3.mjs:18` 读取 `assets/instructions-lego/60239_book1.pdf`，报 `ENOENT`。第一组曾据此写“源树同样没有”，该判断已由第二组只读 `fs.statSync`/`sha256sum` 证伪：PDF 实际存在于源工作区但被 Git 忽略，第一组纯交付快照未复制它。以下 §4–§7 保留为第一组原始记录，实际原因以 §8 复核为准。

18 条按可定位原因分类：

| 分类 | 数量 | 失败项 |
|---|---:|---|
| 缺失非仓库输入 / 生成物 | 15 | `test\60239-articulated-integration.test.mjs`（说明书 PDF）、`step39 hood locks...`（PDF）、`test\60239-manual-v3.test.mjs`（PDF）、`real 60239 route...`（PDF）、`no silent fallback: DAT 缺失...`（缺 `catalog/ldraw-full/parts/11303.dat`）、`夹具契约 NEW-3`（缺 `out/_trackb_baseline/*.scaffold.brick.json`）、`[calib-cache]`（缺可选 `out/photo-loop-delivery-validation/calib-cache`）、`revise-symmetry` S06 两项（缺 `out/_probe/diag-norender.json`）、`wing-metrics-v2` WM2.1–WM2.6 六项（缺 `out/photo-fidelity/baseline-local/annotation/wings.annotation.json`） |
| 快照位置假设（副本位于系统临时目录内） | 3 | `[SP-2] 沙箱重定向`（ROOT 本身在 `os.tmpdir()` 下，导致“真实仓库根应被拒”不成立）、`W2.2 mcp real stdio...`（越界相对路径仍落在系统临时目录内，错误文本不匹配）、`diagnose：有真值 + 上界夹具...`（跨平台 `path.relative` 在同盘下返回相对路径，断言期望绝对路径） |
| 可归为纯产品代码回归 | 0（第一组暂判，已被 §8 修正） | 本轮没有定位到这类失败；但不能据此宣称最终合并态无代码问题 |

13 条跳过均为显式条件跳过，包括缺少 `out/astra-ab`、缺少 `catalog/ldraw-full/`、缺少官方说明书 PDF、缺少实拍样本、未设置 `BRICKKIT_SLOW_TESTS=1`、缺少 `out/phase18f/report.json` 等；未把跳过写成通过。

## 5. 交付范围、来源与漏收风险

- **来源**：原仓库当前工作区内容（`git ls-files` 跟踪文件）+ 上列 95 个必需未跟踪文件；`node_modules` 为本地已安装副本。
- **覆盖范围**：Phase 25 Beta 输入/构建/检查工具，Phase 26 几何与目录，Phase 27 Technic 对，Phase 28 基线，Phase 29 前景，Phase 30 局部关节修复，以及既有全量顶层/E2E 测试。
- **明确排除**：`reconstructions/` 5,112 条无关归档、`0`、`nul`、`out/` 生成物、私有照片、凭据/密钥、`.git` 元数据。
- **漏收风险 1**：`out/` 被刻意排除，导致依赖既有生成产物的 10 条用例失败；这些失败不能读作代码缺陷。
- **漏收风险 2（已由 §8 修正）**：第一组曾写 `assets/instructions-lego/60239_book1.pdf` 与 `catalog/ldraw-full/` 本就不在仓库/快照中；实测它们是 Git 忽略但实际存在的本机输入，第一组纯交付快照按排除规则未复制，第二组已按需少量补齐；不能补造。
- **漏收风险 3**：快照无 `.git`，`P16T.20` 等依赖 `git status` / `git diff` 的检查无法按真实提交边界判定；这不是伪造 Git 的理由。
- **漏收风险 4**：共享树并发变化，冻结快照不是最终合并态；其他两人的新功能可能在本轮后改变接口或测试结论。
- **未回写**：所有命令均未写回原仓库；原 HEAD、索引、分支、工作区既有修改未被改变。

## 6. 日志与哈希产物

均位于 `out/orca-round2/delivery/`：

- `freeze-time.txt`、`source-state.txt`：冻结时刻与原仓库状态。
- `copy-summary.json`、`manifest.sha256.tsv`、`skipped.txt`、`key-files.sha256`：快照来源、逐文件哈希与排除清单。
- `copy-error.log`：复制错误（空文件，表示无错误）。
- `build.log`、`build-output.sha256`：构建输出与产物哈希。
- `test-all.log`、`test-e2e.log`：完整测试原始输出。
- `failure-index.txt`、`failure-details.txt`：失败项索引与逐条错误片段。

## 7. 结论

隔离交付构建成功；全量回归未完成全绿：4,086/4,117 通过，18 失败、13 跳过，`test:all` exit 1。单独 E2E 142/142 通过。以上为第一组纯交付快照结论；其关于“15 条缺输入、3 条临时目录假设、0 条代码回归”的分类已被 §8 第二组环境对照修正，不能作为最终分类。正式验收仍需在包含真实前置输入、正确 Git 元数据且并发工作结束后，对最终合并态重新执行。

## 8. 第二组环境对照复核（Phase 28 返工）

### 8.1 更正与范围

第一轮复核发现第一组“源树同样没有”的判断有误。复核前只做只读确认，结果与协调者补充的实测一致：

| 资源 | 实测状态 | SHA256 / 说明 |
|---|---|---|
| `assets/instructions-lego/60239_book1.pdf` | regular file，6,837,197 字节 | `35e59021f29942d9d19c3ac62a28a8915d35506ffbe546f89ace710c6a887436` |
| `catalog/ldraw-full/parts/11303.dat` | regular file，3,518 字节 | `694f738fdb2aab5c4a486ecdf13ae2971e93bf070d59fc583315db9c531b68d0` |
| `out/_trackb_baseline/` | directory，存在 | 含 `lantern/cottage/mecha.scaffold.brick.json` 等生成物 |
| `out/photo-loop-delivery-validation/calib-cache/` | directory，存在 | 含一个 64 位指纹 JSON 缓存 |
| `out/_probe/diag-norender.json` | regular file，352,527 字节 | `59932fb2fcadc252633aeabf2bc96bc46bd8238640d9a63b1a5c9c0698a8e983` |
| `out/photo-fidelity/baseline-local/annotation/wings.annotation.json` | regular file，3,141 字节 | `9c8dfa8725062a1ac942e2424901917774001a8689dbd100ed9f56a4ce6401fd` |

这些资源**被 Git 忽略但本机源工作区实际存在**。第一组纯交付快照按“只收 git ls-files + 必需未跟踪源码、排除 out/ 与大素材”的规则未复制它们，属于交付快照漏收，不是源树缺文件。第一组日志和数字不改写；本节为第二组补验记录。

### 8.2 第二组快照与隔离环境

- 使用第一组原始冻结快照的另一份普通副本：`D:/brickkit-round2-recheck-AS07KT/repo`；没有 `.git`、没有硬链接回原文件。
- 冻结源码哈希复核：`package.json`、`build.mjs` 与第一组 `key-files.sha256` 一致；18 条原失败所在的 12 个测试文件哈希与原工作区逐一 `SAME`。见 `recheck/frozen-source-hashes.txt`。
- 本机既有输入按需少量复制 13 个文件（1 个 PDF、5 个 LDraw `.dat`、3 个 scaffold JSON、1 个校准缓存、1 个诊断 JSON、2 个 wing 输入 JSON），共约 13.7 MB；没有复制整个 `out/`、整个 `ldraw-full/`、私人照片或凭据；每个复制件与原文件哈希一致，见 `recheck/supplemental.sha256`。
- 测试进程环境：`TMP=TEMP=TMPDIR=D:/brickkit-round2-recheck-AS07KT/tmp/testtmp`，仓库位于 D 盘但不在该 `os.tmpdir()` 下，解决第一组“repo 自身位于系统临时目录内”造成的沙箱/路径断言假象。该环境变量只对测试进程生效；没有改源码、测试、配置、断言或 Git。

### 8.3 18 个原失败的逐文件复跑

命令（cwd 为第二组快照 `repo/`，逐文件完整运行，未改测试）：

```bash
TMP=... TEMP=... TMPDIR=... node --test test/<failing-file>.test.mjs
```

12 个文件覆盖原 18 条失败（含两个 import 即失败的套件）。结果见 `recheck/recheck-files.log`：

| 文件 | tests | pass | fail | skip | exit |
|---|---:|---:|---:|---:|---:|
| `test/60239-articulated-integration.test.mjs` | 3 | 3 | 0 | 0 | 0 |
| `test/60239-feedback.test.mjs` | 8 | 8 | 0 | 0 | 0 |
| `test/60239-manual-v3.test.mjs` | 8 | 8 | 0 | 0 | 0 |
| `test/60239-single-pass.test.mjs` | 36 | 36 | 0 | 0 | 0 |
| `test/assembly-access.test.mjs` | 11 | 11 | 0 | 0 | 0 |
| `test/edit-and-mcp.test.mjs` | 2 | 2 | 0 | 0 | 0 |
| `test/minifig-native-interfaces.test.mjs` | 24 | 24 | 0 | 0 | 0 |
| `test/part-f1-loop.test.mjs` | 9 | 8 | 1 | 0 | 1 |
| `test/phase7-hygiene-and-ceilings.test.mjs` | 13 | 13 | 0 | 0 | 0 |
| `test/photo-loop-delivery.test.mjs` | 13 | 13 | 0 | 0 | 0 |
| `test/revise-symmetry.test.mjs` | 6 | 6 | 0 | 0 | 0 |
| `test/wing-metrics-v2.test.mjs` | 6 | 6 | 0 | 0 | 0 |

逐项对应关系：原 PDF 缺失导致的 articulated-integration、feedback step39、manual-v3 文件级失败、assembly-access 共 4 条均转绿；`[SP-2]` 与 MCP 越界路径 2 条因把测试 TEMP/TMP/TMPDIR 放在与 repo 不同的独立目录、使“repo 根在 os.tmpdir() 内”的假象消失而转绿；DAT 缺失、phase7 夹具、calib 缓存、2 个 symmetry、6 个 wing-metrics 共 11 条因补齐真实本机输入转绿；`part-f1-loop` 1 条仍失败。wing 测试读取的是用户既有 `D:/bingdown/黄灰小飞船` 目录，未复制私人照片，也未把照片写入仓库或日志。

### 8.4 仍未解决的 `part-f1-loop`

`test/part-f1-loop.test.mjs:189` 期望 `partF1.binding.truth` 等于绝对路径 `D:/brickkit-round2-recheck-AS07KT/tmp/testtmp/bk-pf1-ok-*/truth/ok.truth.brick.json`，实际实现返回相对路径 `../tmp/testtmp/bk-pf1-ok-*/truth/ok.truth.brick.json`。本次 repo 与 TMP 同在 D 盘，已排除跨盘 `path.relative` 退化为相对路径的解释；且源码/测试哈希未改。因此这是**冻结源码中的实现与测试断言不一致**，分类为代码/测试契约问题，不能归为缺输入或环境。

### 8.5 有前置输入的完整快照回归

在第二组快照执行：

```bash
TMP=... TEMP=... TMPDIR=... npm run test:all
TMP=... TEMP=... TMPDIR=... npm run test:e2e
```

`npm run test:all` exit **1**，完整输出见 `recheck/test-all-supplemented.log`：

| tests | suites | pass | fail | cancelled | skipped | todo | duration |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 4,126 | 11 | 4,113 | 2 | 0 | 11 | 0 | 2,333,685.7064 ms（约 38 分 54 秒） |

相比第一组 4,117 tests / 13 skipped，补齐输入后多执行 9 条、少跳过 2 条。两条失败：

1. `test/engine-c3-st04-closure.test.mjs` 的 `ST-04 60239 依赖闭包`：错误为 `闭包文件数占全镜像 35.82%`。这是补验时只复制 5 个 `.dat` 而非完整 `catalog/ldraw-full/` 造成的**补验输入不完整**；上一轮由协调者建议的自选限制禁止复制整个 LDraw 镜像，故当时未补齐；该限制不是用户要求，已在最终复核中改为只在本机 D 盘临时副本内补齐完整镜像（见 §9）。该失败不是产品代码回归，但说明当前补验快照不是完整 LDraw 环境。
2. 上述 `part-f1-loop` 的 `diagnose：有真值 + 上界夹具...`：仍为相对路径 vs 绝对路径断言不一致，属**代码/测试契约问题**。

因 `npm test` 失败，`test:all` 的 E2E 被 `&&` 短路；随后单独运行 `npm run test:e2e` exit **0**，142/142 通过、0 skipped，见 `recheck/test-e2e-supplemented.log`。补验合计 4,268 tests、4,255 pass、2 fail、11 skipped、0 cancelled。局部逐文件复跑 11/12 文件通过不能等同全套通过。

### 8.6 第二组结论与边界

- 原 18 条失败的实际原因：17 条由第一组交付快照漏收 Git 忽略的本机输入或 repo 位于系统临时目录造成，补齐输入/改 D 盘测试临时目录后转绿；1 条 `part-f1-loop` 是冻结源码中的实现/断言不一致。
- 第二组完整快照仍有 2 条失败：1 条是刻意不复制完整 LDraw 镜像造成的补验环境限制，1 条是真实代码/测试契约问题；因此**不能宣称整体验收通过**，也不能再说“0 代码回归”。
- 所有复核只针对 2026-12-15T01:53:50Z 冻结源码；未合入其他两人的并发开发，未执行 merge/rebase/commit，未改原工作区 Git 状态。最终验收需在并发开发结束、真实输入齐全且 Git 元数据合法的工作区重新执行。

## 9. 最终两项定向复核（不改源码/测试）

保留第一、二组全部原始日志和结论；本节只追加最后两项针对性验证。没有重跑整个 `npm test`。上一轮“禁止复制整个 LDraw 镜像”是协调者当时给出的自选限制，不是用户要求；本轮只在 D 盘独立临时副本内补齐完整镜像，未写入主仓库、`out/prd-v2`、Git、依赖或用户目录。

### 9.1 `part-f1-loop`：跨盘才是通过条件

冻结副本仍为 `D:/brickkit-round2-recheck-AS07KT/repo`，`package.json`/`build.mjs` 与两个目标测试文件均通过原哈希复核。两组进程级环境：

- D 盘同盘：`TMP=TEMP=TMPDIR=D:/brickkit-round2-recheck-AS07KT/tmp/testtmp`，`os.tmpdir()` 实测为 `D:\brickkit-round2-recheck-AS07KT\tmp\testtmp`。
- C 盘跨盘：`TMP=TEMP=TMPDIR=C:\Users\Administrator\AppData\Local\Temp\phase28-crossdrive-waoNHA`，`os.tmpdir()` 实测为同一 C 盘路径；repo 仍在 D 盘。

命令（cwd 均为冻结副本 repo）：

```bash
TMP=... TEMP=... TMPDIR=... node --test test/part-f1-loop.test.mjs
```

结果：

| 环境 | tests | pass | fail | skip | exit |
|---|---:|---:|---:|---:|---:|
| D repo + D TEMP（同盘） | 9 | 8 | 1 | 0 | 1 |
| D repo + C TEMP（跨盘） | 9 | 9 | 0 | 0 | 0 |

D 盘同盘失败项仍是 `diagnose：有真值 + 上界夹具...`：测试期望绝对路径 `D:/.../tmp/testtmp/bk-pf1-ok-*/truth/ok.truth.brick.json`，实际为 repo 相对路径 `../tmp/testtmp/bk-pf1-ok-*/truth/ok.truth.brick.json`。C 盘跨盘时同一测试 9/9 通过。一次 C 临时路径字符串解析错误造成的无效运行已废弃并用真实 `os.tmpdir()` 路径重跑，不作为结论。

证据链：

- `test/part-f1-loop.test.mjs:189` 断言 `partF1.binding.truth === layout.truthFile.split(path.sep).join('/')`，即期望库外真值路径保持绝对字符串。
- `tools/photo-loop/stages.mjs:497` 直接写入 `binding.truth = binding.truth`；该值来自 `resolvePartF1Binding()` 的 `expected.truth`（`stages.mjs:407`）。
- `tools/photo-loop/protocol.mjs:132` 用 `relPosix(root, abs(truthRaw))` 生成 `truth`；`relPosix`（`protocol.mjs:162`）是 `path.relative(root, file).split(path.sep).join('/')`。同一文件的绝对路径保存在 `truthFile`（`protocol.mjs:133`），用于 `stages.mjs:465` 实际读取。
- Windows 上 `path.relative()` 跨盘时返回目标绝对路径，同盘时返回 `../tmp/...` 相对路径。因此 C 盘通过是**跨盘巧合**，不表示 D 盘同盘问题已解决。

本轮不改产品或测试。最小修复建议：先明确 `binding.truth` 契约——若它应是可审计的 repo 相对路径，则测试第 189 行应对 `path.resolve(ROOT, partF1.binding.truth)` 与期望绝对路径比较；若契约要求绝对路径，则 `protocol.mjs:132` 应显式输出 `truthFile` 的 posix 绝对形式，并同步复核导出门禁的过期绑定判定。二者只能选其一，验收阈值不动。

### 9.2 `ST-04`：完整 LDraw 镜像下通过

先核实空间：D 盘可用约 427 GB。源 `catalog/ldraw-full/` 为 37,107 个文件、555,061,894 字节（约 602 MB）。在 `D:/brickkit-round2-recheck-AS07KT/repo/catalog/ldraw-full/` 内用普通文件复制补齐完整镜像；复制件无符号链接回原树。源与副本的文件数、总字节数、聚合 SHA256 完全一致：

```text
files 37107 / bytes 555061894
sha256 fc87b32f2923aad056475d8678989a601cea4ce71fd87776bd4815790536b2bd
```

命令与结果：

```bash
TMP=... TEMP=... TMPDIR=... node --test test/engine-c3-st04-closure.test.mjs
# 1 tests / 1 pass / 0 fail / 0 skip / exit 0
```

同副本内直接调用冻结的 `runSt04()` 得到实际计数：闭包 264 文件 / 582,535 字节；工具按唯一 `.dat` 计数的整库镜像 36,966 文件 / 505,066,788 字节（目录物理文件总数 37,107，差额是非 `.dat` 文件与重名映射）；文件闭包比 `0.0071`（0.71%），字节比 `0.0012`（0.12%）；`missingRefs=0`、`unreferenced=0`、`notPackaged=0`、`byteIdentical=true`、`noDat=0`、`diskReads=264` 且等于闭包文件数、91 个摆放、`verdict=verified`。上一轮部分镜像（5 个 `.dat`）的 35.82% 是补验输入不足，不是代码失败。

### 9.3 最终边界

两项定向复核本身：`part-f1-loop` 跨盘 9/9 通过、同盘 8/9 失败；`ST-04` 完整镜像 1/1 通过；无 skip。它们解释了此前整套补验 `npm run test:all` 的 2 条失败：ST-04 是上一轮自选部分镜像限制导致的环境失败，完整镜像下消失；`part-f1-loop` 在同盘条件下仍失败，是测试与实现路径契约不一致，跨盘通过不能算已解决。**整套数字仍以第二组原始日志为准：4,126 tests / 4,113 pass / 2 fail / 11 skip；本轮没有重跑全套，也没有宣称整体验收通过。**
