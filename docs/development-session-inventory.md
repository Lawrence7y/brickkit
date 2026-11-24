# 开发会话链路资料盘点（只盘点，不实现）

> 盘点日期：2026-11-08。本文只记录**当前工作区实际存在的代码、文档、测试与命令输出**，不实现功能、不修改核心或既有文档、不把设计要求当成已实现能力。
> 本次仅新增本文件；目标文件 `docs/development-session-inventory.md` 在写入前经 `Read` 与 `ls` 确认不存在，因此没有需要保留的旧内容。
> 引用统一用 `路径:行号`；命令与输出放在「可复现检查」一节。凡本次未运行的检查都明确标注「未运行」。

---

## 1. 盘点范围与依据

本次阅读过的文件：

| 类别 | 文件 |
|---|---|
| 文档 | `README.md`、`docs/照片还原链路.md`、`docs/数据格式.md`、`docs/交付状态.md`、`AGENTS.md`、`SKILL.md`、`CLAUDE.md`、`docs/workbench-plan/PRD.md`、`docs/workbench-plan/README.md` |
| 服务 | `tools/session-serve.mjs` |
| 会话页面 | `src/viewer/session.js`、`src/viewer/main.js`、`src/viewer/template.html`、`src/viewer/style.css`、`src/viewer/photo-workbench.js`、`build.mjs`、`dist/viewer.html`（字符串检索） |
| CLI / 算法 | `cli/brickkit.mjs`、`src/core/diff.js`、`src/core/photo-convert.js`、`src/core/observations.js` |
| 测试 | `test/viewer-photo-workbench.test.mjs`、`test/diff.test.mjs`、`test/photo-convert.test.mjs`、`test/observations.test.mjs`、`test/anti-anchor-benchmark.test.mjs`（仅检索，未运行）、`test/viewer-stepbar-mobile.test.mjs`（仅检索） |
| 其他 | `package.json`、`build.mjs`、`.gitignore`、`work/lantern-bench/status.json`、`work/lantern-bench/corrections.ndjson`、`work/lantern-bench/verify-page.mjs` |

工作区状态：`git status --short` 显示大量既有未提交改动；`docs/照片还原链路.md`、`tools/session-serve.mjs`、`src/viewer/session.js`、`src/viewer/photo-workbench.js`、`test/viewer-photo-workbench.test.mjs`、`src/core/photo-convert.js` 均为**未跟踪（`??`）**，`README.md`、`cli/brickkit.mjs`、`src/core/diff.js`、`src/viewer/main.js`、`src/viewer/template.html`、`docs/数据格式.md`、`AGENTS.md` 为已修改（`M`）。本文按当前工作区内容盘点，不代表 HEAD。

---

## 2. 现有「上传 → 纠正 → 重建 → 导出」路径

### 2.1 两条并存但互不连通的上传通道

**A. 会话服务上传（会落盘）**

- 服务入口 `tools/session-serve.mjs:32-47`：`ROOT`、会话 id 白名单校验（35-39）、`SESSION_DIR = work/<sessionId>/`（42）、`PHOTO_DIR`（43）、启动时 `mkdirSync` 建目录（47）。
- `POST /api/photos?name=<文件名>`（`tools/session-serve.mjs:144-156`）：`safeName` 限制扩展名 `.jpg/.jpeg/.png/.webp` 与 `basename`（96-101）；`MAX_UPLOAD = 40MB`（50，超限返回 413，见 176）；重名自动加 `-1/-2` 后缀（149-150）；`fs.writeFileSync` 落盘（151）；递增 `photoVersion` 并广播 SSE `update`（152-155）。
- `GET /photos/<name>` 回取已上传照片（157-164）。
- 页面端入口是会话状态条上的「上传照片」按钮：`src/viewer/session.js:43-49` 创建 DOM 与监听，`upload()`（97-109）逐个 `POST /api/photos?name=`，只弹 toast，不把 File 交给照片工作台。
- 会话照片列表来自 `/api/info`：`tools/session-serve.mjs:121` 返回 `photos: listPhotos()`；`src/viewer/session.js:170` 初始化 `S.photos`，`179` 在收到 `reason:'photos'` 时重新拉取 `/api/info`。

**B. 查看器「照片对账与转换」工作台上传（只在浏览器内存）**

- UI：`src/viewer/template.html:75-84`（`导入照片 / 清单` 按钮与 `#photo-files`），支持 JPG/PNG/WebP 或 `.photos.json` 多选。
- 绑定：`src/viewer/main.js:1314-1315`；`loadPhotos()`（1168-1184）识别 `format: 'brickbuild-photos'` 走 `loadPhotosJson`，否则 `loadPhotosFromFiles()`（1186-1209）用 `FileReader` 转 dataURL（1150-1157）后 push 进 `PW.photos`（1200-1209）。拖放导入走 `main.js:1378-1402`。
- 工作台提供机位微调、主体框、叠图、实时数值对账（`template.html:92-163`、`main.js:1055-1120`），以及 `导出 .photos.json`（`main.js:1360-1363`，数据由 `exportPhotosJson()` 1122-1148 生成）和「复制 CLI 对账命令」（1364-1372）。
- **没有发现**把 `PW.photos` 同步到 `/api/photos` 或 `work/<id>/photos/` 的代码：`src/viewer/` 中 `/api/photos` 仅 `src/viewer/session.js:102` 一处（会话条自己的上传）；`tools/session-serve.mjs:22,144` 是服务端注释与路由定义；`src/viewer/main.js` 全文检索 `fetch(` 无命中。工作台照片不落盘，刷新页面即丢失（没有 `IndexedDB`/`localStorage`/`sessionStorage` 持久化，见 §4）。

### 2.2 纠正回路（页面 → 服务 → 文件 → 人工读取）

1. 点选零件：`src/viewer/main.js:686-687` 在信息卡中派发 `bk:select`，detail 含 `{id, part, color, at, status, note}`。
2. 表单：`src/viewer/session.js:184-188` 监听 `bk:select` → `attachCorrection()`（137-160）把「这件不对？」文本框追加到 `#infocard`；提交 body 为 `{partId, part, color, at, comment}`（151），`POST /api/corrections`（153）。
3. 落盘：`tools/session-serve.mjs:129-143` 校验 `partId`/非空 `comment`（132-134），构造记录（135-139）：`at, session, partId, comment, stage: readStatus().stage, modelVersion: version, part, color, at3: data.at`，`appendFileSync` 到 `corrections.ndjson`（140），广播 SSE `correction` 事件（141）。
4. 消费方是**人/Harness 手工读文件**：`docs/照片还原链路.md:200-208` 写明 `POST` → `corrections.ndjson` → `cat work/<id>/corrections.ndjson` 供「Harness 下一轮」读取。
5. 页面侧没有回显或状态流转：`src/viewer/session.js:175-189` 只监听 `update`、`bk:select`、`bk:model`，**没有监听 `correction` 事件**；`GET /api/corrections`（`tools/session-serve.mjs:128`）在页面代码中没有调用点。也没有「已读 / 已处理 / 已忽略」字段。
6. 实测样本：`work/lantern-bench/corrections.ndjson` 有 3 行，字段与 §2.2 第 3 点一致，`modelVersion` 依次为 `1, 3, 1`（见 §6 命令输出）。这印证版本号是服务进程内计数，重启后不连续。

### 2.3 重建（推模型到页面），重建动作本身不在服务内

- 服务侧只做文件监听：`tools/session-serve.mjs:79-90` 每 1s 轮询 `statSig`（52）；模型变更且 `JSON.parse` 成功才 `version += 1` 并广播 `update` + `reason:'model'`（83-87，含半写入保护）；`status.json` 变更广播 `reason:'status'`（88）；照片数量变更广播 `reason:'photos'`（89）。
- 页面侧：`src/viewer/session.js:176-182` 收到 `update` → `pullStatus()`（128-130）→ `pullModel()`（111-126），后者 `GET /api/model`（113）并调用 `window.brickkit.loadModel(model, { keepCamera: true })`（119）；`loadModel` 实现在 `src/viewer/main.js:291`。
- **重建由 Harness 在终端手工完成**：`docs/照片还原链路.md:162-170` 明确是 `cp work/<id>/lantern.coarse.brick.json work/<id>/model.brick.json`、`cp ...lantern.brick.json ...`，再手写 `status.json`（172-178）。服务的 HTTP 路由表（`tools/session-serve.mjs:112-174`）**不含**任何触发 `validate` / `scaffold` / `diff` / `convert-diagnose` / `render` 的接口，也不含任务提交接口。
- 状态条「校验」是页面本地重算：`src/viewer/session.js:14-28` 调用 `validate(model, cat)`（默认参数，不带 `--seam-audit` / `--motion-audit`），统计 `errors/warnings/uncertain/inferred`；`paintStatus()`（53-95）展示阶段、校验、存疑件数、diff 分数、掩膜退化、版本、照片数。

### 2.4 导出（页面下载 + CLI 离线导出，均与会话无绑定）

- 服务侧**没有导出端点**：`tools/session-serve.mjs:112-174` 只有页面、`/api/info`、`/api/model`、`/api/status`、`/api/events`、`/api/corrections`、`/api/photos`、`/photos/<name>`。`GET /api/model` 只是把 `model.brick.json` 原样返回（122-126）。
- 页面按钮（`src/viewer/main.js:1307-1311`）：`#btn-print` → `window.print()`（拼装图纸 view），`#dl-ldraw` → `toLDraw(S.model, cat)` 下载，`#dl-json` → 下载 `S.model` 的 `.brick.json`；`#dl-photos` → 下载 `.photos.json`（1360-1363）；`#copy-cli-cmd` 只把一条示例 diff 命令写入剪贴板（1364-1372），**不执行**。生成命令里的路径是 `examples/${name}.brick.json` 与 `examples/${name}.photos.json`（1366），不含当前会话目录 `work/<id>/`，直接粘贴到终端不会指向本次上传的照片。
- CLI 导出与会话解耦：`cli/brickkit.mjs:535`（`export-ldraw`）、`539-547`（`viewer`）、`609-615`（`booklet`）；`AGENTS.md:208-211` 给出 `viewer` / `booklet` / `export-ldraw` 三条命令。产物路径由命令行 `-o` 决定，不自动写回 `work/<id>/model.brick.json`，也不自动推送页面。
- 页面按钮导出的是**当前浏览器内存里的 `S.model`**，与 `/api/model` 的 `version` 之间没有一致性校验或版本回写。

### 2.5 文档描述的链路 vs 实际接线

`docs/照片还原链路.md:212-219` 的「一句话流程」、`README.md:102-121` 的 Harness 流程图、`AGENTS.md:47`（简单路径：照片清单 → scaffold → 微调 → validate → diff → 导出）描述的都是**人工/智能体在终端驱动 + 文件系统交接**的链路；`tools/session-serve.mjs` 与 `src/viewer/session.js` 只提供「落盘照片、推模型、看状态、收纠正」这四段薄接线，没有把 CLI 步骤编排成服务内任务。两者不矛盾，但不能据文档推断「页面上点一下就能重建/导出」。

---

## 3. CLI `scaffold` / `diff` / `convert-diagnose` 实现现状

| 命令 | 实现位置 | 实际行为（本次读到） |
|---|---|---|
| `scaffold` | `cli/brickkit.mjs:657-812` | `-h` 单条用法（660-684）；带 `-m` 走 `diagnoseConversion`（729-735），纯照片模式用 `buildBaselineModel` + `diagnoseConversion`（736-746），把基准模型的 `symmetryDiagnosis` 置空（744）；再叠加 `analyzeModelLayers`（748-753）；`generateScaffoldCode`（763-774）写脚本、`planScaffold`（780-786）算摘要；输出 `mode/file/modelOut/dimensions/symmetry/hole/courses/bands/prescriptions/next`（788-811）。生成脚本须在仓库内执行（682，`cli/brickkit.mjs:109-110`）。README 命令表与 `docs/照片还原链路.md` 中**均未列出** `scaffold`（检索 `scaffold` 于两文件无命中），只见于 `AGENTS.md:47-60` 与 CLI help。 |
| `convert-diagnose` | `cli/brickkit.mjs:635-655` | 调 `diagnoseConversion(model, cat, photoSet, dir, { bands, geom, noRender })`（645-649），可 `-o` 落 JSON（650-653）。返回字段见 `src/core/photo-convert.js:2252-2270`：`modelSpan / dimensionSolver / solvedDimensions / symmetryDiagnosis / seamDiagnosis / orthoHole / poseCalibration / layerProfile / freeStudsTotal / freeStuds / prescriptions`。`--geom`、`--no-render` 在代码里存在（641-642），但帮助文本 `cli/brickkit.mjs:95-96` 与 `README.md:80` 未列。 |
| `diff` | `cli/brickkit.mjs:569-587` | 调 `runDiff(...)`（581）；`gatePassed = report.structuralGate.passed`（583）；`pass = overall.score >= 0.6 && gatePassed`（584）；输出 `ok/threshold/mode/geom/outDir/reportFile/overall/structuralGate/skipped/photos`（585），退出码 0/1（586）。`runDiff` 见 `src/core/diff.js:2596-2849`。 |

`convert-diagnose` / `scaffold` 相关的诊断契约（与 `AGENTS.md:37-38,103-108` 对照）：

- `seamDiagnosis` 返回 `{ hasDetachedCantilevers, hasVerticalThroughSeams, detachedPairs, throughSeams, window }`（`src/core/photo-convert.js:1679-1685`）；`detachedPairs[]` 每条含 `a, b, seamAxis, seamCoord, yRange, localPathHops`（1664-1671），`localPathHops <= 2` 视为正常（1663），与 `AGENTS.md:38` 描述一致。
- 告警文案：`【悬臂断连/垂直通缝告警】`（`src/core/photo-convert.js:1715`）、`【零件位置偏置/不对称告警】`（1735）、`【负向悬臂起点坐标陷阱】`（1748）、`【以板代砖告警】`/`【层厚过满告警】`（1813-1815，触发阈值 `|thicknessMismatch| >= 0.18`，1760）。
- `prescriptions` 在 `scaffold -m` 模式内联为 TODO 块（`cli/brickkit.mjs:108` 说明、`src/core/photo-convert.js:3314-3338` 生成）。
- 测试覆盖：`test/photo-convert.test.mjs` 有 `diagnoseConversion` 无渲染闭环（367-392）、CLI `photo-init`/`convert-diagnose` 执行（393-438）、`planScaffold`/`generateScaffoldCode`/CLI scaffold 两模式与 `-h` 和错误路径（578-692、737-1037）、`seamDiagnosis` 正负样本（1082-1157、1159-1228）、以及 `JOINT_W` 锁定（1230-1245）。

---

## 4. 任务状态与恢复能力

**实际存在的能力**

- 会话目录固定布局：`work/<sessionId>/{photos/, model.brick.json, status.json, corrections.ndjson}`（`tools/session-serve.mjs:42-47`）；`work/` 被 `.gitignore:28` 忽略，`dist/`、`out/` 亦被忽略（`.gitignore:2-3`）。
- `status.json` 是**可选的手写摘要**：`readStatus()`（`tools/session-serve.mjs:54`）解析失败静默返回 `{}`；`snapshot()`（74-77）暴露 `{session, stage, hasModel, version, photoVersion, photos}`；`GET /api/info` 额外返回 `dir/photos/hasStatus`（121）。示例 `work/lantern-bench/status.json` 实测含 `stage/diff/mask/modelFile` 四键、`diff.score = 0.361`、`mask.degraded` 4 项。页面只消费 `stage`、`diff.score`、`mask.degraded`（`src/viewer/session.js:55,69-87`）。
- SSE：`GET /api/events` 发 `hello` + 15s ping（`tools/session-serve.mjs:165-172`），`broadcast()`（70-73）推 `update` 与 `correction` 两类事件。
- 刷新恢复：`initSession()`（`src/viewer/session.js:162-190`）拉 `/api/info` → `/api/status` → `/api/model`，因此**磁盘上已有的**模型、照片、状态、纠正在页面刷新后可见。
- 版本计数：`version = fs.existsSync(MODEL_FILE) ? 1 : 0`（`tools/session-serve.mjs:64`），`photoVersion = fs.existsSync(PHOTO_DIR) ? 1 : 0`（65，因 47 行必然建目录，故恒为 1），`lastSig` 从当前文件签名重建（66）。注释（62-63）自述「服务重启后从已存在的模型继续计数（至少为 1）」，即**重启后版本重置为 1，不是真实历史版本**。
- 半写入保护：模型 JSON 解析失败的轮询周期不推送（83-87）；`src/viewer/session.js:116` 也跳过非法 JSON 保持当前模型。

**没有发现的能力（缺口，均以检索/阅读为依据；本次对 `src/viewer/`、`tools/session-serve.mjs`、`cli/brickkit.mjs`、相关测试与文档做过宽泛关键字检索，输出中只有 `status.json`/`stage`/`sessionId`、PDF 生成 `bookJob` 与 `<progress>` 等，没有 jobId/taskId/resume/recover/checkpoint/queue/cancel 这类任务实体）**

1. **没有任务状态机**：`src/viewer/main.js:703-724` 的 `bookJob` 只是拼装图纸生成时的局部防重入计数器，`src/viewer/template.html:196` 的 `<progress>` 是 PDF 页数生成进度，与照片重建任务无关；`cli/brickkit.mjs:1108,1149,1237` 出现的 `taskId`/`tasks` 属于 `actions`/`apply`/`manual` 命令的装配动作事务与说明书计划，不是会话重建任务。
2. **没有持久化的浏览器草稿**：`src/viewer/` 内没有 `indexedDB`/`localStorage`/`sessionStorage`/`draft`/`autosave` 写入；工作台 `PW.photos`（`src/viewer/main.js:1200`）只存在内存，刷新即丢。`docs/workbench-plan/PRD.md:127-128` 提出的「草稿含 schemaVersion/模型快照…自动保存使用 IndexedDB」是**另一套全库工作台的设计要求**，当前 `src/viewer/main.js` 未实现，不能据该 PRD 认定现有页面具备草稿恢复。
3. **没有断点续跑 / 失败重试 / 任务日志**：服务只在异常时返回 500（175-179）、上传超限 413（176）、未知路径 404（174）；没有任务级错误上报、重试或超时。`status.json` 由 Harness 手写，服务不计算、不校验、不推进它。
4. **纠正没有闭环状态**：`corrections.ndjson` 只追加（`tools/session-serve.mjs:140`），无处理状态、无自动触发下一轮重建；SSE `correction` 事件（141）在 `src/viewer/session.js:175-189` 无监听者；`GET /api/corrections`（128）无页面调用者。
5. **状态条口径与 CLI 不一致**：页面 `localCheck()`（`src/viewer/session.js:14-28`）跑的是默认 `validate`，不含 `--seam-audit` / `--motion-audit`；`AGENTS.md:95` 要求六类结构审计 code 全零，`docs/照片还原链路.md:130` 要求 `errors: [] / warnings: []`。三者严格度不同，页面「校验通过（0 错 0 警）」（61）不等于 CLI 全审计通过。
6. **工作台分数与 CLI 分数不同口径**：页面 `compareActivePhoto()`（`src/viewer/main.js:1055-1120`）只按单张 `res.score >= 0.6` 上色（1092），底层 `comparePhotoAndModel()` 用旧权重（`src/viewer/photo-workbench.js:551-556`），无 `structuralGate`、无 joint 联合标定、无多视角均值；CLI `diff` 用 `JOINT_W` 新权重 + 双门槛（见 §5）。

**测试覆盖情况**

- `test/viewer-photo-workbench.test.mjs`：2 个纯算法用例（28-66）+ 1 个 Playwright 端到端用例（69-228），加载的是 `dist/viewer.html`（71），覆盖导入图片/`.photos.json`、`proposeSubjectBox`、正交相机切换、叠图模式、`compareActivePhoto` 指标、5 段高度带、机位预设、导出 `.photos.json`。**不覆盖** `/api/*`、SSE、状态条、纠正提交、上传落盘。
- 检索 `session-serve|sessionState|initSession|corrections.ndjson|/api/corrections|/api/status|sb-correction|session-bar` 于 `test/`：**无任何命中**，即会话服务与纠正回路没有自动化测试。
- `work/lantern-bench/verify-page.mjs`（未跟踪，`work/` 被忽略）是一次性 Playwright 脚本：打开 `http://127.0.0.1:8787/?session=lantern-bench`，检查状态条、点选、提交纠正、上传并截图，但**只 `console.log` 不 `assert`**、不自动启动服务、不在 `npm test` 范围内（`package.json:7` 只跑 `test/*.test.mjs`）。`docs/照片还原链路.md:192` 把它当作「改完必须真开 Chrome 看」的验证入口，但它不是仓库自带可复跑资产。
- CLI 侧有测试：`test/diff.test.mjs:455-459`（`jointScore` 权重）、`721-736` 与 `750-798`（`evaluateStructuralGate`）、`test/observations.test.mjs:114-137`（`diffReport` → `obs-poisoned-evidence`）。本次未运行 `test/anti-anchor-benchmark.test.mjs`。

---

## 5. 文档与当前阈值一致性核对（结论：**不一致**）

### 5.1 当前实现（已读 + 本次运行核实）

| 项 | 实现 | 值 |
|---|---|---|
| joint/fixed 权重 | `src/core/diff.js:1595` `JOINT_W` / `jointScore` 1598-1600 / `runDiff` 2746 | `iou 0.45 + rawIou 0.18 + structure 0.22 + aspect 0.10 + color 0.05`（几何 0.95、颜色 0.05） |
| sweep 权重 | `src/core/diff.js:2206` | 旧 `0.5*iou + 0.2*aspect + 0.3*color` |
| 结构门禁 | `src/core/diff.js:2545-2594` | 非降级视图任一命中即 `passed=false`：`score<0.48`、`structureSim<0.22 && colorSim<0.25`、`silhouetteIoU<0.54`、`peripheralIoU<0.42`、`chiralMismatch===true` |
| CLI 退出码 | `cli/brickkit.mjs:583-586` | **双门槛** `overall.score >= 0.6 && structuralGate.passed`；输出含 `structuralGate` 与 `threshold: 0.6` |
| degraded 降权 | `src/core/diff.js:2788-2790` | 总分均值权重 0.3 |
| 证据污染门槛 | `src/core/observations.js:41-50` | 只用 `score<0.48` 或 `structureSim<0.22 && colorSim<0.25` 建失配照片索引，**不含** `silhouetteIoU/peripheralIoU/chiralMismatch` 三项 |

本次以 `node --input-type=module -e` 跑纯函数得到：`JOINT_W = {"iou":0.45,"aspect":0.1,"color":0.05,"structure":0.22,"rawIou":0.18}`、`jointPerfect=1`、一条 `chiralMismatch:true` 的样例 `gatePassed:false, failedViews:1`（命令见 §6）。

### 5.2 逐条差异

1. **权重旧值仍写在多数文档/帮助/页面代码里**：`README.md:94`、`cli/brickkit.mjs:88`（HELP 文本）、`docs/数据格式.md:357`、`SKILL.md:54`、`CLAUDE.md:59`、`src/viewer/photo-workbench.js:551-556` 均写 `0.35 IoU + 0.15 aspect + 0.20 color + 0.20 structure + 0.10 rawIoU`；只有 `AGENTS.md:106` 与 `docs/数据格式.md:290` 写新权重。`docs/数据格式.md` **同一文件内 290 行与 357 行自相矛盾**。`src/viewer/photo-workbench.js:550` 注释「与 diff.js 保持同构的 jointScore 权重」与 551-556 的旧系数不符。
2. **双门槛只在 AGENTS.md**：`AGENTS.md:29,100,102,204` 写了 `overall.score ≥ 0.6` 且 `structuralGate.passed === true`；而 `README.md:5,94,113`、`cli/brickkit.mjs:88`、`docs/数据格式.md:357`、`docs/交付状态.md:28`、`SKILL.md:51,53`、`CLAUDE.md:56,58` 只写单门槛 `overall.score ≥ 0.6`。`README.md:94` 与 `cli/brickkit.mjs:88` 更明确写「`overall.score ≥ 0.6` 退出 0」，与 `cli/brickkit.mjs:584` 的实现不符（结构门禁否决时 score 仍可能 ≥ 0.6 但退出 1）。
3. **`docs/照片还原链路.md` 是另一套通过口径**：`:152`「`overall.score ≥ 0.6` 只是参考门槛」、`:185`、`:224`「**不是**通过条件，只作为趋势信号」、`:223`「validate 零错误 + 四向视觉对照无明显结构差异 + 用户确认」；`src/viewer/session.js:76` 同样把 diff 标为「仅作趋势参考」。这与 `AGENTS.md:29` 的交付口径是两条不同流程（本文 §2.5），但文档没有交叉说明，读者易把「页面链路不要求 0.6」误读成「CLI 也不要求」。同时 `docs/照片还原链路.md:130` 要求 `errors: [] / warnings: []`，`AGENTS.md:95` 还额外要求 `--seam-audit --motion-audit` 六码为零，页面状态条只跑默认 `validate`（§4 第 5 点）。
4. **`convert-diagnose` 字段清单过时**：`README.md:80` 与 `cli/brickkit.mjs:95-96` 只列 `dimensionSolver / poseCalibration / layerProfile / prescriptions`，遗漏 `solvedDimensions / symmetryDiagnosis / seamDiagnosis / orthoHole`（`src/core/photo-convert.js:2252-2270`）；`--geom` / `--no-render` 亦未列。`AGENTS.md:37-38,103-104` 的描述更贴近当前实现。
5. **`check-observations --diff-report` 未进文档/帮助**：实现在 `cli/brickkit.mjs:604-606` 与 `src/core/observations.js:41-50`，`AGENTS.md:34,108` 有写；`README.md:81`、`cli/brickkit.mjs:91-92`、`docs/照片还原链路.md:153`、`docs/数据格式.md:339` 均未提。另外 `AGENTS.md:37` 把 `--diff-report` 概称为「证据照片未通过视觉结构门禁」，但实现只用 §5.1 最后一行那两个条件，门禁条件集合并不完全等同。
6. **错误的 CLI 命令**：`docs/照片还原链路.md:106` 写 `node cli/brickkit.mjs catalogsnot`（无空格）。本次实跑该命令 → 退出码 2、打印顶层 help；正确写法 `node cli/brickkit.mjs catalog snot` → 退出码 0、`count:10`。
7. **不可复跑的验证脚本**：`docs/照片还原链路.md:192` 要求 `node work/<id>/verify-page.mjs`，该文件只存在于被忽略的 `work/lantern-bench/`（`git ls-files` 无输出），不是仓库自带资产。
8. **交付状态表述只写单门槛**：`README.md:5`、`docs/交付状态.md:19` 以 `overall.score = 0.6003 >= 0.60` 断言「全量闭环通过 / 全量验证通过」，未同时给出 `structuralGate.passed`。本次**未重跑**该模型的 `diff`，因此无法判断其结构门禁是否通过，只登记为「文档表述缺一项」，不推断结论。
9. **`dist/viewer.html` 与源码构建关系未在文档说明**：`README.md:141-142` 的目录结构只说 dist 内嵌「3D 查看器与照片对账工作台」。本次在压缩后的 `dist/viewer.html` 中检索到 `session-bar`(5)、`sb-stage`(4)、`api/events`(1)、`api/info`(2)、`api/corrections`(1)、`api/photos`(1) 等字符串（中文被 esbuild 转义为 `\uXXXX`，故明文中文检索为 0），说明当前 dist **含一份已构建的会话模块**；`docs/照片还原链路.md:14` 要求「改了 src/viewer 后必须 `node build.mjs`」。本次**未运行 `node build.mjs`**（不覆盖既有产物），因此不确认 dist 与当前未跟踪源码完全同版。
10. **README 目录表未列会话服务**：`README.md:150` 的 `tools/` 行只列诊断与对账工具，未列 `tools/session-serve.mjs`；`README.md:140-142` 也未列 `src/viewer/session.js`。

---

## 6. 可复现检查（本次实际执行的命令与输出）

```bash
# 2) 工作区/忽略规则（写入前）
ls -la docs/development-session-inventory.md
# -> ls: cannot access ...: No such file or directory
git status --short -- docs/development-session-inventory.md README.md docs/照片还原链路.md \
  docs/数据格式.md tools/session-serve.mjs src/viewer/session.js src/viewer/main.js \
  src/viewer/template.html src/viewer/photo-workbench.js test/viewer-photo-workbench.test.mjs \
  cli/brickkit.mjs src/core/diff.js src/core/photo-convert.js
# -> M README.md / M cli/brickkit.mjs / M docs/数据格式.md / M src/core/diff.js
#    M src/viewer/main.js / M src/viewer/template.html
#    ?? docs/照片还原链路.md / ?? src/core/photo-convert.js / ?? src/viewer/photo-workbench.js
#    ?? src/viewer/session.js / ?? test/viewer-photo-workbench.test.mjs / ?? tools/session-serve.mjs
grep -n -E "work|dist|out|\.tmp" .gitignore
# -> 2:dist/  3:out/  16:.tmp/  25:.tmpwork/  28:work/
git ls-files work/lantern-bench/verify-page.mjs docs/照片还原链路.md tools/session-serve.mjs src/viewer/photo-workbench.js
# -> (无输出：均未跟踪)

# 3) CLI 帮助与 scaffold 用法（只读）
node cli/brickkit.mjs --help
# -> 打印完整命令表，其中 diff 行(cli/brickkit.mjs:88)仍写 0.35/0.15/0.20/0.20/0.10 与单门槛
node cli/brickkit.mjs scaffold -h
# -> {"ok":true,"command":"scaffold","usage":"brickkit scaffold --photos ...", ...}（退出 0）

# 4) 文档里的可疑命令
node cli/brickkit.mjs catalogsnot >/dev/null 2>&1; echo "catalogsnot_exit=$?"   # -> 2（并打印顶层 help）
node cli/brickkit.mjs catalog snot >/dev/null 2>&1; echo "catalog_snot_exit=$?" # -> 0
# 另一次实跑：node cli/brickkit.mjs catalog snot | head -12 -> {"ok":true,"count":10,"parts":[...]}

# 5) 语法自检（只读）
node --check tools/session-serve.mjs && node --check src/viewer/session.js \
  && node --check src/viewer/main.js && node --check src/viewer/photo-workbench.js \
  && node --check cli/brickkit.mjs
# -> ALL_OK

# 6) 阈值纯函数核对
node --input-type=module -e "import { JOINT_W, jointScore, evaluateStructuralGate } from './src/core/diff.js'; const g=evaluateStructuralGate([{id:'x',score:0.61,silhouetteIoU:0.9,peripheralIoU:0.5,chiralMismatch:true,positionSim:0.7,colorSim:0.8,structureSim:0.8,degraded:false}]); console.log(JSON.stringify({JOINT_W,jointPerfect:jointScore({silhouetteIoU:1,bboxAspectSim:1,colorSim:1,structureSim:1,silhouetteIoURaw:1}),gatePassed:g.passed,failedViews:g.failedViews.length}));"
# -> {"JOINT_W":{"iou":0.45,"aspect":0.1,"color":0.05,"structure":0.22,"rawIou":0.18},"jointPerfect":1,"gatePassed":false,"failedViews":1}

# 7) 窄范围相关测试（不是全量测试）
node --test --test-concurrency=2 test/viewer-photo-workbench.test.mjs test/diff.test.mjs test/photo-convert.test.mjs test/observations.test.mjs 2>&1 | tail -40
# -> # tests 93 / # pass 93 / # fail 0 / # skipped 0 / # duration_ms 15788.9324
# 注意：test/photo-convert.test.mjs 的 scaffold 用例会重写被 .gitignore 忽略的
#       out/scaffold-lantern-test.* 与 out/scaffold-photo-only.*（测试产物，非源码）。

# 8) 会话样本数据（python -I 只读解析）
python -I -c "import json; from pathlib import Path; d=json.loads(Path('work/lantern-bench/status.json').read_text(encoding='utf-8')); print('keys=', sorted(d)); print('stage=', d.get('stage')[:20]); print('diff.score=', d.get('diff',{}).get('score')); print('mask.degraded=', d.get('mask',{}).get('degraded'))"
# -> keys= ['diff','mask','modelFile','stage'] / stage= m2 完整模型（validate 0 错… / diff.score= 0.361
#    mask.degraded= ['ph_8528','ph_8564','ph_2983','ph_3018']
python -I -c "import json; from pathlib import Path; ls=[json.loads(x) for x in Path('work/lantern-bench/corrections.ndjson').read_text(encoding='utf-8').splitlines() if x.strip()]; print('rows=', len(ls)); print('keys=', sorted(ls[0])); print('versions=', [r['modelVersion'] for r in ls])"
# -> rows= 3 / keys= ['at','at3','color','comment','modelVersion','part','partId','session','stage']
#    versions= [1, 3, 1]

# 9) 覆盖检索（无命中即说明无对应测试）
grep -rln -E "session-serve|sessionState|initSession|corrections|correction|/api/events|/api/status|status\.json|modelVersion|sb-" README.md docs/照片还原链路.md cli src test tools package.json build.mjs | head -160
# -> 命中均为源码/文档（docs/照片还原链路.md、src/viewer/main.js、session.js、style.css、
#    tools/session-serve.mjs）；test/ 与 cli/ 无命中
grep -rln -E "session-serve|sessionState|initSession|corrections\.ndjson|/api/corrections|/api/status|sb-correction|session-bar" test/ 2>/dev/null || echo "(none)"
# -> (none)
grep -n "structuralGate" docs/数据格式.md
# -> 仅 288 行（说明 meanInternalEdgeSim 不参与），无门禁/退出码说明
grep -n "scaffold" README.md docs/照片还原链路.md || echo "(none)"
# -> (none)
grep -rn "api/photos" src/viewer/
# -> 仅 src/viewer/session.js:102
grep -n "fetch(" src/viewer/main.js || echo "(none)"
# -> (none)
python -I -c "from pathlib import Path; s=Path('dist/viewer.html').read_text(encoding='utf-8'); print({k:s.count(k) for k in ['session-bar','sb-stage','api/events','api/info','api/corrections','api/photos','initSession']})"
# -> {'session-bar': 5, 'sb-stage': 4, 'api/events': 1, 'api/info': 2,
#     'api/corrections': 1, 'api/photos': 1, 'initSession': 0}
#    中文被 esbuild 转为 \uXXXX 转义，故明文中文检索为 0（本次也用 grep 逐项核过）。
```

**本次未运行（明确声明）**：`npm test` / `npm run test:all`（全量测试，由后续施工统一执行）；`node build.mjs`（不覆盖既有 `dist/viewer.html`）；`node tools/session-serve.mjs`（未启动服务、未开浏览器做端到端验证）；`work/lantern-bench/verify-page.mjs`；任何真实模型的 `cli/brickkit.mjs diff` / `convert-diagnose` / `scaffold` 实跑（只跑了 `scaffold -h` 与 `--help`）；`test/anti-anchor-benchmark.test.mjs`。因此本文对「页面运行时行为」「真实模型分数」「dist 与源码同版」不作通过性结论。

---

## 7. 后续施工相关的精简结论

1. 现有链路是**文件系统交接 + 人工终端驱动**：上传落盘、推模型、点选纠正、下载导出四段有薄接线；`scaffold/diff/convert-diagnose/validate/viewer/booklet/export-ldraw` 全部要 Harness 在终端跑，服务无任务 API。
2. 两条上传通道互不连通：工作台照片只在浏览器内存、刷新即丢，且不能自动变成 CLI 需要的 `--dir` 照片目录；会话条上传的照片也不会进入工作台 `PW.photos`。
3. 没有任务状态机 / jobId / 进度 / 断点续跑 / 重试 / 取消；`status.json` 是手写摘要，版本号重启重置为 1；只能恢复「磁盘上已有的文件」，不能恢复进行中任务或浏览器草稿。
4. 纠正只追加 `corrections.ndjson`，无处理状态、无自动重建触发、无页面回显；SSE `correction` 事件无消费者。
5. 导出与会话版本无绑定：页面下载的是内存 `S.model`，CLI 产物不回推页面，「复制 CLI 命令」给的是 `examples/` 示例路径。
6. **阈值/权重文档不一致是当前最需要收口的点**：实现为 `0.45/0.18/0.22/0.10/0.05` + `0.6` 与 `structuralGate` 双门槛；`README.md`、`cli/brickkit.mjs:88` 帮助、`docs/数据格式.md:357`、`SKILL.md`、`CLAUDE.md`、页面工作台仍是旧权重 + 单门槛；`docs/照片还原链路.md` 又另定「diff 仅供参考」的页面口径；`docs/数据格式.md` 自身 290/357 行矛盾。另有一处坏命令 `catalogsnot` 与一处不可复跑脚本引用。
7. 会话服务与纠正回路**零自动化测试**；现有 `test/viewer-photo-workbench.test.mjs` 只覆盖浏览器工作台（且依赖已构建的 `dist/viewer.html`）。
8. 页面状态条的「校验通过」=默认 `validate`，不等于 `AGENTS.md:95` 要求的 `--seam-audit --motion-audit` 全审计；页面 `compareActivePhoto` 的 0.6 也不是 CLI 的双门槛。

以上均为资料盘点结论，未对任何文件做功能修改；本文不修改核心或既有文档。
