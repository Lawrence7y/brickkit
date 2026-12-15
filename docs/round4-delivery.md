# Phase 28 第四轮交付复现报告

本轮为交付验收返工，修正了校验器的真实 JSON/退出码语义、built-only 校验、路径边界与测试清理问题；构建与查看器哈希沿用上一轮已确认结果，没有重新构建或重复浏览器测试。

## 1. 第三轮来源核对

- `docs/round3-integration.md` 记录的冻结时间：`2026-12-15T06:49:30Z`；独立快照：`D:/phase28-round3-integration-Vtg4Ii/repo`；兄弟临时目录为其 `tmp/testtmp`。
- 第三轮 `dist/viewer.html` 实测 SHA256 = `49150a3f4660e42989f392d547030763192a952b4da444a0c3a6c41a50509388`，与报告一致。
- `out/orca-round3/integration/target-hash-check.txt` 中 17 个集成目标（第三轮修正的 `test/part-f1-loop.test.mjs`、`test/phase29-refine.test.mjs`、CLI、foreground-refine、subject-candidates、wing-support、snot-seam、pivot-check 与全部 `phase30-*` 测试）均标为 `SAME`，本轮逐项复核仍与源文件哈希一致。
- `out/orca-round3/integration/manifest.sha256.tsv` 的表头为 `source / relpath / bytes / sha256`。本轮从该清单导出正式源码校验清单时，排除构建产物 `dist/` 与两个聚合目录行（`node_modules/`、`catalog/ldraw-full/`），并把历史来源标签统一归一为通用 `source`；没有生成假哈希。
- 第三轮明确记录了 `docs/images/*.png` 6 个跟踪文件曾被过宽的图片排除规则误过滤、随后按 `git ls-files` 原样补入；本轮源码清单包含这 6 项并逐一校验。
- 测试前置：第三轮因组装脚本排除 `out/...`，初次 10 条测试因缺本机输入失败；随后从已核验独立副本补入 8 个 Git 忽略但真实存在的本机输入（60239 说明书 PDF、scaffold、calib cache、诊断 JSON、wing 夹具等），所有复制件哈希一致。**这些是 Git 忽略的本机测试资源，不是正式运行输入**；未复制到交付目录，也未写入报告或日志内容。没有把“排除私人数据导致普通构建缺测试输入”误判为全量回归通过。

第三轮最终回归仍是：`npm test` 4,180 tests / 4,169 pass / 11 skip，`test:e2e` 142/142，`test:all` exit 0；本轮不重跑全量，也不改变该结论。

## 2. 新增交付校验工具与测试

`tools/verify-delivery.mjs` 是通用、只读的交付快照校验器：

- 接受 `--root <dir>` 与 `--manifest <tsv>` / `--built <tsv>` 至少一项，二者均可重复；支持 `--built` 单独校验，不再需要伪造 source 清单。
- 固定 TSV 表头为 `source<TAB>relpath<TAB>bytes<TAB>sha256`；表头首列字面量固定为 `source`，数据行首列为行类型 `source` 或 `built`。
- `source` 表示构建前源码/输入，`built` 表示构建后产物；分别统计，避免把构建前后状态混为一谈。
- 只接受仓库内 POSIX 相对路径；拒绝绝对路径、盘符、反斜线、`..`、空段、NUL、重复项与空清单；跨清单重复（Windows 下忽略大小写）也拒绝，包括同路径同时伪装为 source/built。
- 读文件前逐级 `lstat` 根下路径组件，拒绝符号链接/Junction，并用 `realpath` 复核目标仍处于 root 内；最终目标必须是普通文件。
- 严格比较文件字节数与 SHA256；校验失败 exit 1，参数/清单格式错误 exit 2，清单或根目录读取错误 exit 3，通过 exit 0。
- `--json` 只向 stdout 输出单个合法 JSON；退出码另记在 `verify-summary.txt`，不追加到 JSON 文件。

`test/round4-delivery.test.mjs` 用 `node:test` 上下文 `t.after` 清理真实临时夹具，覆盖正常 source/built 校验、built-only CLI、JSON 输出、缺文件、哈希不符、单清单与跨清单重复、空清单、错误表头、路径穿越、目录 Junction 越界、直接 API 拒绝空/不安全/重复/无效行类型及参数退出码；失败不再被静默忽略。实际运行：

```bash
node --test test/round4-delivery.test.mjs
```

结果：7 tests / 7 pass / 0 fail / 0 skipped / exit 0；`node --check tools/verify-delivery.mjs` exit 0。日志：`new-test.log`、`tool-syntax.log`、`new-test-summary.txt`。

## 3. 独立构建复现

新临时副本：`D:/phase28-round4-build-0YW6wz/repo`，由第三轮冻结副本普通文件复制得到；无 `.git`、无链接回原树、无写回原仓库。源 `build.mjs`、`package.json` 与 4 个关键集成文件哈希记录在 `source-key-hashes.txt`。命令：

```bash
node build.mjs
```

工作目录为独立副本，`TMP/TEMP/TMPDIR` 指向其兄弟 `tmp/testtmp`。exit **0**；输出：

```text
[build] 精选真实几何包：724 个 .dat，229 件，gzip 231 KB
[build] 全库按件几何清单：4609 件，声明 13792k 三角形 / gzip 93.5 MB（按件懒加载，不内联）
[build] 可添加零件清单：3958 件（全库 4609，剔除 651）
dist/viewer.html 10206 KB baked parts: 120
```

复现产物 SHA256：

```text
49150a3f4660e42989f392d547030763192a952b4da444a0c3a6c41a50509388
```

与第三轮 `49150a3f…` **字节一致**。主树当前 `dist/viewer.html` 的 SHA256 为 `550cf585db78034b488cf53c57816bee1849833795d0858407d69f91ae8f4599`，与冻结复现产物不同；本轮未覆盖或修改主树 `dist`。

## 4. 正式交付物与校验

交付目录 `out/orca-round4/delivery/`：

- `viewer.html`：从独立副本构建产物复制的标准查看器，10,478,946 字节，SHA256 `49150a3f…`。
- `source-manifest.tsv`：从第三轮原始清单导出的 11,375 条源码/输入文件哈希（已排除 `dist/` 与聚合目录行）。
- `built-manifest.tsv`：单个正式构建产物 `viewer.html` 的哈希。
- `verify-source.json`：正式命令 `node tools/verify-delivery.mjs --root D:/phase28-round4-build-0YW6wz/repo --manifest out/orca-round4/delivery/source-manifest.tsv --json`，单一合法 JSON，11,375/11,375、source=11,375、built=0、problems 0，exit 0。
- `verify-built.json`：正式命令 `node tools/verify-delivery.mjs --root out/orca-round4/delivery --built out/orca-round4/delivery/built-manifest.tsv --json`，单一合法 JSON，1/1、source=0、built=1、problems 0，exit 0。
- `verify-summary.txt` 单独记录两个退出码；`json-parse-check.txt` 记录用 Node `JSON.parse` 读取两个 JSON 的实际计数。旧版曾把 `exit=0` 追加进 JSON 导致 parse 失败，并用 built-as-source 伪装产物、误报 source=1/built=0；本轮已删除 `built-as-source.tsv`，不再复现该误计。
- `viewer.sha256`、`viewer-smoke.log`、`new-test*.log`、`tool-syntax.log`：必要哈希与日志。

离线冒烟使用项目已有 `test/e2e/tier4-browser-workflows/01-workbench-and-mask-e2e.test.mjs`，在独立副本内执行：2 tests / 2 pass / 0 fail / 0 skip / exit 0。没有另写浏览器脚本，也没有把冒烟写成完整 E2E 或全量回归。

## 5. 边界与剩余风险

- 本轮产物是**标准查看器**，可直接作为单文件页面打开并加载示例；它不是“已完成机甲”交付版。未过接缝门禁的机甲不得作为交付版。
- 第三轮模型 `out/orca-round3/seam/combined/model.brick.json` 的 SHA 已在上轮核对为 `81336a01…`；该模型剩余七条通缝未在本轮处理。
- 第三轮主树 P16T.20 冻结路径仍被触碰，隔离快照无 `.git`，不能据此证明原工作区工程卫生通过。
- 11 个历史 skip 仍是 skip，不计入通过；本轮新测试 0 skip，但不替代完整回归。
- 只使用本地文件、Node、只读 Git；没有提交、推送、发布、安装、下载、上传或另派代理。原工作区本轮除新增工具/测试/报告/交付目录外保持只读。
