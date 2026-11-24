# 照片闭环页面实现与验收（photo-loop-ui-implementation）

- 日期：2026-11-08；分支 `fix/catalog-verify-hard-errors`（HEAD `1fa64d60` + 工作区既有未提交改动**保留原样**；本次未 `git add`、未提交、未推送、未调用外部服务）。
- 环境：node v22.22.2 / win32 x64 / Git Bash；Chrome 与 Edge 均可用（`C:/Program Files/Google/Chrome/Application/chrome.exe`、`C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe`）。
- 本文性质：**W6 页面接线层交付说明**。写清「接了哪些入口、判定口径、哪些是实测、哪些没跑」，并给出可复制的浏览器验收步骤与测试入口。
- 上游契约（本次全文实读，未修改）：`docs/photo-session-api.md`（HTTP/任务/产物/纠正/恢复语义）、`docs/photo-loop-implementation.md`（阶段机与执行器）、`docs/photo-loop-ui-copy.md`（六类状态文案与「默认相机 ≠ 已标定」硬红线）。
  - `docs/development-photo-loop-plan.md` §6（W6 增量清单：三条导入入口、上传去重、不页面触发执行）与 `docs/photo-loop-acceptance-matrix.md` F3–F5（页面闭环旧缺口）作为背景实读。
- 基线口径：`docs/catalog-semantics-final-delivery.md` §1.1（711/711、70 测试文件）。本次未跑全量测试（按任务约束由脚本统一执行）。

---

## 1. 改动面

| 文件 | 改动 | 说明 |
|---|---|---|
| `src/viewer/session.js` | 重写（`??` → 新内容） | 会话闭环面板：快照消费、照片同步去重、机位待确认、纠正回执、任务状态与执行/取消、当前版本产物、可恢复操作、SSE 连接状态 |
| `src/viewer/template.html` | 新增 `#session-loop` 区块 + 一段作用域样式 + `#photo-sync-hint` | 样式全部收在 `#session-loop` 下，不改既有布局 |
| `src/viewer/main.js` | 最小接线 | ① `loadPhotos(items, extraFiles)` 顶层记录全部导入入口的原始 File；② 新增 `window.brickkit.getPhotoFiles()`；③ `#photo-files` 选完清空 value；④ 机位显示「未标定」；⑤ 本地比对分改称「趋势」并去掉及格判定样式；⑥ 导出清单只在真有 roll 时写 roll |

未改：`src/core/session-*.js`、`src/core/photo-revise.js`、`src/core/diff.js`、`tools/**`、`cli/**`、`bench/**`、`core/`、`catalog/`（含资产锁）。
**`dist/viewer.html` 未作为交付物修改**：本文只改源码；`dist/` 由后续 `node build.mjs` 统一生成（本次为跑浏览器测试在本机生成过一次，该文件属构建产物，不在本次交付口径内）。

---

## 2. 覆盖的照片导入入口（三条 + 状态条）

`docs/development-photo-loop-plan.md` §6.2 的三条入口 + 既有状态条上传，现全部汇到一个顶层记录点：

| 入口 | 触发链 | 原始 File 记录 |
|---|---|---|
| 照片工作台「导入照片 / 清单」 | `#photo-files`.onchange → `loadPhotos(File[])` | `PW.lastFiles`（`main.js` `loadPhotos` 顶层） |
| 画布拖放（图片） | `#stage` drop → `loadPhotos(files)` | 同上 |
| 画布拖放（`.photos.json` + 图片） | drop → `loadPhotos(parsed, files)` | 同上；清单自带的 dataUrl 无 File 时记空数组 |
| 清单对象（`format: brickbuild-photos`） | `loadPhotos(manifest)` | 记空数组，`session.js` 明确提示「没有原始文件，无法上传」 |
| 状态条「上传照片」 | `#sb-file`.onchange → `session.uploadPhotos` | 走同一上传实现 |

`main.js` 在 `loadPhotos` 结束时派发 `bk:photos`（`detail = { source, files, accepted }`），`session.js` 只监听这一个事件——不再各入口各写一份上传逻辑。

清单里内嵌 dataUrl、没有原始文件的路径**不会**被当成已上传：页面会写「这次导入的是照片清单（内嵌图片，没有原始文件），无法上传到会话」，且 `getPhotoFiles()` 返回空数组（`test/viewer-session-page.test.mjs` ⑥c 断言）。

---

## 3. 上传去重（两道闸）

1. **客户端**：用 `crypto.subtle.digest('SHA-256')` 算内容哈希，与 `/api/info` 快照里已有的 `photos[].sha256` 比对；命中就记「已存在相同内容，未重复创建」，**不发 POST**。
2. **服务端**：`POST /api/photos` 自己按内容去重（`duplicate:true`，HTTP 200，不落新文件）；同名不同内容加 `-1` 后缀（HTTP 201）。页面按响应如实分别显示。

并发：多批导入/选择会**排队**串行（`uploadQueue`），不丢弃。理由：丢弃会让用户以为照片已同步，而服务端实际 0 张。

实测（§7.1 第 ③ 步）：同内容第二次导入 → 页面显示「本次导入 1 张；已存在相同内容 1 张（未重复创建）」，`photoCount` 与 `photoVersion` 都不变，浏览器只发出 1 次 `POST /api/photos`。同名不同内容 → 服务端返回 `front-1.png`，页面如实多出一条。

---

## 4. 状态口径（照 `docs/photo-loop-ui-copy.md` 落地）

### 4.1 六类状态与页面落点

| 状态 | 页面落点 | 文案要点 | 禁止 |
|---|---|---|---|
| 缺机位 / 机位待确认 | 状态条 `#sb-loop`、面板 `#sl-state`、`#sl-pose` | `机位未标定（待确认）`、`缺 roll（默认机位）` | 已标定 / 0° 即正面 / 缺 roll 不影响 |
| 待确认 | `#sl-state`（`pending-confirmation`）、纠正 `已记录，待处理 / 排队中 / 执行中` | 不上调为通过 | 已应用 / 已修复 / 已通过 |
| 执行失败 | 任务行 `执行失败` + 中文原因（`ERROR_ZH`） | 「已完成执行，但不代表验证达标」只用于 `ok` | 已自动重试 / 失败但已应用 |
| 可恢复 | `#sl-refresh-msg`、`重新载入当前模型`、任务 `已中断（未判定成功）` / `输入已变，未执行` | 恢复 ≠ 重试 | 已自动重试成功 / 恢复=成功 |
| 验证未通过 | `#sb-check`（本页模型重算，含 6 个结构码）、`#sb-diff`（服务端对账结论） | 「校验未通过」「结构门禁未过」 | 分数接近即通过 / 降低阈值后通过 |
| 导出成功 | `#sl-artifacts`、`#sl-artifact-msg` | 「当前版本 / 旧版本」；导出成功 ≠ 验收通过 | 导出成功 = 全部验证通过 / 旧产物仍称当前结果 |

### 4.2 「默认相机不是标定」的落地

- `main.js` 里照片默认仍是 `azimuth: 0, elevation: 0`（既有导入行为，本次不改），但**不写 `roll`**：
  - `exportPhotosJson()` 只在 `Number.isFinite(p.roll)` 时输出 `roll`（避免导出清单被下游读成「已标定」）；
  - `loadPhotosJson()` 只在清单显式带 `roll` 时保留该字段；
  - 照片列表追加「· 未标定」标记。
- `session.js` 的机位判定与 `tools/photo-loop.mjs` 的 `classifyPhotoPose` 同口径：缺 `azimuth`/`elevation` → `unknown`；只有两者没有 `roll` → `assumed`；三项齐 → `measured`。只有 `exterior`/`bottom` 参与整机姿态判定，`detail`/`manual` 只登记。
- 页面**不推断 roll、不猜机位**，也不会把默认值回填成 `measured`。

### 4.3 「趋势分不是验收」

- 状态条 `#sb-diff`：只有 `status.json` 且带 `gatePassed === true`（或 `ok === true`）的分数才标「双门槛通过」；否则标「未达 0.6」/「结构门禁未过」，tooltip 明写「分数只是趋势参考，不是验收通过」。
- 只有 `note` 没有分数的旧 `status.json` → 显示「对账仅有趋势记录」并原样展示 note。
- 本地单张比对（`photo-workbench` 的 `compareActivePhoto`）标题改为「综合匹配分（本地趋势）」，去掉原来的及格/不及格着色，并加一行「只作趋势参考，不构成验收」。
- 页面所有「通过」判定只来自：`validate`（0 error 且 6 个结构码为 0）与 `diff`（score ≥ 0.6 且结构门禁通过），以及 `status.json` 的 `loopState`。

---

## 5. 任务、纠正回执、产物与恢复操作

- **任务**：只读 `/api/info` 的 `tasks` + `taskSummary`，SSE `update(reason:'tasks')` 或 1s 轮询后刷新。`queued` 显示「排队中」并给「执行」/「取消」按钮；`running` 给「取消」；`ok` 明确写「不代表验证达标」；`failed` 显示中文原因；`interrupted`/`stale` 都写「未判定成功 / 未执行」。**页面不轮询任务、不自动重跑**。
  - 动作走 `POST /api/tasks/<id>/run` 与 `/cancel`，成功后重拉快照；失败按 `ERROR_ZH` 给中文短句。
- **纠正**：`GET /api/corrections` 的合并视图逐条显示 `state`（open/queued/running/applied/rejected/needs-photo/wontfix）与 `resolution` 回执（status/by/note）。提交时带 `expect: { modelSha, photoHash }`，版本不符会拿到 `409 version-conflict` 并显示「请刷新后重新提交」，而不是把意见挂到别的模型上。重复提交 `duplicate:true` 显示「已存在相同记录，未重复创建」。
- **产物**：`/api/info` 的 `artifacts`，按 `stale` 分「当前版本 / 旧版本」。当前版本给 `下载`（`/api/artifacts/<id>/file`，响应头 `x-artifact-stale: 0`）；旧版本只给「下载旧版」（`?allowStale=1`）并注明「不能当当前结果」。
- **恢复操作**：
  - 面板「刷新会话」→ 重拉 info/status/corrections（可选重载模型）；
  - 页面模型与会话当前模型不一致时出现「重新载入当前模型」；
  - `statusModelStale`（状态来自旧模型）、SSE 断线、最近一次请求失败都在 `#sl-refresh-msg` 如实提示；错误的中文短句在正文，机器码只进 `title`（不当产品文案）。

---

## 6. 浏览器验收步骤（人工，可复制）

前置：仓库根执行，`dist/viewer.html` 由 `node build.mjs` 生成；Chrome/Edge 可用。

```bash
# 0) 生成页面（本次未把 dist 当交付物，验收前需自己生成）
node build.mjs

# 1) 准备一个会话（示例：把 GT 模型放进会话目录；也可用已有 work/<id>）
mkdir -p work/ui-acceptance
cp examples/lantern.reconstructed.v10.brick.json work/ui-acceptance/model.brick.json

# 2) 起服务（默认注入 7 个照片闭环执行器）
node tools/session-serve.mjs --session ui-acceptance --port 8787

# 3) 浏览器打开
#    http://127.0.0.1:8787/
```

逐项核对（每项写清「看哪里 / 期望」）：

| # | 操作 | 期望（判据） |
|---|---|---|
| 1 | 打开页面 | 顶栏出现会话状态条；右侧面板出现「会话闭环」区块，`#sl-conn` 先「连接中…」后「已连接」 |
| 2 | 面板「导入照片 / 清单」选 2 张 jpg | 照片工作台显示 2 张；`#sl-photo-summary` 变为「会话里 2 张照片」；`#sl-photo-msg` 写「本次导入 2 张；新上传 2 张」；`GET /api/snapshot` 的 `photoCount` = 2 |
| 3 | 再选同一批文件 | `#sl-photo-msg` 写「已存在相同内容 2 张（未重复创建）」；`photoCount` 与 `photoVersion` 不变；**无**「上传失败」字样 |
| 4 | 拖一张新图片到画布 | 照片计数 +1，`#sl-photo-summary` 同步；`#sl-photo-msg` 记「新上传 1 张」 |
| 5 | 拖入 `.photos.json`（含 `file` 字段）但**不**带图片 | 页面加载清单；`#sl-photo-msg` 写「没有原始文件，无法上传」；会话照片数不变 |
| 6 | 看「机位」区 | 未标定照片逐条标「缺 roll（默认机位）」，标题为「机位待标定」；**页面任何位置都不出现**「已标定 / 0° 已确认 / 默认相机已标定」 |
| 7 | 点选画布零件 → 写意见 → 「提交纠正」 | 表单旁写「已记录，待处理」；`#sl-corrections` 出现该条 `已记录，待处理` + 「尚未处理」；`GET /api/corrections` 该行 `state:"open"`、`handled:false`、`resolution:null` |
| 8 | 面板「任务」：无任务时读提示 | 写「还没有任务。任务只登记，执行由本机服务或人工触发。」 |
| 9 | 用接口入队（可选）：`curl -X POST -H 'content-type: application/json' -d '{"kind":"photo-validate"}' http://127.0.0.1:8787/api/tasks` | 面板出现该任务「排队中」，并带「执行 / 取消」；`#sl-task-summary` 排队数 +1 |
| 10 | 点「执行」 | 任务变「已完成执行，但不代表验证达标」；产物区出现「结构校验报告」当前版本 + 「下载」；下载响应头 `x-artifact-stale: 0` |
| 11 | 改模型（重写 `work/<id>/model.brick.json`）后点「刷新会话」 | 产物变「旧版本」，只给「下载旧版」（`?allowStale=1`）；`#sl-artifact-msg` 写「当前版本可用 0 个，旧版本 1 个」；若页面模型与当前不一致，出现「重新载入当前模型」 |
| 12 | 写一份 `status.json` 带 `loopState:"validation-failed"` / `diff.score` 但 `gatePassed:false`，点「刷新会话」 | `#sl-state` 写「验证未通过」；`#sb-diff` 写分数 + 「结构门禁未过」，**不写「通过」**；`#sl-state-note` 给出 nextActions |
| 13 | 把 `model.brick.json` 改成非法 JSON | 页面保留当前模型不闪白；`#sl-refresh-msg` 写「模型文件不是合法 JSON」+「可点重新载入当前模型」；`title` 里才出现 `model-unparseable` |
| 14 | 停掉服务再启动同一会话、刷新页面 | 版本号不归 1；照片数、纠正、产物、任务都接续；遗留 running 任务显示「已中断（未判定成功）」 |
| 15 | 停服务后不刷新，观察状态条 | `#sl-conn` 变「连接已断开（内容可能过期）」；`#sl-refresh-msg` 提示刷新核对版本；不出现「已自愈」 |

判定口径：第 3 条以 `duplicate:true` + 计数不变为准；第 6 条以「没有任何已标定措辞」为准；第 10/11 条以 `x-artifact-stale` 与下载结果为准；第 12 条以「不出现通过字样」为准。任一条只看到「页面看起来正常」不算通过。

---

## 7. 自动化测试入口

### 7.1 新增：`test/viewer-session-page.test.mjs`（真浏览器 + 真服务，隔离临时 root）

```bash
node --test test/viewer-session-page.test.mjs
```

- 自带 `esbuild` 从**当前源码**现场打包页面到临时 `dist/`，不读也不写仓库 `dist/`；执行器全部是测试内注入的假函数（`photo-validate` / `photo-revise`），不跑真实 CLI、不联网、不碰真实 `work/`。
- 覆盖 11 组断言：
  1. 机位未知 → `#sl-state`「机位未标定（待确认）」、`#sl-pose`「机位待标定」+「缺 roll」，且不缺 evidence 时不得写「校验通过」；
  2. 工作台文件选择器导入 → `photoCount`=1、`#sl-photo-msg`「新上传 1 张」、照片条 tooltip 是文件名而非 `[object Object]`；
  3. 同内容二次导入 → 「已存在相同内容 1 张（未重复创建）」，`photoCount`/`photoVersion` 不变，无「上传失败」；
  4. 同名不同内容 → 服务端 `front-1.png`，页面如实多一条；
  5. 清单 + 原始文件（拖入等价路径）→ `drop.png` 进会话；
  6. 舞台真实 `drop` 事件 → `drag.png` 进会话；
  6b. 状态条 `#sb-file` 上传与重复去重；
  6c. 清单无原始文件 → 明确提示、`getPhotoFiles()` 为空、会话照片数不变；
  7. 纠正提交 → 「已记录，待处理」，接口 `state:"open"`、`handled:false`；
  8. 任务入队 → 「排队中」；点「执行」→「已完成执行」；纠正回执变「已应用」并带 note；
  9. 产物「当前版本」+ 下载链接 200 + `x-artifact-stale: 0`；
  10. 模型换版 → 产物「旧版本」+ 只给 `allowStale=1`；`diff 0.720` + 「结构门禁未过」且不含「通过」；`#sl-state` 不含「可导出」；
  11. 模型文件损坏 → 保留当前模型、出现「重新载入当前模型」、正文无机器码（`model-unparseable` 只在 `title`）。
- 本次实测：`# pass 1 / # fail 0`，连续 3 次通过（§8.1）。

### 7.2 既有回归（定向，未跑全量）

```bash
node --test test/viewer-photo-workbench.test.mjs test/v1-viewer-load-guard.test.mjs test/viewer-stepbar-mobile.test.mjs test/viewer-xray.test.mjs
```

本次实测 `12/12 pass`（§8.2，含 `test/viewer-xray.test.mjs` 4 例），确认 `main.js` 的导入/工作台/步骤条/X-Ray 路径没有被会话接线破坏。

### 7.3 本切片未跑

- 全量 `npm test`（711 例 / 70 文件）——按任务约束由脚本统一执行。
- `tools/photo-loop-acceptance.mjs`（真实 HTTP 端到端，含真实 diff 约 95s）——本次只验证页面消费端，不重复跑执行器侧验收。
- 真实 `--calibrate` 标定路径（`docs/photo-loop-implementation.md` §11.2 已登记为未跑）；页面本身不标定，只显示 `measured/assumed/unknown`。

---

## 8. 本次实测记录（全部本会话实跑）

### 8.1 页面验收测试

```bash
node --test test/viewer-session-page.test.mjs
# → # tests 1 / # pass 1 / # fail 0（约 5.1–5.7s）
```

复跑记录（如实登记，不含推断）：
- 收紧断言前共跑 15 次，其中 **1 次失败**（`waitForFunction` 超时；失败输出未保留到具体行，之后 14 次均通过），怀疑是「读快照」与「上传收尾」之间的时序竞态，未直接证实。
- 因此加了 `waitUploadIdle()`（等页面自己报「不在同步中」再读快照）后连跑 **8 次全过**（`fails=0 / 8`）。该次偶发失败**未复现**，不以「已修好」定论；后续全量若再现，按这条记录继续查。

过程中测试确实抓到并修掉了 3 个真实缺陷（不是改断言迁就实现）：
1. 首批上传未完成就再次导入会被丢弃 → 改为串行排队（`uploadQueue`）；
2. 工作台 `#photo-files` 选同一文件第二次不触发 `change` → 选完清空 value；
3. 清单无原始文件时旧的「本次导入 N 张」会盖住说明 → 该路径清空上传统计。

### 8.2 既有 viewer 定向回归

```bash
node --test test/viewer-photo-workbench.test.mjs test/v1-viewer-load-guard.test.mjs test/viewer-stepbar-mobile.test.mjs test/viewer-xray.test.mjs
# → # tests 12 / # pass 12 / # fail 0
```

### 8.3 构建

```bash
node build.mjs     # dist/viewer.html 3811 KB（本机生成；dist 为构建产物，不在本次交付口径）
node --check src/viewer/main.js && node --check src/viewer/session.js && node --check test/viewer-session-page.test.mjs
```

### 8.4 模块导入无副作用

```bash
node -e "import('./src/viewer/session.js').then(m=>console.log(Object.keys(m)))"
# → [ 'initSession', 'sessionState' ]
```

---

## 9. 未做 / 已知边界（如实登记）

1. **`dist/viewer.html` 未作为交付物更新**：按任务要求由后续 `node build.mjs` 统一生成。当前仓库里的 `dist/` 已因本次本机测试被改写过一次（属构建产物，未 `git add`）。
2. **`status.json` 的变更不走服务端轮询**：`session-store` 的轮询只看模型 / 照片 / 纠正文件与任务签名，单独改 `status.json` 不会触发 SSE `update(reason:'status')`。页面因此提供「刷新会话」按钮（验收步骤第 11/12 条依赖它）。这是**消费端补偿**，未改 `src/core/`（超出本次获派文件范围）。
3. **页面不自动触发执行**：`photo-loop` 的结论仍由本机服务执行器或人工跑；页面只入队/执行已登记任务。符合 `docs/photo-loop-ui-copy.md` §5「不要写一键自动完成」。
4. **机位 roll 没有页面输入控件**：本次只做「如实显示待确认」，未加 roll 编辑（既有面板只有方位/俯仰滑杆）。补 roll 仍走真实标定工具或人工填清单。
5. **未做真机 `--calibrate`**：页面验收用人工构造的 `status.json` 与清单字段，不代表真实标定链路已跑通。
6. **旧 `status.json` 读法**：兼容 `diff.note` / 旧 `mask.degraded`（`work/lantern-bench/status.json` 就是这种形态），但不会把这些旧字段升级成「通过」。
7. **未跑全量测试**：见 §7.3。

---

## 10. 证据索引

| 证据 | 位置 |
|---|---|
| 页面闭环实现 | `src/viewer/session.js`（`localCheck`、`paintBar`、`renderLoopPanel`、`poseView`、`renderCorrections`、`renderTasks`、`renderArtifacts`、`renderRecovery`、`uploadBatch`、`initSession`） |
| 面板 DOM 与样式 | `src/viewer/template.html`（`#session-loop`、`#session-loop .sl-*` 样式块、`#photo-sync-hint`） |
| 主查看器接线 | `src/viewer/main.js`（`loadPhotos` / `loadPhotosInner` / `loadPhotosFromFiles` / `loadPhotosJson` 的返回值、`getPhotoFiles`、`#photo-files` 的 onchange、`renderPhotoList` 机位标记、`compareActivePhoto` 趋势文案、`exportPhotosJson` 的 roll） |
| 页面验收测试 | `test/viewer-session-page.test.mjs` |
| 契约文档（未改） | `docs/photo-session-api.md`、`docs/photo-loop-implementation.md`、`docs/photo-loop-ui-copy.md` |
