# 照片闭环验收矩阵（photo-loop-acceptance-matrix）

- 日期：2026-11-08；分支 `fix/catalog-verify-hard-errors`（工作区未提交改动保留原样，本文未 `git add`）。
- 性质：**独立验收矩阵文档**。逐项列出照片闭环各面的验收命令、先决条件、预期退出码/预期结果、日志位置与当前状态；不修改任何实现与测试，不重复全仓盘点。
- 上游依据（本会话实读）：`docs/development-photo-loop-plan.md`（方案与既往实测数值）、`docs/photo-session-api.md`（HTTP 契约）、`docs/photo-revise-api.md`（修订契约）、`docs/photo-loop-ui-copy.md`（状态文案口径）、`docs/catalog-semantics-final-delivery.md`（711/711 全量基线）、`docs/photo-loop-dependency-check.md`（落盘/缺失清单）、`docs/交付状态.md`（导出与 Chromium 先决）。

**状态标记**（逐项必标，不得混用）：

| 标记 | 含义 |
|---|---|
| 【实跑】 | 本会话实际执行且输出已记录（见 §J） |
| 【记录】 | 引用既往会话/日志的实跑结果，本会话未复跑 |
| 【待接线】 | 接口/编排器未落盘，命令按方案书写、**当前执行会失败**；不得当作可用，不得写进通过证明 |
| 【外部盘】 | 依赖 `D:/bingdown` 等外部盘，换机器不可复跑，不计入可分发验收 |

---

## 0. 通用先决条件（全部验收项共用）

| 项 | 要求 | 本会话核实 |
|---|---|---|
| Node | ≥22.13（实际验证用 v22.22.2，win32 x64 / Git Bash） | 交付文档 §0 同口径 |
| 执行目录 | 仓库根 `D:\Project\brickkit`；`scaffold` 生成脚本须在仓库内执行（方案 §10-V5） | — |
| 浏览器（booklet/渲染 diff 需要） | 系统 Chrome/Edge，或 `CHROMIUM_PATH` 环境变量 | `docs/交付状态.md:62` |
| LDraw 几何 | `catalog/ldraw/` 已跟踪子集；**基准必须显式 `ldrawRoots:['catalog/ldraw']`**，`catalog/ldraw-full`（602MB 未跟踪）不得作为基准口径 | `src/core/diff.js:123-128`、方案 §3.3-6 |
| 会话目录 | `work/` 已 gitignore（`.gitignore:28`），服务产物不入库 | 【实跑】grep |
| 判读口径 | `JOINT_W = {iou:0.45, aspect:0.10, color:0.05, structure:0.22, rawIou:0.18}`（`src/core/diff.js:1613`）+ 双门槛退出（`cli/brickkit.mjs:584-586`）。**`cli/brickkit.mjs:89` 的 help 文本仍是旧权重（0.35/0.15/0.20/0.20/0.10，W4 六处之一未清）——判读以代码真值为准，不以 help 文本为准** | 【实跑】grep + help |

---

## A. 真实 GT 完整 diff（灯笼 4 张，仓内资产）

先决条件：`examples/lantern.reconstructed.v10.brick.json`、`examples/lantern.photos.gt.json`、`examples/lantern-photos-gt/`（4 张 jpg：100992/117281/104843/96578 字节，本会话 `ls -la` 核实）均在库；`dist/viewer.html` 存在（`src/core/diff.js:140` 读工作树版）；Chrome/Edge 可用；耗时约 115s（勿在慢窗口跑）。

| # | 验收命令 | 预期退出码 | 预期结果（记录值） | 日志位置 | 状态 |
|---|---|---|---|---|---|
| A1 | `node cli/brickkit.mjs diff examples/lantern.reconstructed.v10.brick.json --photos examples/lantern.photos.gt.json --dir examples/lantern-photos-gt --out-dir out/diff-gt-full --pretty` | **0** | `overall.score=0.9262881600924492`、`structuralGate.passed=true`、`minPhotoScore=0.9144`、`yawDelta=0`、4/4 `degraded=false`（方案 §2.3 实测 114.9s） | `out/diff-gt-full/report.json` + 逐张 `<photoId>.png` 三联图（`src/core/diff.js:2843` 写 report） | 【记录】本会话未复跑（慢命令留主脚本） |
| A2 | 双门槛判读（对 A1 的 report.json） | — | 退出码语义（`cli/brickkit.mjs:585-586`）：`0` = `overall.score ≥ 0.6` **且** `structuralGate.passed===true`；`1` = 未达标或任一单视角否决（`score<0.48` / `silhouetteIoU<0.54` / `peripheralIoU<0.42` / `chiralMismatch` / `structureSim<0.22&&colorSim<0.25`）。**不允许只看总分** | report.json 的 `structuralGate.failedViews[]` | 【实跑】退出码行为已核实（B3 的 mecha 件 1E → exit 1 同一退出通道） |
| A3 | 单张迭代：A1 加 `--photo lantern_gt_side_flat_1` | 0 | 单张 `0.914410648866023`，26.2–27.6s（方案 §2.3） | 同 A1 | 【记录】 |
| A4 | 机位对账：`node cli/brickkit.mjs check-photos examples/lantern.photos.gt.json --dir examples/lantern-photos-gt` | 0（检查器自身成功） | **`complete:false, have 2/14, missing 12, warnings 5`**（方案 §2.3）。含义：清单登记 14 机位、仓库仅 4 张实拍。A1 能跑是因为 diff 跳过缺文件条目（help 文本明示「照片文件缺失的条目跳过并列出」） | stdout | 【记录】⚠ 不得把 A4 的 `complete:false` 写成「机位已齐」；见 §I-6 |

⚠ 已知边界：`photo-init` 清单（无 roll）跑同组 diff 只有 `0.5041 / gate false`（方案 §5.2 实测）——**清单必须带 `azimuth/elevation/roll`，默认相机不是标定**（`docs/photo-loop-ui-copy.md` §3 硬红线）。

---

## B. 负样本（缺陷件必须报、干净样本必须过）

### B1–B3 三个缺陷夹具 validate（本会话实跑）

命令形态：`node cli/brickkit.mjs validate examples/fixtures/<件>.brick.json --seam-audit --motion-audit --pretty`（先决：无，纯目录+模型，<1s）。

| # | 夹具 | 本会话实测退出码 | errors | warnings（grep 计数） | 判定 |
|---|---|---|---|---|---|
| B1 | `lantern.v10.seam-defects` | **0** | `[]` | `seam-disconnected 8` + `vertical-through-seam 4` + `cantilever-single-stud 32`（计 44） | 与方案 §2.3 逐码吻合 ✅ |
| B2 | `cottage.pin-incomplete` | **0** | `[]` | `collision-incomplete 1` + `vertical-through-seam 1` | 吻合 ✅ |
| B3 | `mecha.motion-defect` | **1** | `mech-collision 1` | `seam-disconnected 1` + `vertical-through-seam 1` | 吻合 ✅；**validate 退出码语义实测：0=无 error（可带 warning），1=有 error** |

负样本验收判据：三个夹具的 code 多重集**精确相等**于上表（不多不少）；干净 v10 全审计 0E/0W（方案 §2.3，0.57s）。
旗标边界（不登记旗标会产生假失败）：`--seam-audit` 管 4 个 warning 码；`mech-collision` 必须加 `--motion-audit`（方案 §0-7 实测 mecha 只加 `--seam-audit` → 0E）。

### B4 v9 层厚污染负样本

| # | 命令 | 预期退出码 | 预期结果（记录值） | 日志位置 | 状态 |
|---|---|---|---|---|---|
| B4a | `node cli/brickkit.mjs validate examples/lantern.reconstructed.v9.brick.json --seam-audit --motion-audit --pretty` | 0 | 0E/0W，67 件（方案 §2.3） | stdout | 【记录】 |
| B4b | v9 diff（同 A1 形态换 v9 模型与 `--out-dir out/diff-v9`） | 0 | `score=0.7939240582150254`（落在负样本期望带 0.70–0.88）、`gate.passed=true`、`minPhotoScore=0.7455`、`yawDelta=30`、107.8s（方案 §2.3） | `out/diff-v9/report.json` | 【记录】⚠ score 0.79 高于 0.6 说明**层厚污染抓不到 diff 总分，必须靠 B4c 渲染口径诊断** |
| B4c | `node cli/brickkit.mjs convert-diagnose <v9> --photos <gt.json> --dir <gt目录> -o out/diagnose-v9.json`（**默认渲染，23.7s；不要加 `--render`**，它不是该命令的旗标，传了被静默忽略，方案 §0-5） | 0 | 渲染口径下存在负号 `thicknessMismatch` 处方（方案 §0-4 记 `-0.267/-0.265/-0.236/-0.028`；§12 把同组数值记在 v10 名下——两行记录有重叠，验收判据取「`prescriptions` 中 ≥1 条负号且 `modelMeanRelWidth>0`」，数值以当次 diagnose.json 实值为准）；`--no-render` 对照：全正 `+0.732…+0.876` 且 `modelMeanRelWidth` 全 0（no-render 抓不到层厚污染） | `out/diagnose-v9.json` | 【记录】 |

### B5 基准 runner（V1 一键基准）——整体【待接线】

- `bench/run-photo-benchmark.mjs`、`bench/manifests/lantern-gt.v1.json` **均不存在**（本会话 `ls` 实证；`bench/` 现仅 `lib/blob-hash.mjs`）。计划命令 `node bench/run-photo-benchmark.mjs --manifest bench/manifests/lantern-gt.v1.json` 与其退出码约定（0 达标 / 1 断言失败 / 2 输入漂移 / 3 缺浏览器）出自方案 §3.5，**属计划态，当前执行必报模块不存在**。
- 前置缺口现状（本会话核实）：`runDiff` 的 `opts.ldrawRoots/opts.baked` **已支持**（`src/core/diff.js:2623-2627`，方案 §3.6-1 这一条已满足）；`.gitignore` **无 `bench/runs/` 条目**；`bench/lib/blob-hash.mjs` 头注释引用的 `docs/photo-benchmark-implementation.md` **不存在**（引用悬空）。
- B5 接线完成前：**任何「V1 基准通过」的表述都不可写**；A1/B1–B4 的单项记录不能替代一键基准（方案 §3.5 原文明示「不会把组成部分跑过写成验收命令跑过」）。

---

## C. 导出三件套

先决条件：validate 0E/0W + diff 双门槛达标**之后**才执行（`AGENTS.md` 第 6 步；验收未通过时导出只能记「产物已生成（验收未通过）」，`docs/photo-loop-ui-copy.md` §2.6）。

| # | 验收命令 | 预期退出码 | 预期结果（记录值，方案 §2.3） | 日志位置 | 状态 |
|---|---|---|---|---|---|
| C1 | `node cli/brickkit.mjs viewer examples/lantern.reconstructed.v10.brick.json -o out/acceptance.viewer.html` | 0 | 0.50–0.55s，约 4.50MB 单文件 | 产物文件本身 | 【记录】 |
| C2 | `node cli/brickkit.mjs booklet examples/lantern.reconstructed.v10.brick.json -o out/acceptance.booklet.pdf` | 0 | 16.3–18.2s，18 页 / 3.69MB；**需系统 Chrome/Edge 或 `CHROMIUM_PATH`**，缺浏览器即失败 | 产物文件本身 | 【记录】 |
| C3 | `node cli/brickkit.mjs export-ldraw examples/lantern.reconstructed.v10.brick.json -o out/acceptance.mpd` | 0 | 0.41–0.53s | 产物文件本身 | 【记录】 |
| C4 | 会话产物版本绑定 | — | 经任务执行器登记的产物带 `modelVersion/photoVersion/stale`；`GET /api/artifacts/<id>/file` 在版本漂移后 → **409 `artifact-stale`**，仅 `?allowStale=1` 放行且带响应头 `x-artifact-stale: 1`；文件被删 → 410 `artifact-missing`（`docs/photo-session-api.md` §4.6） | `work/<id>/state.json` 的 `artifacts[]` | 【记录】（单测覆盖：`test/session-serve.test.mjs:786`，21/21 见 G3；HTTP 直连未本会话实跑） |

---

## D. HTTP 纠正与版本冲突（会话服务 `tools/session-serve.mjs`）

先决条件：端口空闲（示例用 8787）；**CLI 不注册任何执行器**——任何 `kind` 都入不了队，这是安全边界不是缺陷（`docs/photo-session-api.md:21`；实现 `src/core/session-tasks.js:212`）。启动命令本会话仅验证了 `--help`（exit 0），**未起服务、未 curl 直连**；以下期望值依据接口契约 + 单测（G3 实跑 21/21）。

启动：`node tools/session-serve.mjs --session photo-loop-accept --port 8787`（只听回环；`--no-task-run` 可关执行开关；`--poll-ms 0` 关轮询仅测试用）。

| # | 验收命令（curl） | 预期 HTTP/退出 | 预期结果 | 日志位置 | 状态 |
|---|---|---|---|---|---|
| D1 | `curl -s http://127.0.0.1:8787/api/info` | 200 | `schemaVersion:"photo-session/1"`；`photos` 是**含 sha256 的对象数组**、数量看 `photoCount`；`version` 整数 + `modelVersion:{n,sha,short}`；`/api/snapshot` 与 SSE `hello` 三者同形（接口文档 §4.1） | stdout | 【记录】（单测 `:528`） |
| D2 | `curl -F "file=@examples/lantern-photos-gt/lantern_gt_base_ortho.jpg" http://127.0.0.1:8787/api/photos` | 200/201 | 201 新落盘；同内容重复 → 200 + `duplicate:true` 不落新文件；同名不同内容 → 201 加 `-1` 后缀；扩展名/魔数（PNG/JPEG/WebP）/40MB 上限校验（接口文档 §3.2；路由 `src/core/session-server.js:370`，回读 `GET /photos/<name>` `:393`） | `work/<id>/photos/`、`state.json` 的 `photoVersion/photoHash` | 【记录】（单测 `:235`） |
| D3 | `curl -X POST -H 'Content-Type: application/json' -d '{"partId":"p1","comment":"验收纠正","expect":{"modelSha":"<当前sha>"}}' http://127.0.0.1:8787/api/corrections` | 200 | 行内含 `modelVersion/modelSha/photoHash`；`idempotencyKey` 去重：重复提交 200 + `duplicate:true` + 既有行；POST 只追加 `corrections.ndjson`，不写处理状态（接口文档 §4.4） | `work/<id>/corrections.ndjson` | 【记录】（单测 `:322`） |
| D4 | 同 D3，但 `expect.modelSha` 故意给旧值 | **409** | `code:"version-conflict"`，`details` 同时给 `expected` 与 `current`；`POST /api/tasks` 同语义（接口文档 §3.3、`:243`） | stdout | 【记录】（单测 `:694`） |
| D5 | `curl -X POST -d '{"kind":"validate"}' http://127.0.0.1:8787/api/tasks` | **400** | `code:"unknown-kind"`——本服务不执行任意命令；执行器只能由 `createSessionServer({executors})` 注入（`src/core/session-tasks.js:212` 实读） | stdout | 【记录】 |
| D6 | `curl -X POST http://127.0.0.1:8787/api/tasks/<id>/run`（以 `--no-task-run` 启动时） | **403** | `code:"task-run-disabled"`（`src/core/session-server.js:502` 实读） | stdout | 【记录】（单测 `:771`） |
| D7 | 非回环 Host/Origin 请求（如 `curl -H 'Host: evil.example' …`） | **403** | `bad-host` / `bad-origin`（接口文档 §1） | stdout | 【记录】（单测 `:827`） |
| D8 | `curl -N http://127.0.0.1:8787/api/events` | 200（流） | 建连立即 `event: hello` + 全量 snapshot；随后按 `reason ∈ model/photos/corrections/tasks/store/status/refresh` 推 `update`（接口文档 §4.1） | stdout | 【记录】 |
| D9 | 纠正处理状态判定 | — | 有 resolution 行 → 其 status；被 running 任务引用 → running；被 queued 引用 → queued；否则 open；**任务 ok 但执行器未返回该纠正结果仍算 open**（接口文档 §4.4） | `work/<id>/corrections.resolution.ndjson` | 【记录】（单测 `:382`） |

---

## E. 重启恢复

先决条件：同 D；E2 需能杀进程（Git Bash `kill`）；**E5/E6 属 photo-loop 编排器计划态【待接线】**。

| # | 场景与验收 | 预期 | 日志位置 | 状态 |
|---|---|---|---|---|
| E1 | 重启不归零：起服务 → 上传照片/改模型 → 杀进程 → 同 `--session` 重启 → `GET /api/info` | `modelVersion.n` 与 `photoVersion` 与重启前一致（`n` 持久化在 `state.json`，只有 sha 变化才 +1）；`tasks.json` 续读全部任务（接口文档 §5） | `work/<id>/state.json`、`tasks.json` | 【记录】（单测 `:486`「重启不归 1」） |
| E2 | 遗留 running：任务运行中杀服务 → 重启 | 该任务标 `interrupted`（`error.code:"interrupted"`），**不重跑、不标 ok、不写纠正结果**（接口文档 §5） | `work/<id>/tasks/<id>.json` | 【记录】（单测 `:567`） |
| E3 | 遗留 queued：重启后 | 保持 `queued`（不伪造完成）；原进程仍活的外部 running 保持 `running` 并进 `foreignRunning` 列表，本实例不认领 | 同上 | 【记录】（单测 `:654`/`:567`） |
| E4 | state.json 损坏：手写非法 JSON 进 `work/<id>/state.json` → 重启 | 原文件备份为 `state.json.corrupt-<ts>`，再按磁盘模型/照片重建版本基线，不静默清空（接口文档 §5） | `work/<id>/state.json.corrupt-<ts>` | 【记录】（单测 `:866`） |
| E5 | photo-loop `run.json` 恢复（`status:"running"` 且进程不在 → `interrupted`，`--force` 重跑；复用判据只看 `inputs` blob 不看 outputs） | 方案 §5.3 计划态 | `work/<id>/runs/<runId>/run.json` | 【待接线】`tools/photo-loop.mjs` 不存在（本会话 `ls tools/` 实证） |
| E6 | `--no-task-run` / `--poll-ms 0` 开关边界 | `allowTaskRun=false` → D6 的 403；轮询关闭则不发现外部进程写入（接口文档 §1） | stdout | 【记录】（单测 `:771`、`:213`） |

---

## F. 浏览器流程

先决条件：Chrome/Edge；`dist/viewer.html` 读**工作树**版（已跟踪但 ≠ HEAD，方案 §2.4(a)——**不得 `git checkout -- dist`**，两版不是同一产物）。

| # | 项 | 验收方式 | 预期 | 状态 |
|---|---|---|---|---|
| F1 | `dist/viewer.html` 构建 | `node build.mjs` | 0；产物 3.7MB 量级（`docs/交付状态.md:10`） | 【记录】本会话未跑 |
| F2 | 静态查看器打开 | 浏览器打开 C1 产物 | 模型可旋转/爆炸/分步，无控制台报错 | 【记录】真浏览器未运行（方案 §9.3 依赖用户） |
| F3 | 会话页（服务 + 页面闭环） | `node tools/session-serve.mjs --session <id>` → 浏览器开 `http://127.0.0.1:8787` | 服务端路由可用；**页面上传→服务落盘的闭环未接线**：`src/viewer/main.js` 全文无 `getPhotoFiles`/`lastFiles`（本会话 grep 无输出，W6 未做） | 【待接线】W6 |
| F4 | 页面版本芯片与纠正回显 | 打开会话页观察 | `src/viewer/session.js:90` 仍用数字 `S.version >= 0`、`:170/:178` 直接赋 `info.version`——与服务端 `{n,sha}` 新契约的 W2/W6 五处消费点改造未做；SSE `correction` 无消费者（方案 §4.1） | 【待接线】W6 |
| F5 | 已知过渡缺陷（不得当 bug 新报） | 打开会话页上传照片后悬停照片条 | tooltip 显示 `[object Object]`（`src/viewer/session.js:94` 的 `S.photos.join('\n')` vs 新对象数组；接口文档 `:313` 已登记，W6 改 `S.photos.map(p=>p.file)`） | 【记录】现状如实存在 |
| F6 | 工作台打分注释失实 | 读码 | `src/viewer/photo-workbench.js` 的 jointScore 注释/权重仍是旧值，与 `diff.js:1613` 不同构（W4 六处之一） | 【记录】 |

---

## G. 测试套件

| # | 验收命令 | 预期退出码 | 预期结果 | 日志位置 | 状态 |
|---|---|---|---|---|---|
| G1 | `npm test`（= `node --test --test-concurrency=2 test/*.test.mjs`，`package.json:6`） | **0** | TAP 尾 `# fail 0` 且 `grep -c "^not ok"` = 0。基线：`out/catalog-final-validation/07-full-suite.log` → `# tests 711 / # pass 711 / # fail 0`（70 测试文件，2026-11-08T08:47Z）。**现盘 72 个测试文件**（本会话 `ls \| wc -l`=72；`git ls-files`=51）——期望总数会高于 711，新增量未核定，以当次 TAP 尾行为准 | stdout（收口会话样例：`out/catalog-final-validation/07-full-suite.log`） | **未跑**（按约束由主脚本统一执行）。⚠ 见 G2：当前全量不可能 exit 0 |
| G2 | `node --test test/photo-revise.test.mjs` | 期望 0，**实测 1** | **实测 36 例中 35 过 1 挂，exit 1**：`not ok 22 - [W7] 版本哈希只覆盖几何：改 meta/steps 不改变 sourceModelHash`（`test/photo-revise.test.mjs:426`，期望 `c6d17135…` 实得 `0aa66c3d…`）。与 `docs/photo-revise-api.md:3` 的 36/36 记录不符——**实现或测试在 36/36 记录之后漂移过，需修复后重跑，本文不改** | 本会话输出存 §J | 【实跑】⚠ 阻断项（§I-1） |
| G3 | `node --test test/session-serve.test.mjs` | **0** | **实测 21/21 全过**，2.4s，exit 0——D/E 两章的契约行为（版本冲突 409、artifact stale、interrupted、corrupt 备份、回环拒绝、幂等）均有绿测钉住 | 本会话输出存 §J | 【实跑】✅ |
| G4 | `node --test test/anti-anchor-benchmark.test.mjs` | 0 | 6/6 pass，20.03s（方案 §2.3；A1 为渲染口径） | stdout | 【记录】 |
| G5 | 目录迁移收口一键验证 | 0 | `out/catalog-final-validation/summary.json` `allOk:true`、7 命令全 exit 0（交付文档 §1） | `out/catalog-final-validation/*.log` | 【记录】 |
| G6 | photo-loop 编排器测试 | — | 计划态（方案 §6.6 六条断言：inspect 4 条带 roll、scaffold→validate 0E/0W、重复 stage reused、输入变 stale、`getPhotoFiles()` 空提示） | — | 【待接线】`test/photo-loop.test.mjs` 不存在（本会话 `ls` 实证） |
| G7 | R1/R4 修订 | — | 模块已落盘（`src/core/photo-revise.js`，`??` 未跟踪），**无 CLI 入口**；验收只能走 G2 的 36 例 + `docs/photo-revise-api.md` §6 的模块调用路径（`reviseFromDiagnosis`）；photo-loop `revise` 阶段【待接线】 | — | 【记录】能力存在、接线未做、G2 当前 1 红 |

---

## H. 不依赖外部 D 盘的最小复跑路径（全部仓内资产）

以下命令只用到仓库内文件（GT 照片 4 张、v10/v9 模型、3 个缺陷夹具、目录与 `catalog/ldraw` 子集均已跟踪），**换机器 clone + W0 入库完成后即可复跑**；mecha/cottage 的视觉 diff 依赖外部盘（§I-8），不在本路径内。

```bash
# 0) 先决：npm ci（干净环境）；以下全在仓库根执行
# 1) 静态校验（负样本与正样本，<1s ×4）
node cli/brickkit.mjs validate examples/lantern.reconstructed.v10.brick.json --seam-audit --motion-audit --pretty   # 0E/0W
node cli/brickkit.mjs validate examples/fixtures/lantern.v10.seam-defects.brick.json --seam-audit --motion-audit --pretty   # 0E + 44W 逐码
node cli/brickkit.mjs validate examples/fixtures/cottage.pin-incomplete.brick.json --seam-audit --motion-audit --pretty     # 0E + 2W 逐码
node cli/brickkit.mjs validate examples/fixtures/mecha.motion-defect.brick.json --seam-audit --motion-audit --pretty        # 1E mech-collision + 2W
# 2) 真实 GT 完整 diff（~115s，需浏览器）
node cli/brickkit.mjs diff examples/lantern.reconstructed.v10.brick.json --photos examples/lantern.photos.gt.json \
  --dir examples/lantern-photos-gt --out-dir out/diff-gt-full --pretty                                                      # exit 0 双门槛
# 3) 渲染口径诊断（v9 负样本，~24s）
node cli/brickkit.mjs convert-diagnose examples/lantern.reconstructed.v9.brick.json --photos examples/lantern.photos.gt.json \
  --dir examples/lantern-photos-gt -o out/diagnose-v9.json                                                                 # ≥1 条负号处方
# 4) 导出三件套（C1–C3）
# 5) 会话闭环（D/E 章命令，work/ 已 gitignore）
# 6) 单测两件（G2/G3，~3s）+ 全量 npm test（G1）
```

⚠ 可分发性的两项非命令前置：① W0 未完成（大量实现/测试/文档未跟踪或未提交，`docs/photo-loop-dependency-check.md` §9：干净 clone 当前不可用）；② 上述第 2 步依赖工作树版 `dist/viewer.html`。

---

## I. 缺证据时应阻止交付的情形（硬阻断，不满足不得写「通过/已验收」）

1. **套件非全绿**：`npm test` 或任一单文件测试有 fail / exit ≠ 0。现状即触发——G2 实测 photo-revise 1 红（test:426 哈希断言），修复并复跑全绿前，不得宣称任何「全量通过」。
2. **静态校验未过**：交付模型 validate 出现任何 error；或 6 个审计码（`seam-disconnected` / `vertical-through-seam` / `cantilever-single-stud` / `stud-intrusion` / `hinge-overconstrained` / `mech-collision`）任一非零。**审计旗标必须显式加 `--seam-audit --motion-audit`**（默认关闭是刻意的，B 章实测两夹具的码随旗标开关变化）。
3. **diff 未达双门槛**：`overall.score < 0.6` 或 `structuralGate.passed === false`；或存在非降级单视角被一票否决（score<0.48 / silhouetteIoU<0.54 / peripheralIoU<0.42 / chiralMismatch / structureSim<0.22&&colorSim<0.25）。
4. **门禁真空**：非降级照片数 < 有效机位数、`degraded > 0`，或 `structuralGate` 出现在 0 有效照片下（`evaluateStructuralGate([])` → `passed:true, minPhotoScore:null`，方案 §0-3）——真空通过一律不算通过。
5. **机位证据缺失**：`check-photos complete:false`（GT 清单 4/14）、清单缺 `azimuth/elevation/roll`、或姿态为 `assumed` 却按「已标定」表述——均阻断验收判定；`convert-diagnose` 的 `poseConfidence:"assumed"` 不得当 measured。
6. **观察清单污染**：`check-observations` 报 `obs-poisoned-evidence`，或 `convert-diagnose` 报以板代砖/层厚过满/位置偏置/悬臂断连告警——必须推翻重写，不得在错误骨架上微调（`AGENTS.md` 换员铁律）。
7. **基准声明越权**：`bench/run-photo-benchmark.mjs` + manifest 未落盘（现状）时写「V1 基准通过」；或用 A1/B 章单项记录冒充一键基准。
8. **外部盘基准冒充可分发**：mecha（照片在 `D:/bingdown`）、cottage（25 张全部未定位）的视觉对账在缺照片机器上未跑——这两项只能标「本机限定」，不得计入可分发包的验收结论（依赖清单 `docs/photo-loop-dependency-check.md` §8）。
9. **页面闭环冒充已验收**：W6 未接线（F3/F4 实证）时写「浏览器端到端通过」；真浏览器验证未运行时只能写「未运行」。
10. **导出先于达标**：validate/diff 未达标即执行 C1–C3 并表述为「导出成功，验收通过」——只能写「产物已生成（验收未通过）」。
11. **stale 产物当现结果**：下载走 `allowStale=1` 或服务端 `409 artifact-stale` 被绕过/忽略，把旧版本产物当当前结果交付。
12. **`--no-render` 诊断驱动修订**：`modelMeanRelWidth ≤ 0` 的处方一律不可执行（`no-render-thickness`）；no-render 下跑修订只会得到 no-action，不是「验证通过」。

---

## J. 本会话实跑实录（命令 → 输出摘要）

```bash
node cli/brickkit.mjs help
# → 全命令清单实读（validate/diff/convert-diagnose/scaffold/check-photos/check-observations/
#   photo-init/calibrate/viewer/booklet/export-ldraw 均已注册）；diff help 文本仍为旧权重（:89）

node tools/session-serve.mjs --help
# → 用法输出，exit=0

node cli/brickkit.mjs validate examples/fixtures/lantern.v10.seam-defects.brick.json --seam-audit --motion-audit --pretty
# → exit=0, "errors": [], cantilever-single-stud×32 + seam-disconnected×8 + vertical-through-seam×4

node cli/brickkit.mjs validate examples/fixtures/cottage.pin-incomplete.brick.json --seam-audit --motion-audit --pretty
# → exit=0, "errors": [], collision-incomplete×1 + vertical-through-seam×1

node cli/brickkit.mjs validate examples/fixtures/mecha.motion-defect.brick.json --seam-audit --motion-audit --pretty
# → exit=1, mech-collision×1(error) + seam-disconnected×1 + vertical-through-seam×1

node --test test/photo-revise.test.mjs
# → exit=1；# tests 36 # pass 35 # fail 1
#   not ok 22 - [W7] 版本哈希只覆盖几何：改 meta/steps 不改变 sourceModelHash
#   location: test/photo-revise.test.mjs:426；expected c6d17135… / actual 0aa66c3d…

node --test test/session-serve.test.mjs
# → exit=0；# tests 21 # pass 21 # fail 0（2435ms）
```

只读核实（grep/ls/git status）：`src/core/diff.js:1613/2563/123-128/2623-2627`、`cli/brickkit.mjs:584-586/89/151,157,158`、`src/core/session-server.js:370/393/502`、`src/core/session-tasks.js:212`、`src/viewer/session.js:90/94/170/178`、`src/viewer/main.js` 无 `getPhotoFiles|lastFiles`、`.gitignore` 无 `bench/runs`、`bench/` 仅 `lib/blob-hash.mjs`、`docs/photo-benchmark-implementation.md` 不存在、`tools/photo-loop.mjs` 不存在、`test/photo-loop.test.mjs` 不存在、GT 照片 4 张与 3 夹具实存、测试文件 72/51。**未跑**：全量套件、完整 GT diff、v9 diff/渲染诊断、三件套导出、`node build.mjs`、会话服务直连（curl）、真浏览器。

---

## K. 结论速览

| 章 | 面貌 |
|---|---|
| A GT diff | 命令与判据齐备，记录值 0.9263/gate true；本会话未复跑 |
| B 负样本 | 三夹具 validate **本会话实跑逐码吻合**（mecha 件 exit 1 为预期）；V1 runner 待接线 |
| C 导出 | 三件套记录在案，booklet 需 Chromium；版本绑定语义有单测钉住 |
| D HTTP | 契约完备、21/21 单测实跑绿；curl 直连未本会话执行 |
| E 重启恢复 | 服务端语义有单测覆盖；photo-loop run.json 恢复待接线 |
| F 浏览器 | 服务端可起；**页面闭环 W6 未接线**（版本消费点、上传闭环、tooltip 缺陷均在） |
| G 套件 | session-serve 21/21 实跑绿；**photo-revise 35/36 实跑红（1 例）**——全量绿当前不成立 |
| H 复跑 | 灯笼全链路仓内可复跑；mecha/cottage 本机限定 |
| I 阻断 | 12 条硬阻断清单；现状已触发第 1 条（G2） |
