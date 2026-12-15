# Phase 28 第四轮工作区版本集成验收

本轮复用第三轮已验证的隔离构建与完整回归方法，对 2026-12-15T09:19:45Z 冻结的当前未提交工作区做集成验收。只包含两位 Astra 已完成的结构代码与校验工具；DeepSeek 的独立 Git 预演产物位于 `out/`，本轮未收录其候选。仅新增本文件和 `out/orca-round4/integration/` 下日志/清单/哈希；未改产品、测试、规则、主树 `dist`、旧快照、他人输出或 Git，未安装、未上传发布、未转派。

## 1. 冻结与快照范围

| 项 | 实测 |
|---|---|
| 冻结时间 | `2026-12-15T09:19:45Z` |
| 源工作区 | `D:/Project/brickkit` |
| HEAD | `59f16d4a8d123fa6dc8192b18b0aac03cc755977` |
| origin/main | `0e975087df03be07480397f57aefdd43c3814e55` |
| 冻结前状态 | `git status --porcelain -uall`：5,243 `??` + 33 `M`；状态清单 SHA256 `8d49496e71d656bfb84a2e9a99915aaa9247f2597435fa5b27af2e420cc0e272` |
| 跟踪文件 | `git ls-files`：11,258 |
| 独立快照 | `D:/phase28-round4-integration-ZNgXiy/repo` |
| 兄弟临时目录 | `D:/phase28-round4-integration-ZNgXiy/tmp/testtmp`，`os.tmpdir()` 实测同路径 |
| 复制内容 | 11,258 个跟踪文件当前内容 + 129 个必需未跟踪文件 + 8 个真实本机测试前置 |
| 依赖/资产 | `node_modules` 2,204 files / 185,082,815 字节 / 聚合 hash `ac16fb90…`；完整 `catalog/ldraw-full` 37,107 files / 555,061,894 字节 / 聚合 hash `fc87b32f…`，均从已验第三轮独立副本普通文件复制 |
| 排除 | `.git`、整个 `out/`、`0`、`nul`、5,112 条 `reconstructions/`、凭据/密钥、私人照片；无符号链接/硬链接回原树 |

组装使用普通文件复制，清单见 `manifest.sha256.tsv`，统计见 `copy-summary.json`。`source-manifest.tsv` 从原始清单排除聚合目录行后导出，使用新 `verify-delivery.mjs` 校验独立副本：11,395/11,395 通过，0 problems，exit 0。

## 2. 集成目标哈希核对

源工作区与独立副本逐一 SHA256 相同（`target-hash-check.txt`，0 个 DIFF）：

- Astra/Phase 30：`src/core/repair/snot-seam.js`、`src/core/repair/outer-bridge.js`、`src/core/repair/outer-bridge-motion.js`、`src/editor/motion-check.js`、`tools/repair-outer-bridge.mjs`、`test/phase30-outer-bridge.test.mjs`、`test/phase30-snot-seam-cross.test.mjs`、`test/phase30-snot-seam-cross-layer.test.mjs`
- 第四轮工具/测试：`tools/verify-delivery.mjs`、`test/round4-delivery.test.mjs`
- 第三轮回归基线：`out/orca-round3/integration/target-hash-check.txt` 中 17 项全部 `SAME`，包括 `test/part-f1-loop.test.mjs`、`test/phase29-refine.test.mjs`、CLI 修正和全部既有 `phase30-*` 测试

新收的 `plate-layer` 相关变化来自 `src/core/repair/snot-seam.js` 及其 cross/cross-layer 测试；`motion` 相关来自 `src/core/repair/outer-bridge-motion.js` 与 `src/editor/motion-check.js`。没有把 `out/orca-round4/reconcile/candidates/` 中的 Git 预演替代品复制进快照。

8 个 Git 忽略但本机真实存在的测试前置（60239 说明书 PDF、scaffold、calib cache、诊断 JSON、wing 夹具等）从第三轮已验独立副本按清单补入，未写入正式交付目录或日志内容；不把它们视为正式运行输入。

## 3. 构建

命令（cwd 为独立快照 repo，测试/构建进程 `TMP/TEMP/TMPDIR` 为兄弟目录）：

```bash
node build.mjs
```

exit **0**，输出见 `build.log`：

```text
[build] 精选真实几何包：724 个 .dat，229 件，gzip 231 KB
[build] 全库按件几何清单：4609 件，声明 13792k 三角形 / gzip 93.5 MB（按件懒加载，不内联）
[build] 可添加零件清单：3958 件（全库 4609，剔除 651）
dist/viewer.html 10206 KB baked parts: 120
```

构建产物 `dist/viewer.html` SHA256：`49150a3f4660e42989f392d547030763192a952b4da444a0c3a6c41a50509388`，与第三轮/第四轮交付标准查看器字节一致；用 `verify-delivery.mjs --built built-manifest.tsv` 单独校验 `built=1/source=0/problems=0`，exit 0。

## 4. 完整回归

命令：

```bash
npm run test:all
```

exit **0**，完整输出见 `test-all.log`。

| 套件 | tests | suites | pass | fail | cancelled | skipped | todo | duration |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `npm test`（`test/*.test.mjs`） | 4,202 | 11 | 4,191 | 0 | 0 | 11 | 0 | 3,140,270.2533 ms（约 52 分 20 秒） |
| `npm run test:e2e`（由 `test:all` 继续执行） | 142 | 0 | 142 | 0 | 0 | 0 | 0 | 148,548.7844 ms（约 2 分 29 秒） |
| 合计 | 4,344 | 11 | 4,333 | 0 | 0 | 11 | 0 | — |

没有失败项，`failure-index.txt` 为空；E2E 未被短路。11 个 skip 的原因见 `skip-reasons.txt`：`out/astra-ab` 本机数据不存在、`out/astra-ab/c` 不存在、AstraPose 本机 sample 缺失、缺少实拍样本、`out/phase18f/report.json` 未生成、未设置 `BRICKKIT_SLOW_TESTS=1`。**跳过不计入通过。**

## 5. 主树工程卫生与组合模型

主树只读核对 P16T.20 冻结路径：已跟踪修改仍含 `bench/manifests/{cottage,lantern-gt,mecha}.v1.json`、`src/core/diff.js`、`src/core/diff/{attribution,diff-ext,mask-extract,render-session}.js`；未跟踪新增含 `src/core/diff/{calibrate,mask-evidence,photo-scope,pose-record,report,roll-evidence}.js`，见 `p16t20-main-tree.txt`。隔离快照没有 `.git`，不能据此说主树 P16T.20 已通过；本轮也没有绕过 Git 检查。

组合模型 SHA256 实测匹配：

```text
66a79b6c6a0c14887fe9e1d88b874c8034e44325aae3266477b1c5f807ff632e
  out/orca-round4/combined/model.brick.json
  out/orca-round4/combined/verified.brick.json
  out/orca-round4/mecha/mecha.brick.json
```

`combined/model.brick.json` 是 brick JSON 组合模型，不是标准查看器 HTML；本轮构建的标准查看器是 `dist/viewer.html` / 第四轮交付 `viewer.html`（hash `49150a3f…`）。两者不得混淆。本轮未修改 `out/orca-round4/mecha/`，模型交付有独立负责人。

## 6. 结论与边界

当前未提交快照的隔离集成回归通过：`node build.mjs` exit 0，`npm run test:all` exit 0，顶层 4,191/4,202（11 skip）+ E2E 142/142。该结论只代表 2026-12-15T09:19:45Z 冻结的工作区快照和补齐的真实本机测试前置，不代表 HEAD/origin 分叉已合并，也不代表主树 P16T.20 工程卫生通过。

模型结论需与软件集成测试分开：`out/orca-round4/combined/validate.json` 对 SHA256 为 `66a79b6c…` 的 124 件组合模型给出 `ok: true`、`errors: []`、`warnings: []`、`connectedComponents: 1`、`largestComponentRatio: 1`；`out/orca-round4/combined/report.json` 与 `docs/round4-core.md` 记录四组双支点共轴、40 个单组与 10 个同步姿态通过。`out/orca-round4/combined/six/report.json` 的六面 `structuralGate.passed: true`、最低单面 0.8219、总分 0.8609410326。七条通缝属于第三轮 107 件基线；第四轮 124 件模型已另行执行 `validate --seam-audit --motion-audit` 并通过双审计，三条目标内缝消失，外缝与 z=-1 未复现。上述是数字模型的静态结构和离散姿态证据，未验证实物承载能力或完整连续行程，也未完成实物拼装/载荷签收；不同数字快照、标准查看器和 brick JSON 组合模型不能互相替代。
