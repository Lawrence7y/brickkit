# Phase 28 第三轮最终集成验收报告

本轮从实际共享工作区冻结最新集成代码，在仓库外新建独立 D 盘快照执行构建与完整回归；只新增本报告和 `out/orca-round3/integration/` 下文本日志/哈希，未改主工作区其它文件、测试、配置、门禁、`dist`、Git，未提交/推送/上传/下载，未另派代理。上一轮快照与记录保持原样。

## 1. 冻结与隔离快照

| 项 | 实测 |
|---|---|
| 冻结时间 | `2026-12-15T06:49:30Z` |
| 源工作区 | `/d/Project/brickkit` |
| HEAD | `59f16d4a8d123fa6dc8192b18b0aac03cc755977` |
| origin/main | `0e975087df03be07480397f57aefdd43c3814e55` |
| 冻结前状态 | `git status --porcelain -uall`：5,231 `??` + 33 `M`，状态清单 SHA256 `352b4f74d90957a54194147aaa1ad4f2561674592e92fca69d7b32521cfdcbd5` |
| 跟踪文件 | `git ls-files`：11,258 |
| 独立快照 | `D:/phase28-round3-integration-Vtg4Ii/repo` |
| 兄弟临时目录 | `D:/phase28-round3-integration-Vtg4Ii/tmp/testtmp` |
| `os.tmpdir()` 实测 | `D:\phase28-round3-integration-Vtg4Ii\tmp\testtmp` |
| 快照约束 | 普通文件复制；无 `.git`、无初始 `out/`、无硬链接/符号链接回原树；未复制 `0`、`nul`、5,112 条 `reconstructions/`、凭据、私人照片或整个原 `out/` |

组装方式：`git ls-files` 当前内容 + `git status -uall` 中的必需未跟踪源码/测试/夹具/脚本/Beta 六输入/文档/示例，共复制 11,252 个跟踪文件、117 个未跟踪文件；另外从已核验的独立副本复制 `node_modules`（2,204 files / 185,082,815 字节 / 聚合 SHA256 `ac16fb90…`）与完整 `catalog/ldraw-full`（37,107 files / 555,061,894 字节 / 聚合 SHA256 `fc87b32f…`）。两个聚合哈希与上轮验证值一致。文档图片 `docs/images/*.png` 是跟踪文件，初次被过宽的“私人图片”规则误排除，随后从 `git ls-files` 原样补入 6 个并校验哈希；没有复制任何私人照片。

逐文件哈希清单见 `out/orca-round3/integration/manifest.sha256.tsv`；复制统计见 `copy-summary.json`。

## 2. 最新集成文件核对

以下文件在源工作区与快照中逐一 SHA256 相同（完整值见 `target-hash-check.txt`）：

- `test/part-f1-loop.test.mjs`（第三轮路径测试修正）：`14aa24799a53…`
- `test/phase29-refine.test.mjs`：`999ff8cb8f7e…`
- CLI 修正：`cli/brickkit.mjs` `c3f571cb64a3…`、`tools/plan-repair.mjs` `aa72d959c1d4…`，并收录全部 `tools/repair-*.mjs`
- `src/core/photos/foreground-refine.js`、`src/core/photos/subject-candidates.js`
- `src/core/repair/wing-support.js`、`src/core/repair/snot-seam.js`、`src/core/repair/pivot-check.js`
- 全部 Phase 30 测试：`phase30-local-joint-repair`、`phase30-shoulder`、`phase30-shoulder-pivot`、`phase30-snot-seam`、`phase30-snot-seam-multi`、`phase30-wing-support`

## 3. 真实本机补充输入

按上轮 `out/orca-round2/delivery/recheck/supplemental.sha256` 的 8 条实际输入清单，从已核验独立副本补入：60239 说明书 PDF、3 个 scaffold JSON、1 个 calib 缓存、1 个诊断 JSON、`photos.verified.json` 与 `wings.annotation.json`。每个复制件与源哈希一致，见 `supplemental-restore.txt`；不把实体素材写入交付或日志。

第一轮全量运行曾因组装脚本把这些 `out/...` 补充路径按排除规则过滤，导致 10 条用例报 `ENOENT`（phase7 夹具、calib 缓存、2 条 symmetry、6 条 wing）。定位后**只在快照内**补入上述真实输入，4 个相关文件复跑全部通过：`phase7 13/13`、`photo-loop 13/13`、`revise-symmetry 6/6`、`wing-metrics 6/6`，见 `failed-files-rerun.log`。这不是修改测试或放宽断言。

## 4. 构建

命令（cwd 为隔离快照 repo）：

```bash
node build.mjs
```

exit **0**；输出：

```text
[build] 精选真实几何包：724 个 .dat，229 件，gzip 231 KB
[build] 全库按件几何清单：4609 件，声明 13792k 三角形 / gzip 93.5 MB（按件懒加载，不内联）
[build] 可添加零件清单：3958 件（全库 4609，剔除 651）
dist/viewer.html 10206 KB baked parts: 120
```

产物 SHA256：`49150a3f4660e42989f392d547030763192a952b4da444a0c3a6c41a50509388`，大小由 `build-output.sha256` 记录；与主工作区 `dist/viewer.html` 未做回写或比较替换。

## 5. 完整回归

最终命令（cwd 为隔离快照 repo，测试子进程 `TMP/TEMP/TMPDIR` 均为兄弟 D 盘目录）：

```bash
npm run test:all
```

exit **0**。完整输出见 `test-all-final.log`。

| 套件 | tests | suites | pass | fail | cancelled | skipped | todo | duration |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `npm test`（`test/*.test.mjs`） | 4,180 | 11 | 4,169 | 0 | 0 | 11 | 0 | 2,626,676.1546 ms（约 43 分 47 秒） |
| `npm run test:e2e`（由 `test:all` 继续执行） | 142 | 0 | 142 | 0 | 0 | 0 | 0 | 209,211.5943 ms（约 3 分 29 秒） |
| 合计 | 4,322 | 11 | 4,311 | 0 | 0 | 11 | 0 | — |

第一轮带漏收输入的 `test:all` exit 1（4,180 tests / 4,159 pass / 10 fail / 11 skip）；补入真实输入并重跑相关文件后，最终 `test:all` 全绿。E2E 在最终运行中没有被短路；第一轮因 `npm test` 失败未执行 E2E，未另跑。所有第一轮失败与修复证据均保留在日志中，不把第一轮失败抹掉。

11 个 skipped 的原因见 `skip-reasons.txt`，均为显式条件跳过：`out/astra-ab` 本地数据不存在、`out/astra-ab/c` 不存在、AstraPose 本机 sample 缺失、缺少实拍样本、`out/phase18f/report.json` 未生成、未设置 `BRICKKIT_SLOW_TESTS=1`。**跳过不计入通过。**

## 6. 工程卫生与模型核对

主树只读核对 P16T.20 冻结路径：已跟踪修改含 `bench/manifests/{cottage,lantern-gt,mecha}.v1.json`、`src/core/diff.js`、`src/core/diff/{attribution,diff-ext,mask-extract,render-session}.js`；未跟踪新增含 `src/core/diff/{calibrate,mask-evidence,photo-scope,pose-record,report,roll-evidence}.js`。详见 `p16t20-main-tree.txt`。隔离快照没有 `.git`，因此本轮全绿**不能证明原工作区 P16T.20 通过**；原树提交边界卫生仍红，除非这些冻结改动被正确分组收录/提交。

`out/orca-round3/seam/combined/model.brick.json` 只读核对：20,049 字节，SHA256 `81336a01d559d4292905ad943ec8652027caf8a491f7e51c1700da8cb06fc826`，与已验收 hash 完全一致，见 `model-hash.txt`。本轮没有修改、重新收录或提交该模型，也没有把私人照片写入交付。该模型仍有剩余七条通缝，这一结论不属于本轮全量测试通过所覆盖的内容。

## 7. 结论与边界

隔离快照的最终集成回归通过：`node build.mjs` exit 0，`npm run test:all` exit 0，顶层 4,169/4,180（11 skip）+ E2E 142/142。该结论只针对 2026-12-15T06:49:30Z 冻结的集成代码和补齐的真实本机输入；主树 P16T.20 冻结路径仍被触碰，模型剩余七条通缝仍需单独处理。不要把 11 个跳过写成通过，也不要把隔离快照全绿等同于主树工程卫生通过或最终物理验收通过。
