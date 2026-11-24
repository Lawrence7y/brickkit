# 照片闭环用户操作序列与可观察结果（异常路径浏览器验收清单）

- 日期：2026-11-08；分支 `fix/catalog-verify-hard-errors`。
- 性质：**只读文档，只新增本文件**。依据 `docs/photo-session-api.md`、`docs/photo-loop-ui-copy.md` 与现存页面 `src/viewer/session.js` / `src/viewer/main.js` / `src/viewer/template.html`；不改 UI 实现、不改接口、不改 `core/`、目录与资产锁。
- 用途：为后续**真实浏览器**验收给出简短清单。本文所有「可观察结果」是**按现势代码/接口文档推导的预期**，本会话**未启动服务、未跑浏览器、未跑任何测试**（含 `npm test`），不得当作已通过的验收记录。
- 判定焦点：用户能否判断「下一步做什么」。凡服务端做不到、页面没展示的，一律写成「页面无此提示 / 需人工核对」，不发明功能。全量基线以 `docs/catalog-semantics-final-delivery.md:17`,`:24` 为准（711/711、70 测试文件），本文不重跑、不改变该口径。

---

## 0. 验收前提与现势边界（先读，避免把计划态当已实现）

| 事实 | 依据 |
|---|---|
| 会话页只有状态条、上传按钮、照片计数/ tooltip、点选零件后的纠正表单；**没有任务列表、纠正处理状态、产物列表、下载按钮、连接状态指示器** | `src/viewer/session.js:36-45`（`ensureBar` 全部控件）、`:144-147`（纠正表单）、`:53-95`（`paintStatus`）；`src/viewer/main.js:1450` 只调 `initSession()` |
| 页面只监听 SSE `update`，不监听 `hello` / `open` / `error`；`EventSource` 自带断线重连，服务端在 `hello` 前写 `retry: 1500` | `src/viewer/session.js:175-182`；`src/core/session-server.js:519`,`:526-527` |
| 页面导出只有本地 Blob 下载（LDraw / `.brick.json` / `.photos.json`），**不经过 `/api/artifacts`**，因此页面不显示 `stale` / `artifact-stale` | `src/viewer/main.js:1310-1311`,`:1360-1362`,`:1428`；产物接口 `docs/photo-session-api.md:247-264` |
| `tools/photo-loop.mjs` 与全部执行器**未实现**；CLI 注入 `executors: {}`，任何 `POST /api/tasks` 的 `kind` 都回 `400 unknown-kind` | `docs/photo-session-api.md:314`；`tools/session-serve.mjs:96`；`src/core/session-tasks.js:212` |
| `pose-incomplete` / `photo-drift` 是**计划态码**，现有会话服务不返回；页面不得显示成「服务端已返回」 | `docs/photo-loop-ui-copy.md:85`,`:96-97`；`docs/development-photo-loop-plan.md:401`,`:454` |
| 已知过渡问题：`/api/info` 的 `photos` 现为对象数组，`src/viewer/session.js:94` 用 `S.photos.join('\n')` → tooltip 显示 `[object Object]` | `docs/photo-session-api.md:131`,`:313`；`src/core/session-store.js:605` |
| 页面提交纠正后**不轮询**；「恢复」= 手动刷新触发 `initSession` 重新拉 info/status/model | `docs/photo-loop-ui-copy.md:111`；`docs/development-photo-loop-plan.md:460`；`src/viewer/session.js:162-190` |

> 启动命令（后续浏览器验收用，本会话未执行）：`node tools/session-serve.mjs --session <id> --port 8787`（`docs/photo-session-api.md:13`）。仅监听回环，Host/Origin 非回环直接 403（`:19-20`；`src/core/session-server.js:241-277`）。

---

## 1. 七条异常路径：操作序列 → 可观察结果 → 下一步可判断性

每条的「判据」栏是后续浏览器验收要盯的**一句话**；「页面现状」栏如实写页面能否给出下一步。

### A. 重复上传同一张照片

| 项 | 内容 |
|---|---|
| 操作序列 | ① 打开会话页 → ② 点「上传照片」选 `a.jpg` → ③ 再次选同一文件（或同内容改名文件）→ ④ 看状态条照片计数与 tooltip |
| 服务端预期 | 同内容 sha256 命中既有文件：`HTTP 200`、响应 `duplicate:true`、返回既有 `file`，**不落新文件、不涨 `photoVersion`、不发 SSE `photo` / `update`**；同名不同内容才加 `-1` 后缀并 `201`（`docs/photo-session-api.md:74-76`；`src/core/session-store.js:685-711`；`src/core/session-server.js:377-390`）。当前实现额外要求索引里的文件仍实际存在才返回 duplicate，否则重落盘（`src/core/session-store.js:692-696`） |
| 页面可观察结果 | `upload()` 无论 `duplicate` 与否都把 `j.file` 塞进日志并提示 `已上传 {N} 张：{file}`，**不区分重复**（`src/viewer/session.js:97-109`）。重复上传时 `photoCount` 不变、状态条「照片 N 张」不变（`src/viewer/session.js:93`），tooltip 因 `photos` 为对象数组显示 `[object Object]`（`:94`） |
| 用户能否判断下一步 | **能判断「没多出一张」**（计数不变），但**不能从文案知道这是去重**。按 `docs/photo-loop-ui-copy.md:16`,`:34` 应写「已存在相同记录，未重复创建」，且不得写「提交失败」。当前页面写「已上传」属措辞误导，需 W6 修；浏览器验收时以 `GET /api/snapshot` 的 `photoVersion` / `photoCount` 与 HTTP `duplicate:true` 为准，不要求页面判断 |
| 判据 | 第二次上传：`photoCount` 与 `photoVersion` 均不变；响应 `duplicate:true`；页面无新增照片条目、无「上传失败」字样 |

### B. 未知机位 / 机位未标定

| 项 | 内容 |
|---|---|
| 操作序列 | ① 上传若干照片 → ② 在「机位对齐与微调」面板查看照片条目与方位/俯仰滑杆 → ③ 尝试判断能否继续对账 |
| 服务端预期 | 会话服务**只存照片字节与内容哈希**，没有 `photos.json` 清单、`check-photos`、`calibrate`、`inspect` 任何路由或字段（`src/core/session-server.js:298-541` 全路由；`docs/photo-session-api.md:32-43` 目录布局里无 photos.json）。`complete:false` / `missing[]` / `pose-incomplete` / `poseConfidence:"assumed"` 属 CLI/计划态，不是本服务返回值（`docs/photo-loop-ui-copy.md:24`,`:85`） |
| 页面可观察结果 | 工作台导入照片默认 `azimuth:0, elevation:0`，清单读入 `?? 0`，导出也 `?? 0`（`src/viewer/main.js:1205-1206`,`:1251-1252`,`:1137-1138`）；列表只显示 `机位 (0°, 0°)` 且**无「未标定 / assumed / 缺 roll」标记**（`src/viewer/main.js:981`）；面板只有 az/el 滑杆（`src/viewer/template.html:93`,`:105`,`:110`） |
| 用户能否判断下一步 | **不能**。0° 被显示得像真实机位，用户无法知道「默认初值 ≠ 已标定」，也看不到「缺机位」的阻塞提示或「请用 calibrate 逐张标定 / 人工填写」的下一步（`docs/photo-loop-ui-copy.md:22-27`,`:67-79`）。硬红线：不得把 `0°` 写成「已标定」「自动推断通过」；二者分别是「有条目但姿态未确认」（待确认）与「缺机位」（阻塞），都不能写成已通过（`docs/photo-loop-ui-copy.md:79`） |
| 判据 | 后续浏览器验收须确认：页面**不出现**「默认相机已标定 / 0° 已确认 / 已开始对账」；若 W6 已落地则应出现「机位待标定（默认初值 / assumed）」与补拍/calibrate 的下一步。**当前页面不满足此要求，登记为待实现，不计通过** |

### C. 纠正提交后未被消费

| 项 | 内容 |
|---|---|
| 操作序列 | ① 点选画布零件 → ② 在信息卡纠正表单写意见 → ③ 点「提交纠正」→ ④ 停留页面不刷新，观察是否有人处理 |
| 服务端预期 | POST 只 append 到 `corrections.ndjson`，**不写处理状态**；`GET /api/corrections` 的 `state` 由 resolution 行 / 任务引用推导：无 resolution、无任务引用 → `open`；被 queued/running 任务引用 → `queued`/`running`（`docs/photo-session-api.md:183-194`；`src/core/session-store.js:770-798`,`:867-955`）。任务 `ok` 但执行器未回该纠正的 `corrections[]` 结果仍是 `open`（`:192`）。当前实现把任务列表显式传入 `snapshot({correctionTasks})` 后才判 queued/running（`src/core/session-store.js:566-567`,`:773`），否则会错显示 `open`；而服务端 `snapshot()` 调用点**未传**该参数（`src/core/session-server.js:138`），`GET /api/corrections` 则传了 `tasks.listTasks()`（`src/core/session-server.js:346`）——因此浏览器验收时**以 `GET /api/corrections` 的 `state` 为准**，`/api/snapshot` 的 `corrections` 汇总在有排队任务时可能把 queued/running 显示成 `open`，不得据此断言任务已完成 |
| 页面可观察结果 | 提交成功显示 `已提交 ✓` + toast `已记录对 {p.id} 的纠正`（`src/viewer/session.js:155-156`）；提交失败显示 `失败：{j.error}`（`:155`）。**页面没有 `open/queued/running/applied` 任何状态展示**，也不轮询（`:148-158`；`docs/photo-loop-ui-copy.md:111`）。且 CLI 未注入执行器，纠正不会被自动消费（`tools/session-serve.mjs:96`） |
| 用户能否判断下一步 | **不能从状态条判断处理进度**；只能从「已记录」知道已落盘，下一步是**人在/Harness 跑下一轮并刷新页面**（`docs/development-photo-loop-plan.md:458-460`）。文案不得写「已应用 / 已修复 / 已通过」，也不得写「一键自动完成 / 正在自动修复」（`docs/photo-loop-ui-copy.md:33-34`,`:111`）。建议验收时用 `GET /api/corrections` 的 `summary.open` / `state` 作机器判据，页面只核对「已提交」措辞不夸大为完成 |
| 判据 | 提交后 `GET /api/corrections` 返回该行 `state:"open"`、`handled:false`、`resolution:null`；页面文案只有「已提交 / 已记录」；刷新后不出现「已应用 / 已完成」；重复提交同内容 `duplicate:true`（`docs/photo-session-api.md:193`） |

### D. 输入变更时旧任务（模型/照片版本变化）

| 项 | 内容 |
|---|---|
| 操作序列 | ① 记录当前 `GET /api/snapshot` 的 `modelVersion.sha` / `photoHash` → ② 带 `expect` 提交纠正或任务（或先入队任务）→ ③ 由 Harness/另一进程改 `model.brick.json` 或上传新内容照片 → ④ 再次提交 / 执行该任务 |
| 服务端预期 | `expect` 与当前不一致 → `409 version-conflict`，`details` 同给 `expected` 与 `current`（`docs/photo-session-api.md:81`,`:243`；`src/core/session-store.js:142-161`）；已入队任务 `inputVersion` 钉在入队时版本，执行前比对不一致 → `stale`（`error.code:"stale-input"`、`startedAt:null`、**未执行、不重试**），`inputVersionCurrent:false`（`docs/photo-session-api.md:215-216`,`:234`,`:276`；`src/core/session-tasks.js:265-298`,`:361-372`）；任务 `ok` 但执行期间输入被更新 → `superseded:true`，产物仍钉旧版本（`docs/photo-session-api.md:241`） |
| 页面可观察结果 | 会话页**不展示任务、不发 `POST /api/tasks`**（`src/viewer/session.js` 全文仅 `:102`/`:113`/`:129`/`:153`/`:165`/`:179` 六处 fetch）。模型变更靠 SSE `update(reason:"model")` → `pullModel()` → toast `已接收新模型 v{N}` + 版本芯片 `版本 v{N}`（`:124`,`:90`,`:176-182`）；照片变更 `reason:"photos"` 重取 `/api/info` 刷新 `S.photos`（`:179`）。`version` 是整数且重启不归 1（`docs/photo-session-api.md:61`；`src/core/session-store.js:598`） |
| 用户能否判断下一步 | **只能判断「模型换版了」，不能判断「旧任务已失效」**。页面没有 `stale` / `version-conflict` / `expected → current` 提示，也没有「请刷新后重新提交」的下一步（`docs/photo-loop-ui-copy.md:44-48`,`:91`）。且因 CLI 无执行器，浏览器里**造不出真实任务用例**：该路径只能作为接口级验收，或待 W5 `photo-loop` 接入后再在浏览器复验。**不把 `stale` 写成已执行、不把「恢复」写成「重试」**（`docs/photo-loop-ui-copy.md:48`） |
| 判据 | `409` 响应含 `code:"version-conflict"` 与 `details.expected/current`；旧任务 `status:"stale"`、`startedAt:null`、`error.code:"stale-input"`；页面版本芯片随模型更新递增且无「已通过 / 已重试」字样 |

### E. 断线重连（SSE）

| 项 | 内容 |
|---|---|
| 操作序列 | ① 打开会话页建立 `/api/events` → ② 让服务/网络短暂中断（或用代理断 SSE）→ ③ 恢复 → ④ 观察状态条与后续推送 |
| 服务端预期 | 建连即发 `retry: 1500` + `event: hello`（`data = snapshot(null)`），此后 `update` 才带 `reason`；每 15s `: ping`；客户端断开由 `req.on('close')` 清 timer / 移出 clients（`docs/photo-session-api.md:133-140`；`src/core/session-server.js:511-538`）。`hello` 与 `update` 同形，可作断线后的全量快照（`docs/photo-session-api.md:96`） |
| 页面可观察结果 | 只注册 `update` 监听，**没有 `hello` / `open` / `error` 处理**（`src/viewer/session.js:175-182`）；`EventSource` 依 `retry: 1500` 自动重连，但页面**不显示「已断线 / 已重连 / 数据可能过期」任何提示**，也**不用 `hello` 的快照补状态**（`src/viewer/session.js:162-190`）。断线期间发生的模型/照片/状态变化在重连后若无新 `update` 不会被补拉；用户只能手动刷新走 `initSession`（`docs/development-photo-loop-plan.md:460`） |
| 用户能否判断下一步 | **不能**。断线时页面看似正常（无错误、无灰化），用户无法知道状态是否新鲜。按 `docs/photo-loop-ui-copy.md:12`,`:44-48` 应给「连接已断开，请刷新后核对版本 v{N}」一类可恢复提示（**建议，非现势功能**）。验收时不得把「刷新后状态正确」当作「断线已自愈」 |
| 判据 | 断线期间不发 `update`；恢复后服务端重新发 `hello`（`reason:null`）；页面无断线/重连提示即为**已知缺口**，记录为待 W6 处理，不判通过；手动刷新后 `版本 v{N}` 与 `/api/snapshot.modelVersion.n` 一致 |

### F. 服务重启

| 项 | 内容 |
|---|---|
| 操作序列 | ① 上传照片 / 提交纠正 / 有模型与产物 → ② 停止 `session-serve` 再以**同一 `--session`** 启动 → ③ 刷新页面，核对版本、照片、纠正、任务 |
| 服务端预期 | `state.json` 续读：模型 `n` 与照片版本不归零；`tasks.json` 续读全部任务（不重跑、不标 ok）；遗留 `running` 且原 pid 不在 → `interrupted`（`error.code:"interrupted"`），原进程仍活 → 保留 `running` + `foreignRunning`；`queued` 保持 `queued`；`state.json` 损坏先备份 `state.json.corrupt-<ts>` 再按磁盘重建（`docs/photo-session-api.md:268-280`；`src/core/session-tasks.js:483-507`；`src/core/session-store.js:396-398`）。CLI 启动日志打印 interrupted / queued 摘要，但**不打印 foreignRunning**（`tools/session-serve.mjs:119-122`） |
| 页面可观察结果 | 刷新后 `initSession` 重新 `GET /api/info` → 版本芯片仍 `版本 v{N}`（不归 1）、「照片 N 张」与服务端 `photoCount` 一致、模型重新加载（`src/viewer/session.js:162-182`；`src/core/session-store.js:598`,`:605-608`）。**页面无「会话已恢复 / 有 N 条中断任务」提示，也不展示任务与纠正状态**；恢复信息只在服务终端日志与 `GET /api/tasks` 里 |
| 用户能否判断下一步 | **部分能**：刷新后能核对版本与照片数是否接续；**不能**知道有 `interrupted`/`queued`/`foreignRunning` 任务，也不能知道该「按需重跑」还是等待（`docs/photo-loop-ui-copy.md:44-48`）。建议文案「会话已恢复，请核对版本 v{N}；上次运行已中断，未重跑也未判定成功」（`docs/photo-loop-ui-copy.md:47`）属 W6 建议，非现势功能。禁止写「已自动重试成功 / 恢复=成功」（`:48`） |
| 判据 | 重启前后 `modelVersion.n`、`photoVersion`、`photoCount` 不变；`GET /api/tasks` 中遗留 running 为 `interrupted` 且 `status !== "ok"`；页面版本芯片接续；不出现「已完成 / 已重试」 |

### G. 下载旧版本产物

| 项 | 内容 |
|---|---|
| 操作序列 | ① 在版本 v1 登记产物（需执行器/测试侧 `registerArtifact`）→ ② 改模型或上传新内容照片使版本变化 → ③ 请求 `GET /api/artifacts/<id>/file` → ④ 再请求 `?allowStale=1` → ⑤ 核对页面上的下载入口 |
| 服务端预期 | `artifacts[]` 带 `modelVersion` / `photoVersion` / `stale` / `current`；`stale = 产物 sha/hash ≠ 当前值`（模型文件被删除时当前 sha 归 `null`，旧产物同样显式变 stale），stale 时 `.../file` → `409 artifact-stale`（**拒绝把旧产物当当前结果**），`allowStale=1` 才 200 且响应头 `x-artifact-stale: 1`；文件被删 → `410 artifact-missing`；越界 → `400 invalid-path`（`docs/photo-session-api.md:253-264`；`src/core/session-server.js:433-459`；`src/core/session-store.js:1000-1015`,`:1019-1057`） |
| 页面可观察结果 | **状态条没有产物/下载控件**（`src/viewer/session.js:36-45`）；页面的三个下载按钮是本地 Blob 导出 `.photos.json` / LDraw / `.brick.json`，与 `/api/artifacts` 无关（`src/viewer/template.html:160`,`:184`；`src/viewer/main.js:1310-1311`,`:1360-1362`,`:1428`）。因此浏览器里点页面按钮**不会**触发 `artifact-stale`，也**不会**显示「产物已过期 / 请重新导出当前版本」 |
| 用户能否判断下一步 | **不能从页面判断产物新旧**。只能在直接调用接口（或 W6 接入产物列表后）按 `stale` 与 `409 artifact-stale` 判断：下一步是「重新导出当前版本」，确需查看旧产物须显式 `allowStale=1` 并标注「旧版」（`docs/photo-loop-ui-copy.md:47`,`:62-63`,`:94`）。禁止写「旧产物仍称当前结果 / stale 产物下载成功即验收通过 / 导出成功 = 全部验证通过」（`:48`,`:63`） |
| 判据 | 版本变化后 `GET /api/artifacts` 里该产物 `stale:true`；无参下载 `409` + `code:"artifact-stale"`；`allowStale=1` 返回 200 + `x-artifact-stale: 1`；页面不出现「导出成功，验收通过」。**本条为接口级判据，页面级验收待 W6 产物列表落地后再补** |

---

## 2. 简短测试清单（给后续真实浏览器验收打勾用）

> 全部为**待测**；本会话一项未跑。勾选项只允许在真实浏览器 + 已启动 `node tools/session-serve.mjs --session <id>` 后填写。凡依赖 W5/W6 未实现能力的项，明确标「接口级 / 待实现」，不得用页面现状冒充通过。

| # | 场景 | 最小操作 | 必看的可观察结果 | 下一步可判断性判据 | 层级 |
|---|---|---|---|---|---|
| 1 | 重复上传 | 连传两次同一文件 | `photoCount` / `photoVersion` 不变；响应 `duplicate:true`；无「上传失败」 | 计数不变可判「没多出一张」；**去重文案缺失登记为待 W6** | 浏览器 + 接口 |
| 2 | 未知机位 | 上传后看照片条目/滑杆 | 不出现「已标定 / 0° 已确认 / 已开始对账」 | **当前无「机位待标定」提示，登记为待实现，不判通过** | 浏览器 |
| 3 | 纠正未消费 | 选件 → 提交 → 停留 | `GET /api/corrections` 该行 `state:"open"`, `handled:false` | 页面只有「已提交 / 已记录」，刷新前不出现「已应用」 | 浏览器 + 接口 |
| 4 | 输入变更 + 旧任务 | 改模型/照片后再提交 / 执行 | `409 version-conflict`（含 `expected/current`）；旧任务 `stale`、`startedAt:null` | 版本芯片递增；**CLI 无执行器，任务部分为接口级** | 接口级 |
| 5 | 断线重连 | 断 SSE → 恢复 | 服务端重发 `hello`；页面状态与 `/api/snapshot` 一致需手动刷新 | 页面**无**断线/重连提示＝已知缺口；不把「刷新后正确」写成自愈 | 浏览器 + 接口 |
| 6 | 服务重启 | 同 `--session` 重启后刷新 | `n` / `photoVersion` / `photoCount` 不归零；遗留 running → `interrupted` | 版本接续可见；中断任务只在终端日志/`GET /api/tasks`，页面无提示 | 浏览器 + 接口 |
| 7 | 下载旧产物 | 版本变化后下载 | `stale:true` → 无参 `409 artifact-stale`；`allowStale=1` → 200 + `x-artifact-stale:1` | 页面无产物入口；**接口级判据，页面级待 W6** | 接口级 |

### 通用禁止项（每条用例都要顺手扫一眼）

1. 不把 `duplicate:true` 写成「提交失败」，不把排队/运行写成完成（`docs/photo-loop-ui-copy.md:16`,`:34`；`docs/photo-session-api.md:192`）。
2. 不把默认 `azimuth:0/elevation:0`、缺 roll、`poseConfidence:"assumed"` 写成「已标定 / 已确认」（`docs/photo-loop-ui-copy.md:67-79`）。
3. 不把 `stale` / `interrupted` / `queued` / `artifact-stale` 写成「已执行 / 已重试成功 / 恢复=成功 / 当前结果」（`docs/photo-loop-ui-copy.md:44-48`）。
4. 不把 `导出成功` 写成「验收通过」；不降低 `0.6` 双门槛、不用颜色/侧视掩盖结构（`:16`,`:50-56`,`:58-63`）。
5. 不把计划态码 `pose-incomplete` / `photo-drift` 显示成「服务端已返回」（`:85`）。

---

## 3. 本会话执行面与未做事项（如实登记）

- **只读实读材料**：`docs/photo-session-api.md`（全文）、`docs/photo-loop-ui-copy.md`（全文）、`docs/catalog-semantics-final-delivery.md`（全文）、`docs/photo-loop-dependency-check.md`（全文）、`docs/photo-revise-api.md`（片段）、`docs/development-photo-loop-plan.md`（`:95-110`, `:388-415`, `:448-466`）、`docs/数据格式.md`（`:225-240`, `:425-435`, `:455-462`）、`src/viewer/session.js`（全文 193 行）、`src/viewer/main.js`（相关片段）、`src/viewer/template.html`（相关行）、`src/core/session-server.js`（全文 602 行）、`src/core/session-store.js`/`session-tasks.js`（相关片段）、`tools/session-serve.mjs`（全文）、`test/session-serve.test.mjs`（用例名与 `:567-597`, `:786-826` 断言片段，仅阅读未运行）。
- **实跑命令（全部只读）**：`ls -la docs/`、`find . -type f -iname "*session*" -o -iname "*photo*"`、`ls`/`wc -l` 源文件、`grep -n` / `sed -n` 上述文件、`ls docs/photo-loop-user-flow-checks.md`（输出 `No such file or directory`，确认目标文件为新增）。最后一轮复核行号时发现 `src/core/session-store.js` 在本会话期间被其它工作并行改动（mtime 由 17:40 段变为 `2026-11-08 19:36:36 +0800`、行数 1003→1120），本文引用的该文件行号已按**最后一轮实读的现势文件**逐条修正；新增内容包括「索引有但文件已不在时不返回 duplicate」（`src/core/session-store.js:692-696`）、纠正 `withFileLock` 与 `snapshot({correctionTasks})`（`:566-567`,`:867-955`）、`artifactView` 用 `getVersions()` 判 stale（`:1000-1015`）。该并行改动未由本会话执行，也不在本文验收结论内。
- **未执行**：`node tools/session-serve.mjs`、`npm test`、任何单文件测试、`node build.mjs`、render/diff/photo-loop、真实浏览器 E2E；未启动任何服务或后台进程。
- **未修改**：除本文件外零改动；未 `git add` / 提交 / 推送；未触碰 `src/core/` 引擎判定目录、`catalog/`、目录资产锁；工作区既有未提交改动**全部保留原样**。
- **不能验证的结论**：七条路径的「页面可观察结果」均为按现势代码与接口文档的**静态推导**，未经浏览器实测；依赖 W5 `tools/photo-loop.mjs`/执行器与 W6 页面状态条/产物列表的项已逐条标注「待实现 / 接口级」，不宣称通过。
