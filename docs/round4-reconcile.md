# Phase 28 第四轮：Git 分叉与未提交改动的安全整合预演

日期：2026-12-15（UTC）。目标：只做**只读 Git 查询 + 仓库外临时普通文件副本上的预演**，给出可落地、已验证的本地整合候选与分组收录清单。未在主树或 `.git` 上写入，未执行 fetch、写索引、stash、提交、重置、切换、merge、rebase、建新仓库/worktree、推送、联网、配置修改；未改 README、产品、测试、`dist`、bench 或他人文件。新增仅 `docs/round4-reconcile.md` 与 `out/orca-round4/reconcile/`。

> 关键边界：`git merge-base HEAD origin/main` 无输出且 exit 1（**无共同祖先**）。下文 `git merge-file` 使用的基准是 **HEAD 一侧的树内容**，不是共同祖先；预演结果只能说明「以 HEAD 为树差异基准时三处上游改动能否干净叠放」，**不能**当作历史分叉可安全 merge/rebase 的证明，也不能冒充合并后 CI 通过。

## 1. 真实状态核实（2026-12-15T09:16:24Z 快照，之后复核未变）

| 项 | 实测 |
|---|---|
| `git rev-parse HEAD` | `59f16d4a8d123fa6dc8192b18b0aac03cc755977` |
| `git rev-parse origin/main` | `0e975087df03be07480397f57aefdd43c3814e55` |
| `git merge-base HEAD origin/main` | 无输出，exit 1（无共同祖先） |
| `git diff --stat HEAD origin/main` | 5 files changed, 111 insertions(+), 10 deletions(-) |
| 5 处树差异 | `A .github/workflows/ci.yml`；`M README.md`；`M src/core/identify-part.js`；`M src/core/sample-color.js`；`M test/photo-convert-boundary.test.mjs` |
| `git status --porcelain -uall` | 5,276 条：**33 `M` + 5,243 `??`**；状态清单 SHA256 `fb0fd0725edc6558d00a73103212fcb606a95e9d7f80c6102b2f51b60c1e511c` |
| 未跟踪分布 | `reconstructions/` 5,112；非归档 131：`test/` 42、`src/` 30、`docs/` 27、`tools/` 17、`beta/` 6、`scripts/` 5、`examples/` 2、`0` 1、`nul` 1 |
| 快照文件 | `out/orca-round4/reconcile/git-status-uall.txt`、`git-refs-and-tree-diff.txt`、`file-inventory.tsv`（5,276 行 + 表头，逐文件分类/大小/SHA256/mtime） |

与第三轮冻结（`docs/round3-integration.md`，`2026-12-15T06:49:30Z`，5,231 `??` + 33 `M`）相比：**33 个已跟踪修改逐文件哈希完全一致**；未跟踪非归档从 117 增至 131，其中 115 与第三轮清单哈希相同、2 件被并发改写（`src/core/repair/snot-seam.js`、`tools/repair-snot-seam.mjs`）、14 件为第四轮并行新增（`tools/verify-delivery.mjs`、`test/round4-delivery.test.mjs`、`test/phase30-snot-seam-cross.test.mjs`、`test/phase30-snot-seam-cross-layer.test.mjs`、`src/core/repair/outer-bridge.js`、`src/core/repair/outer-bridge-motion.js`、`tools/repair-outer-bridge.mjs`、`test/phase30-outer-bridge.test.mjs`、`docs/round3-integration.md`、`docs/round4-core.md`、`docs/round4-delivery.md`、`docs/round4-outer.md`、`0`、`nul`）。第四轮新文件另列见 §5。

## 2. 五处树差异：候选文件与冲突报告

候选目录 `out/orca-round4/reconcile/candidates/`（仅普通文件，未覆盖主树任何路径；清单与 SHA256 见 `candidates.sha256.tsv`）：

| 相对路径 | 候选来源 | 大小 | SHA256 | 本地未提交状态 | 冲突 |
|---|---|---:|---|---|---|
| `.github/workflows/ci.yml` | `origin/main` 原样（HEAD 无此文件） | 1,147 | `01d0756b60b8e439ea6873ed773cd918f989a27d0b3f304b73135f9d84a59f8c` | 本地不存在、未改 | 无 |
| `README.md` | **三方预演合成**：`git merge-file -p local HEAD origin/main`，exit 0 | 38,409 | `6063c6cb009d5421f2d6d8d1cbfb243337894829fb324760daa26853cf6f46a1` | ` M`（本地相对 HEAD 仅 +3 行插入，见下） | 无文本冲突；有 2 项需决策的**语义**歧义 |
| `src/core/identify-part.js` | `origin/main` 原样（隔离候选） | 23,416 | `260e25f86f3c900d89d37c62104186a6a08a0cae68b4e565ac1015e8c4106ceb` | **未改动**（工作区与 HEAD 逐字节相同） | 无（merge-file exit 0，结果 == origin/main） |
| `src/core/sample-color.js` | `origin/main` 原样（隔离候选） | 9,573 | `b9cab2ab0b4dbf9a3f650ce85cf6aa9021d8c8ad675a9e86eddb2ecc08a2691e` | **未改动**（与 HEAD 相同） | 无（merge-file exit 0，结果 == origin/main） |
| `test/photo-convert-boundary.test.mjs` | `origin/main` 原样（隔离候选） | 16,626 | `28d442bd6c7924d98e902e4763613d876f42820e7fd95c4f60fc84b4c2228d37` | **未改动**（与 HEAD 相同） | 无（merge-file exit 0，结果 == origin/main） |

逐件核实（`logs/candidate-conflict-report.txt`）：

- **README 逐行**：本地未提交改动只有 `README.md:53-55` 一段 3 行引用（链接 `docs/general-repair-closeout.md`）；`origin/main` 相对 HEAD 的 26 行净增是 CI 徽章、`<details>` 折叠与新增「快速开始」小节、原「快速开始」改名为「快速开始（完整说明）」。`git merge-file -p` 以 HEAD 内容为基准，exit **0**；合成候选相对 `origin/main` 恰好只多出本地那 3 行，本地插入被完整保留在「快速开始（完整说明）」一节内。这 3 行引用指向的 `docs/general-repair-closeout.md` **是未跟踪文件**，若不随批收录，README 链接会指向磁盘外文件（该文件当前确实存在，属未跟踪，见 §3 G6）。
- **README 需决策的语义歧义（不擅自裁决）**：① 合成候选里 `origin/main` 带来的两处「快速开始」小节文字仍是旧口径——`19 个核心文件、实测 57.7 s`（候选 `README.md:80,88`）与 `227 / 227 PASS（20 文件）` 的 2026-12-11 历史全套口径（候选 `README.md:10`），与 `docs/phase28-baseline.md` §4 记录的文档漂移一致；本轮未改写这些文字。② 徽章/CI 指向 GitHub `Lawrence7y/brickkit`，是否保留由用户决定。
- **其余三件**：工作区与 HEAD 逐字节相同（无本地未提交改动），故「未变可用 origin/main 版本做隔离候选」；`merge-file` exit 0 且结果与 `origin/main` 逐字节相同，无冲突。注意三件 `origin/main` 改动本身：`identify-part.js`/`sample-color.js` 把 `sharp` 从顶层静态 import 改为 memoize 动态 import（sharp 在 `package.json` 是 `optionalDependencies`）；测试改用 `createRenderSession` 失败回退 `createCpuRenderSession` 并显式传 `renderSession`。

## 3. 未提交改动分组收录清单（仅相对文件清单，不打包）

来源：`out/orca-round4/reconcile/file-inventory.tsv`（每文件带 git 状态、分类、字节、SHA256、mtime、相对第三轮清单状态）；按顶层批次的计数见 `file-inventory-summary.json`。

| 批次 | 文件数 | 内容（相对路径） | 约束 / 风险 |
|---|---:|---|---|
| **G0 对账候选** | 1 | `README.md`（用 §2 候选替主树脏版本需用户确认） | 不覆盖主树；候选在 `candidates/README.md` |
| **G1a 运行时源码（已跟踪修改）** | 17 | `cli/brickkit.mjs`；`src/core/builder.js`、`src/core/builder/mirror-pair.js`、`src/core/collision/boxes.js`、`src/core/connectors/matching.js`、`src/core/geom/angled-subassembly.js`、`src/core/mcp-visual.js`；`src/editor/{assembly/joint-panel,document-store,engine-adapter,joint-drag,model-scene,motion-check}.js`；`src/viewer/{booklet,booklet-page,main}.js`、`src/viewer/style.css` | 必须与 G1b 10 个依赖**同批**；`src/editor/*`、`src/viewer/*`、`src/core/mcp-visual.js` 依赖 `src/core/mechanism-pose.js` |
| **G1b 运行时依赖（未跟踪 10 个，不能漏收）** | 10 | `src/core/builder/catalog-source.js`、`src/core/collision/phase26-geometry-data.js`、`src/core/connectors/compatibility.js`、`src/core/diff/{calibrate,mask-evidence,photo-scope,pose-record,report,roll-evidence}.js`、`src/core/mechanism-pose.js` | 静态 import 核实（本轮重做）：`diff.js`←6 个 diff 子模块；`boxes.js`←phase26-geometry-data；`matching.js`/`angled-subassembly.js`←compatibility；`mirror-pair.js`←catalog-source；`mechanism-pose`←`diff-ext`/`render-session`/`mcp-visual`/`editor×6`/`viewer/booklet` 等。另 `src/core/connectors/compatibility.js` 还被 G5 的 `repair/hinge.js`、`repair/shoulder.js` 引用 |
| **G1c P16T.20 冻结路径（已跟踪修改 8）** | 8 | `bench/manifests/{cottage,lantern-gt,mecha}.v1.json`；`src/core/diff.js`、`src/core/diff/{attribution,diff-ext,mask-extract,render-session}.js`；其中三份 manifest 与 `diff.js` 同批同冻 | 主树仍红：14 个冻结路径（8 改 + 6 未跟踪 `src/core/diff/{calibrate,mask-evidence,photo-scope,pose-record,report,roll-evidence}.js`）被触碰，本轮只读核对未变。**不能通过重写或绕过 P16T.20 宣称通过**；提交边界需用户按 G1 正确分组收录后才能转绿 |
| **G1d 基准绑定（已跟踪修改 2）** | 2 | `bench/run-photo-benchmark.mjs`、`docs/photo-benchmark-implementation.md` | 与三份 manifest 同批；本轮 blob 核对 3 份 manifest 全部 code 条目在当前工作区 **match**：`cottage 23/23`、`lantern-gt 27/27`、`mecha 23/23`（`logs/manifest-binding-check.json`） |
| **G1e 依赖生成器（未跟踪 1）** | 1 | `tools/gen-phase26-geometry.mjs` | 生成 `phase26-geometry-data.js` 的脚本，随 G1b 收录；运行会覆写该数据文件（本轮未运行） |
| **G2 回归证据（11）** | 11 | 已跟踪修改 4：`test/catalog-merge.test.mjs`、`test/catalog-semantics.test.mjs`、`test/illegal-links.test.mjs`、`test/part-f1-loop.test.mjs`（第三轮修正，哈希 `14aa2479…`）；未跟踪 7：`test/phase25-beta-build.test.mjs`、`test/phase25-beta-contract.test.mjs`、`test/phase26-catalog-collision.test.mjs`、`test/phase26-geometry.test.mjs`、`test/phase27-technic-pairs.test.mjs`、`test/round4-delivery.test.mjs` + `tools/verify-delivery.mjs` | 随 G1–G4 收录；`test:fast` 清单 `tools/run-fast-tests.mjs` 未变，不含 Phase 25–27；`npm test` glob 自动发现顶层测试 |
| **G3 构建产物（1）** | 1 | `dist/viewer.html`（` M`，当前 SHA256 `550cf585…`，10,300,732 字节） | 不单独交付；要么与 G1 同收录并保持手工一致，要么在隔离干净区 `node build.mjs` 重建复核（本轮未在主树运行 build） |
| **G4 Beta 正式交付（8）** | 8 | 未跟踪输入 6：`beta/{index.html,style.css,home.js,photos.html,photos.js,photos.css}`；未跟踪工具 2：`tools/build-beta.mjs`、`tools/check-beta.mjs` | 白名单输入还有已跟踪的 `examples/{cottage.brick.json,lantern.reconstructed.v10.brick.json,mecha.reconstructed.brick.json,lantern.photos.gt.json}`、`examples/lantern-photos-gt/*`（4 张，已核对 tracked）、`catalog/{parts.json,parts-ldraw.json,colors.json,ldraw,ldraw-full^}`、`dist/viewer.html`、`cli/brickkit.mjs`；输出 `out/beta/` 是产物不是输入（^`catalog/ldraw-full/` Git 忽略且本机 602MB，未复制） |
| **G5 他人归属工作（68）** | 68 | 照片分割/视觉 7：`src/core/photos/{auto-foreground,auto-foreground-fixtures,auto-foreground-model,auto-foreground-region,foreground-refine,part-visual,subject-candidates}.js`；规划/修复 13：`src/core/repair-visible.js`、`src/core/repair/{hinge,local-joint,outer-bridge,outer-bridge-motion,pivot-check,planner,planner-steps,seam,shoulder,snot-seam,visibility,wing-support}.js`；工具 12；测试/夹具 36（含 9 个 `phase30-*`、3 个 `phase29-*`、`astra-*` 10 个、`general-*` 12 个、`test/fixtures/astra-mecha/*` 2） | 按归属另批收录，本任务不触碰；它们依赖 G1b 的 `compatibility.js`、`mechanism-pose.js` 已由 G1b 覆盖 |
| **G6 文档/证据（34）** | 34 | `docs/` 未跟踪 27（`phase26-geometry`、`phase27-technic-pairs`、`phase28-*` 3、`phase29-*` 3、`phase30-*` 4、`general-*` 5、`plan-repair`、`repair-visible`、`catalog-usability-audit-2026-12`、`auto-foreground`、`part-visual`、`astra-mecha-comparison`、`astra-replay`、`round3-integration`、`round4-core/delivery/outer`）；`scripts/` 5（Astra 生成/修复/回放）；`examples/{lantern.photos.6.1luna.json,lantern.reconstructed.6.1luna.brick.json}` | 不参与构建；单独文档组/证据组；`docs/general-repair-closeout.md` 是 §2 README 候选 3 行的链接目标，须同批或后续存在 |
| **X 不可收录（5,115）** | 5,115 | `reconstructions/` 5,112（归档/证据，不打包进源码批次）；`nul` 1（Windows 误命名的 JSON 报告，实为 `tools/astra-compare.mjs` 输出，不是源码）；`0` 1（0 字节误重定向）；`tools/archive-reconstructions.mjs` 1（写归档产物的工具） | 不打包全仓、私人素材或 Git 历史；`assets/instructions-lego/`（96MB，含版权说明书 PDF）与 `catalog/ldraw-full/`（602MB）是 Git 忽略的本机素材，不在清单内 |

额外核对：10 个依赖、关键产品文件与第三轮清单逐哈希比对——除 `src/core/repair/snot-seam.js`、`tools/repair-snot-seam.mjs` 被并发改写外，其余全部 `same-as-round3`；`src/` 下尚有其他未跟踪的 `src/core/photos/`、`src/core/repair/` 属 G5 他人工作，未纳入 G1。

**60239 冻结评分文件/manifest 配套核对**（`logs/frozen-60239-consistency.log`、`logs/manifest-binding-check.json`）：

- `docs/60239-fresh-scoring-rubric.json`（`b8ca8741…`）== `docs/60239-fresh-scoring-rubric.sha256`（sidecar 内容 `b8ca8741…`），二者 tracked 且 `git status` 干净；
- `docs/60239-fresh-expectation.json`（`ca13d31e…`）== `docs/60239-fresh-expectation.sha256`（`ca13d31e…`），二者 tracked 且干净；
- 三份 `bench/manifests/{cottage,lantern-gt,mecha}.v1.json` 的 `code.*` 23+27+23 条 blob 全部与当前工作区文件 **match**（`sha1-git-blob-lf-v1`），无缺文件、无 mismatch；因此 G1c/G1d 必须同批提交，不能单独拿 code 或 manifest 一边。

敏感/误命名排查：非 `node_modules`/`.git` 路径扫描未发现 `.pem/.key/.env/*credential*/*secret*` 等凭据文件，只有 `out/60239/tokens.mjs`（普通脚本，位于 Git 忽略的 `out/`，不收录）和 `reconstructions/` 中名称含「token」的 Lego 库存 token 模型（归档，不收录）。

## 4. 预演验证（仓库外临时普通文件副本）

**副本**：`D:/phase28-round4-reconcile-verify`（从第三轮签名独立副本 `D:/phase28-round3-integration-Vtg4Ii/repo` 普通文件复制，无 `.git`、无符号链接；node_modules 2,204 文件、ldraw-full 37,107 文件同源；未复制私人照片/凭据）。叠加 5 个候选文件后逐文件哈希见 §2。测试临时目录为仓库外 `D:/phase28-round4-reconcile-tmp`（`TMP/TEMP/TMPDIR` 均指向它）。另有精简副本 `D:/phase28-round4-reconcile-slim`（排除 `catalog/ldraw-full`、`assets/instructions-lego`、`work/`，390MB）用于补齐测试真实的 Git 忽略本机输入（7 个：`out/_trackb_baseline/*.scaffold.brick.json`、`out/photo-loop-delivery-validation/calib-cache/*.json`、`out/_probe/diag-norender.json`、`out/photo-fidelity/baseline-local/{photos.verified.json,annotation/wings.annotation.json}`；哈希与源一致；未复制版权 PDF）。

| 验证 | 命令/对象 | 结果 | 日志 |
|---|---|---|---|
| JS 语法 | `node --check` `identify-part.js`、`sample-color.js`、`photo-convert-boundary.test.mjs`、`cli/brickkit.mjs` | 4/4 exit 0 | `logs/syntax-and-cli.log`、`logs/slim-copy-verify.log` |
| CLI 冷启动 | `node cli/brickkit.mjs --help`、`catalog 1x2`（完整副本与精简副本） | exit 0；`catalog` 返回 `ok:true,count:59` | `logs/cli-help.stdout`、`logs/cli-catalog.stdout`、`logs/slim-copy-verify.log` |
| 隐藏 `sharp` 冷启动 | 临时把副本 `node_modules/sharp` 改名后跑 `--help` + `catalog 1x2` | exit 0，stderr 空（验证 origin/main 候选的动态 import 后纯 JSON 命令不因缺 optionalDependency 崩溃；随后已改回） | `logs/cli-no-sharp-*.stdout/stderr` |
| 目标测试 | `node --test test/photo-convert-boundary.test.mjs`（候选版，14 tests） | **14 pass / 0 fail / 0 skip / exit 0**，33.7s；精简副本同样 14/14 | `logs/photo-convert-boundary.log`、`logs/photo-convert-boundary-slim.log` |
| 目标测试基线对比 | 同副本换回 HEAD 版 `test/photo-convert-boundary.test.mjs` 重跑 | 14/14 exit 0（证明候选非必需但无回归；随后恢复候选） | `logs/photo-convert-boundary-baseline-head-test.log` |
| 相关快速测试 | `node --test --test-concurrency=2 test/transparent-and-identify-v2.test.mjs test/w4-perception-and-l4.test.mjs` | 7/7 pass exit 0（覆盖 identify-part / sample-color 的 M15、W4.1、W4.2） | `logs/identify-and-color.log` |
| 快速回归 | `node tools/run-fast-tests.mjs`（20 文件） | 第一轮缺本机输入：229 tests / 224 pass / **1 fail** / 4 skip；失败仅 `夹具契约 NEW-3` 因 `out/_trackb_baseline/*.scaffold.brick.json` 缺失（与候选无关）。补齐 7 个真实本机输入后：**225 pass / 0 fail / 4 skip / exit 0**（20 文件，144.0s）。P16T.20 在无 `.git` 副本中按代码分支跳过 `git status` 断言而通过——**这不能证明主树 P16T.20 通过** | `logs/test-fast.log`、`logs/test-fast-with-inputs.log` |
| 交付校验器 | 未单独跑 `test/round4-delivery.test.mjs`（该文件是本轮并发新增，不在第三轮快照；它只读临时夹具） | 未验证 | — |

**限制（不得冒充合并后 CI 通过）**：

- 副本没有 `.git`，`P16T.20` 的 `git status` 分支未执行；主树仍红（14 个冻结路径被触碰），除非用户按 G1c 正确分组收录并提交，且不重写/绕过该测试。
- 候选只覆盖五处树差异；G1–G6 未收录进副本，所以 `test:fast` 全绿只代表「第三轮冻结源码 + 5 个候选 + 7 个本机输入」组合，不代表合并后全量 `npm test` / `test:e2e` / `build` / Beta 打包 / holdout。
- 未跑 `node build.mjs`（会写 `dist/viewer.html`），未重跑全量，未做真实 merge/rebase/commit。
- `photo-convert-boundary` 等测试本次在无 `.git` 的副本上以 `createCpuRenderSession`/CPU 近似会话或无 Chromium 回退跑通；有 Chromium 的 CI 行为未经本轮验证。

## 5. 第四轮并发新文件（相对第三轮清单，另列）

来自 `logs/concurrency-delta.txt`（08:47Z→09:16Z 两次状态快照对比）与 `file-inventory.tsv`：

- 新增（14）：`tools/verify-delivery.mjs`、`test/round4-delivery.test.mjs`、`docs/round4-delivery.md`（交付校验器批次，G2）；
  `tools/repair-outer-bridge.mjs`、`test/phase30-outer-bridge.test.mjs`、`src/core/repair/outer-bridge.js`、`src/core/repair/outer-bridge-motion.js`、`docs/round4-outer.md`、`docs/round4-core.md`（修复/核心候选批次，G5）；
  `test/phase30-snot-seam-cross.test.mjs`、`test/phase30-snot-seam-cross-layer.test.mjs`（G5）；`docs/round3-integration.md`、`0`、`nul`（上一轮报告/杂项）。
- 并发改写（2）：`src/core/repair/snot-seam.js`（第三轮 `97859a11…` → `a5cf91dc…`）、`tools/repair-snot-seam.mjs`（`0f9affd0…` → `23d40d99…`）——G5 他人工作，本轮未纳入候选/验证。
- 并发期间（08:47–09:16Z）新增 6 个路径；本轮快照只冻结在 09:16Z，其他协作者继续改动时，`file-inventory.tsv` 中标注的 mtime/哈希只代表该时刻。

## 6. 仍需决策 / 未完成事项

1. **README 候选的语义取舍**：是否保留 CI 徽章；是否更新候选里仍为旧口径的两处「快速开始」文字（`19 个核心文件、57.7 s`、`227/227`）——本轮不擅自改文档文字。候选 `README.md:73-75` 依赖未跟踪的 `docs/general-repair-closeout.md`，须与 G6 同批或确认接受。
2. **G1a/G1b/G1c/G1d 必须同批**：10 个未跟踪依赖 + 8 个冻结路径 + 3 份 manifest + runner/impl doc + `cli/brickkit.mjs`/`src/**`/`src/editor`/`src/viewer` 不能拆分提交；拆分会导致 `ERR_MODULE_NOT_FOUND` 或 manifest 哈希错配。
3. **P16T.20 主树仍红**：只有用户正确地按 G1 分组收录/提交 14 个冻结路径后才可能转绿；不得用本报告的隔离副本/无 `.git` 结果宣称通过。
4. **G3 `dist/viewer.html`**：当前脏产物与 G1 源码的绑定关系未在隔离区重建复核（未跑 build），需在干净工作区重建后比对。
5. **G4 Beta**：正式打包 `node tools/build-beta.mjs` + `check-beta.mjs` 未在本轮执行（会写 `out/beta` 且需 Chromium）；`beta/` 六文件是输入不是产物。
6. **G5 他人工作**：68 个文件（照片分割/规划修复/工具/测试）归属各自负责人，需他们确认后再收录。
7. **G6 归档与文档**：`reconstructions/` 5,112、`nul`、`0`、`assets/instructions-lego/` 版权 PDF、`catalog/ldraw-full/` 均不收录；`docs/` 27 份阶段文档/报告是否/何时入库待用户决定。
8. **holdout**：plan/dataset/ledger 未改，仍为 `holdout-not-collected`（exit 4）；本轮未涉及。

## 7. 可复核产物

`out/orca-round4/reconcile/`：

- `candidates/`（5 个候选文件，见 §2）与 `candidates.sha256.tsv`；
- `file-inventory.tsv`（5,276 行 × relpath/状态/类别/bytes/sha256/mtime/round3 对比/说明）、`file-inventory-summary.json`、`modified-hashes.tsv`、`untracked-nonrecon-hashes.tsv`；
- `git-head.txt`、`git-origin-main.txt`、`git-refs-and-tree-diff.txt`、`git-status-uall.txt`；
- `logs/`：`candidate-conflict-report.txt`、`syntax-and-cli.log`、`cli-help.*`、`cli-catalog.*`、`cli-no-sharp-*`、`photo-convert-boundary.log`、`photo-convert-boundary-slim.log`、`photo-convert-boundary-baseline-head-test.log`、`identify-and-color.log`、`identify-and-color-slim.log`、`test-fast.log`、`test-fast-with-inputs.log`、`slim-copy-verify.log`、`manifest-binding-check.json`、`frozen-60239-consistency.log`、`concurrency-delta.txt`。

本轮只新增 `docs/round4-reconcile.md` 与上述 `out/orca-round4/reconcile/` 文件；主树、`.git`、README、产品、测试、`dist`、bench 和他人文件均未改。
