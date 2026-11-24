# 照片会话服务最小接口（photo-session-api）

- 日期：2026-11-08（第二次修订：按独立审查 B5–B12 修复后重写契约）；分支 `fix/catalog-verify-hard-errors`。
- 范围：W2（`docs/development-photo-loop-plan.md` §4/W2）——会话服务工厂化 + 会话状态 / 任务 / 纠正版本追踪。
- 本阶段**不实现**页面（viewer）改动、不实现 `tools/photo-loop.mjs`；任务执行器是**注入接口**，留给下阶段（W5）接入。
- 代码：`src/core/session-store.js`、`src/core/session-tasks.js`、`src/core/session-server.js`、`tools/session-serve.mjs`。
- 定向测试：`test/session-serve.test.mjs`（34 例，含 B5–B12 的回归用例）。

---

## 1. 启动与边界

```bash
node tools/session-serve.mjs --session <id> [--port 8787] [--host 127.0.0.1] [--poll-ms 1000] [--no-task-run]
node tools/session-serve.mjs --help
```

| 约束 | 实现 |
|---|---|
| 只监听回环 | `--host` 只接受 `127.0.0.1` / `::1` / `localhost`，其它值在参数解析阶段直接报错（`non-loopback-host`）。 |
| `--port 0` = 随机端口 | 仅供测试/调试；`startFromArgs()` 返回实际 `port`。 |
| 只接受回环 Host/Origin | 请求 `Host` 与 `Origin`（若有）必须是回环地址，否则 403（`bad-host` / `bad-origin`），挡 DNS rebinding 与跨站写。 |
| 不执行任意命令 | CLI **不注册任何执行器**：`POST /api/tasks` 里没有的 `kind` 一律 `400 unknown-kind`。下阶段 `photo-loop` 通过 `createSessionServer({ executors })` 注入白名单函数。 |
| 不默认跑上传脚本 | 上传只做「校验 + 落盘 + 索引」，不触发任何 CLI / 脚本 / 子进程。 |
| 路径与输入校验 | `sessionId` 白名单正则；上传文件名拒绝任何路径分隔符、`.` 开头、`:` / `<>"|?*` / 控制字符、结尾点、首尾空白与 Windows 保留设备名（`CON/PRN/AUX/NUL/COM1-9/LPT1-9`，含带扩展名形式）；读取只做 basename + realpath 边界；产物登记/下载都走会话目录内相对路径校验。 |
| 模块 import 无副作用 | `import('./tools/session-serve.mjs')` 不退出、不建目录、不 listen；工厂只返回对象，`listen` 由调用方做。 |
| 单写者（跨进程） | `createTaskManager()` 默认抢 `work/<id>/.session.lock`（`wx` 独占）；已被**另一个存活进程**持有时抛 `409 session-locked`，不会出现两个写者互相覆盖任务。持锁进程崩溃遗留的锁会被接管。同进程多实例允许（引用计数），靠 `syncFromDisk()` 合并。 |
| 原子持久化 | `state.json` / `tasks.json` / `tasks/<id>.json` / 照片文件 / 模型文件都用「同目录临时文件 + fsync + rename」。 |
| 关闭可复用 | `close()` 清轮询与 ping timer、断 SSE、销毁连接、**释放会话写锁**；同端口可立刻重新 `listen`。 |

`--poll-ms 0` 关闭轮询（测试用）。正常运行时轮询负责发现**其它进程**写入的模型 / 状态 / 照片；**任务列表不依赖轮询**——`listTasks()/getTask()/summary()` 每次都按 `tasks.json` 的 mtime/size 比对并按 id 单向合并，所以另一进程入队或推进后，本实例的 `GET /api/tasks` 立即可见。

---

## 2. 目录布局

```
work/<sessionId>/
  photos/                         上传照片（按内容 sha256 去重）
  model.brick.json                模型（服务只读并计算稳定版本）
  status.json                     可选状态摘要（服务只读，不校验内容）
  corrections.ndjson              用户纠正（append-only，服务只追加）
  corrections.resolution.ndjson   处理结果（append-only，执行者/任务写）
  state.json                      版本/照片/产物索引（服务原子写）
  tasks.json  tasks/<taskId>.json 任务队列与快照（服务原子写）
  .session.lock                   会话写锁（进程级独占，service 生命周期内持有）
  .tasks.lock                     任务读-改-写临界区锁（每次操作短暂持有）
  .corrections.lock               纠正 seq 分配临界区锁（每次追加短暂持有）
```

锁文件不会被提交或备份；进程正常关闭或崩溃接管后自动清理。

---

## 3. 版本模型

### 3.1 模型版本 `{ n, sha }`

```jsonc
"version": 7,                       // 整数，兼容既有页面；等于 n
"modelVersion": {                   // 稳定版本
  "n": 7,
  "sha": "<sha256 of stable JSON>", // 解析后 JSON 的稳定哈希
  "short": "a1b2c3d4"               // sha 前 8 位，展示用
}
```

- `sha = sha256(stableStringify(parsedModel))`：对象键排序、数组保序，所以**重新排版 / 空白 / 键序变化不产生新版本**。
- `n` 持久化在 `state.json`（含高水位字段 `modelMaxN`），只有 `sha` 变化才 `+1`；服务重启**不会**归 1；**模型文件被删除也不回退**（删掉再写回继续递增）。
- 模型文件不是合法 JSON 时 sha 前缀为 `raw:`（原始字节哈希），`modelVersion.parseOk` 为 `false`；`GET /api/model` 返回 422。
- 模型文件被删除时：`hasModel:false`、`modelVersion.sha:null`（`n` 保留高水位），**所有已登记产物立刻变 stale**（见 §3.3）。

### 3.2 照片版本 `{ version, hash }`

```jsonc
"photoVersion": 3,
"photoHash": "<sha256 of sorted content hashes>",
"photoCount": 4,
"photos": [{ "file": "a.jpg", "sha256": "…", "bytes": 12345, "uploadedAt": "…" }]
```

- `hash` 只由**内容 sha256 的排序集合**算出：改名、重排、重复上传同内容都不产生新照片版本。
- 上传按内容 sha256 去重：同内容返回既有 `file` 且 `duplicate: true`（HTTP 200，不落新文件）；同名不同内容加 `-1`、`-2` 后缀（HTTP 201）。索引里登记过但文件已不在时不会回 `duplicate`，而是重新落盘。
- 校验顺序：文件名白名单（含 Windows 保留名/非法字符）→ 非空 → 魔数（PNG/JPEG/WebP）→ 大小上限 40MB。底层写入失败（`EINVAL/EPERM/…`）包成 `400`（偶发占用为 `409`）`invalid-name`，不会是 500，也不留零字节残留。

### 3.3 版本一致性

- 每个纠正行、每个任务、每个产物都记录 `modelVersion` 与 `photoVersion`。
- `expect: { modelSha, photoHash }` 可出现在 `POST /api/corrections` 与 `POST /api/tasks`；与当前不一致返回 `409 version-conflict`，`details` 同时给 `expected` 与 `current`。
- 产物登记时按**任务入队时的版本**钉住，下载时与当前版本比较：不一致 → `409 artifact-stale`，只有显式 `?allowStale=1` 才放行（响应头 `x-artifact-stale: 1`）。**服务端不会把旧产物当新结果返回。**
- `stale` 判定用 `getVersions()` 的实时结果（含 `present`）：模型/照片被删除同样使产物 stale，不会因为 `state.json` 里还留着旧 sha 就继续放行。

---

## 4. HTTP 接口

所有 JSON 响应无缓存（`cache-control: no-store`）；错误统一为：

```jsonc
{ "ok": false, "error": "中文说明", "code": "machine-readable", "details": { } }
```

写接口的 JSON 请求体**必须是普通对象**：`null` / 数组 / 原始值一律 `400 bad-json`（不会 500）。

### 4.1 `GET /api/info`、`GET /api/snapshot`、SSE `hello` / `update`

**三者形态完全一致**（同一 `snapshot()` 结果）：

```jsonc
{
  "ok": true,
  "schemaVersion": "photo-session/1",
  "session": "lantern-bench",
  "dir": "work/lantern-bench",
  "stage": "m2 完整模型",              // 来自 status.json，可空
  "hasStatus": true,
  "statusParseOk": true,
  "statusModelStale": false,           // status.json 里的 model sha 是否落后于当前模型
  "hasModel": true,
  "version": 7,                        // 整数
  "modelVersion": { "n": 7, "sha": "…", "short": "…" },
  "model": {
    "file": "model.brick.json", "n": 7, "sha": "…", "short": "…",
    "bytes": 12345, "parseOk": true, "updatedAt": "…"
  },
  "photos": [{ "file": "a.jpg", "sha256": "…", "bytes": 1, "uploadedAt": "…" }],
  "photoVersion": 3,
  "photoHash": "…",
  "photoCount": 1,
  "corrections": { "total": 2, "open": 0, "queued": 1, "running": 1, "handled": 0,
                   "invalidLines": 0, "version": 2, "resolutions": 0 },
  "tasks": [ /* 同 §4.5 task 的精简字段 */ ],
  "taskSummary": { "total": 1, "queued": 1, "running": 0, "ok": 0, "failed": 0,
                   "interrupted": 0, "stale": 0, "activeIds": ["task-000001"],
                   "counts": { "queued": 1, "running": 0, "ok": 0, "failed": 0,
                               "cancelled": 0, "interrupted": 0, "stale": 0 } },
  "artifacts": [ /* 同 §4.6 */ ],
  "reason": "model"                    // 仅 SSE update 带原因，其余为 null
}
```

> **语义钉死**：`photos` 在所有通道都是**数组对象**（含 `sha256`），照片数量看 `photoCount`。
> **`corrections` 摘要与 `GET /api/corrections` 的 `summary` 逐字段相等**：两者都由
> `listCorrections({ tasks })` 计算，任务入队后 `open→queued`、运行中 `→running` 会同步反映在 `/api/info` 上。

SSE（`GET /api/events`）：

| event | 时机 | data |
|---|---|---|
| `hello` | 建连立即 | `snapshot(null)` |
| `update` | 模型/状态/照片/纠正/任务变化 | `snapshot(reason)`，`reason ∈ model / photos / corrections / tasks / store / status / refresh` |
| `correction` | 新纠正提交 | `{ ok, correction }` |
| `photo` | 新照片上传（非去重） | `{ ok, file, sha256, duplicate:false }` |

### 4.2 `GET /api/model`

- 200 → 模型 JSON 原文；无模型 → 404 `no-model`；文件不可解析 → 422 `model-unparseable`。

### 4.3 `GET /api/status`

- 200 → `{ ok, ...status.json 原字段, _meta: { present, parseOk, stage, modelStale } }`。服务只读、不写 `status.json`。

### 4.4 纠正

```
GET  /api/corrections?since=<seq>
POST /api/corrections   { partId, comment, idempotencyKey?, part?, color?, at?, expect?, clientNonce? }
```

GET 返回**合并视图**（按 `seq` 升序）：

```jsonc
{
  "ok": true,
  "file": "work/<id>/corrections.ndjson",
  "resolutionFile": "work/<id>/corrections.resolution.ndjson",
  "corrections": [{
    "at": "…", "seq": 1, "session": "…", "partId": "p1", "comment": "…", "stage": "…",
    "modelVersion": { "n": 7, "sha": "…" },      // 旧行只有整数 modelVersion 时补 {n, sha:null|modelSha}
    "modelVersionN": 7, "modelSha": "…",
    "photoVersion": { "version": 3, "hash": "…" }, "photoHash": "…",
    "correctionKey": "<at>|<partId>",             // 同毫秒重复时追加 #2
    "idempotencyKey": "page-7-corr-1",
    "part": "3001", "color": 4, "at3": [0,0,0],
    "state": "open | queued | running | applied | rejected | needs-photo | wontfix",
    "handled": false,                             // 只有 applied/rejected/needs-photo/wontfix 为 true
    "resolution": { "at": "…", "status": "applied", "by": "…", "note": "…",
                    "modelShaBefore": "…", "modelShaAfter": "…" } | null,
    "queuedBy": [], "runningBy": []
  }],
  "summary": { "total": 1, "open": 1, "queued": 0, "running": 0, "handled": 0,
               "invalidLines": 0, "version": 1, "resolutions": 0 }
}
```

纠正状态判定（**服务端只汇总，不臆造**）：

```
有 resolution 行            → resolution.status（applied/rejected/needs-photo/wontfix）
否则被 running 任务引用      → running
否则被 queued 任务引用       → queued
否则                        → open
```

- 任务 `ok` 但执行器没返回该纠正的 `corrections[]` 结果 → 仍是 `open`。**排队/运行中绝不显示为已完成。**
- **派生「当前有效性」（2026-11-09 起）**：`state` 是 append-only 历史，永不改写。合并视图额外派生：
  - `effectiveState`：`applied` 且 `resolution.modelShaAfter !== 当前 modelSha` → `'stale'`；其余同 `state`。
  - `effectiveHandled`：只有「当前仍有效」的终态为 true，`stale` 一律 false。
  - `summary.openUnresolved` / `summary.staleApplied` / `summary.effectiveHandled`：页面与门禁共用。
  - 语义：有未处理纠正或 `staleApplied > 0` 时，会话**不得**宣称 `completed` / `delivery.formal=true`；旧导出产物仍可 `allowStale=1` 下载，但标为非当前最终交付。
  - 重开 = 追加一条新纠正（新 `comment` → 新 `idempotencyKey`/`correctionKey`），旧行保留为历史。
- POST 用 `idempotencyKey` 去重（未给则由 `partId+comment+modelSha+photoHash+clientNonce` 推导）：重复提交返回 200 + `duplicate:true` + 既有行。
- POST 只往 `corrections.ndjson` 追加，**不写任何处理状态**；处理状态只能由 `corrections.resolution.ndjson` 或任务结果写入。
- **`seq` 单调且跨进程唯一**：追加前在 `.corrections.lock` 内从文件重算 `max(seq)+1`；外部（Harness/另一进程）追加 `seq:50..52` 后，本进程下一行是 `53`，不会退回行数。`?since=N` 返回 `seq > N` 的条目且按升序排列。未声明 `seq` 的旧行被赋予「当前最大值之后」的隐式序号。

### 4.5 任务

```
GET  /api/tasks[?status=&kind=]
POST /api/tasks        { kind, idempotencyKey?, expect?, correctionKeys?, params?, note? }
GET  /api/tasks/<id>
POST /api/tasks/<id>/run        // 只执行已注入执行器；allowTaskRun=false 时 403
POST /api/tasks/<id>/cancel
```

任务对象：

```jsonc
{
  "id": "task-000001", "seq": 1, "kind": "validate",
  "status": "queued",              // queued | running | ok | failed | cancelled | interrupted | stale
  "idempotencyKey": "job-1",
  "createdAt": "…", "startedAt": null, "endedAt": null,
  "instanceId": null, "pid": null,
  "inputVersion": { "modelSha": "…", "modelN": 7, "photoHash": "…", "photoVersion": 3 },
  "current": { "modelSha": "…", "modelN": 7, "photoHash": "…", "photoVersion": 3 },
  "inputVersionCurrent": true,
  "correctionKeys": ["…"], "params": {}, "note": null,
  "result": null, "artifacts": [], "error": null, "superseded": false, "log": [],
  "active": true, "done": false
}
```

状态机与不变量：

| 状态 | 含义 | 是否完成 |
|---|---|---|
| `queued` | 已登记，未执行 | 否 |
| `running` | 执行器正在跑（`instanceId`/`pid` 标明归属） | 否 |
| `ok` | 执行器正常返回 | 是（`done:true`） |
| `failed` | 执行器抛错；`error.code/message` 为原文，不重试 | 否 |
| `cancelled` | 显式取消 | 否 |
| `interrupted` | 重启后发现遗留 `running` 且原进程已不在 | 否 |
| `stale` | 执行前发现输入版本已变，**未执行** | 否 |

- `enqueue()` 只写 `queued`，绝不调用执行器、绝不写纠正结果。`seq` 与 `task-<seq>` id 在 `.tasks.lock` 内分配，跨进程不撞号、不覆盖别人的任务。
- 执行器接口（注入）：`executors[kind] = async (ctx) => result`，`ctx = { task, sessionId, paths, store, params, correctionKeys, log(msg) }`。
  `result` 可含 `{ artifacts: [{ kind, file, note? }], corrections: [{ correctionKey, status, note?, by? }], ...可序列化摘要 }`。
  `artifacts[].file` 必须是**会话目录内相对路径**；`corrections[].correctionKey` **必须在本任务 `correctionKeys` 内**，越权条目被丢弃并写入任务 `log`，不计入 `correctionsResolved`。
- `runTask()` 执行前比对 `inputVersion`；不一致 → `stale`，不调用执行器。claim（queued→running）在 `.tasks.lock` 内完成：**同一任务被两个实例/进程同时 run 时只有一个能执行**，另一个得到 `409 task-foreign`（任务已被别的实例持有时）或 `409 task-state-conflict`（状态已被推进时）。
- 任务 `ok` 时产物按 `inputVersion` 登记，纠正结果写入 `corrections.resolution.ndjson`（`modelShaBefore/After` 来自任务入队与执行后版本）；若执行期间输入被更新，`superseded:true`，但产物仍钉在旧版本（下载会被 stale 拦住）。
- 单进程串行：本实例已有任务在跑时再次 `run`/`runNext` 返回 `409 busy`。`runNext()` 是「claim + 执行 + 释放」一体，不会把队列卡在 running。
- **跨进程可见性**：`listTasks/getTask/summary` 读取前会比对 `tasks.json` 的 `mtimeNs:size` 并按 id 单向合并（`queued→running→终态`），另一进程写入的任务对本实例立即可见。写入路径（`enqueue` 发号、claim、任何整份落盘）都在 `.tasks.lock` 内先 `force` 重读磁盘再写，因此**不会整份覆盖别人刚写入的任务**。
- **版本冲突**：`expect` 与当前不一致 → `409 version-conflict`。

### 4.6 产物

```
GET /api/artifacts
GET /api/artifacts/<id>
GET /api/artifacts/<id>/file[?allowStale=1]
```

```jsonc
{
  "id": "art-viewer-a1b2c3d4-001", "kind": "viewer", "file": "exports/viewer.html",
  "sha256": "…", "bytes": 4500000, "createdAt": "…", "taskId": "task-000003",
  "modelVersion": { "n": 7, "sha": "…" }, "photoVersion": { "version": 3, "hash": "…" },
  "stale": false,
  "current": { "modelSha": "…", "photoHash": "…", "modelPresent": true }
}
```

- `stale = 产物的 modelVersion.sha / photoVersion.hash ≠ 当前值`；当前值取自实时 `getVersions()`，**模型文件被删除时 `modelSha:null`、`modelPresent:false`，产物一律 stale**。
- stale 时 `GET .../file` → `409 artifact-stale`；`allowStale=1` 放行并带 `x-artifact-stale: 1`。
- 文件被删除 → `410 artifact-missing`；越界路径 → `400 invalid-path`。

---

## 5. 恢复语义

| 场景 | 行为 |
|---|---|
| 服务重启 | `state.json` 续读：模型 `n` 与照片版本不归零（模型删除后重写也不回退）；`tasks.json` 续读全部任务。 |
| 遗留 `running` 且原 pid 已不在 | 启动扫描标 `interrupted`（`error.code: "interrupted"`），**不重跑、不标 ok**。 |
| 遗留 `running` 但原进程/实例仍活（**含同 pid 的另一实例**） | 保持 `running` 并保留 `instanceId/pid`，当前实例不认领；输出 `foreignRunning`；该任务对当前实例 `409 task-foreign`（`runTask` 与 `cancelTask` 都拒绝）。只有 pid 确已不存活才标 `interrupted`。 |
| `queued` | 保持 `queued`（明确仍在排队）。 |
| 输入版本已变 | 执行前置检查（含 claim 锁内二次确认）标 `stale`，不调用执行器。 |
| 任务失败 | 只写 `failed` + 错误原文；**不自动重试**，不写纠正结果。 |
| `state.json` 损坏 | 先备份为 `state.json.corrupt-<ts>`，再按磁盘模型/照片重建版本基线（不静默丢失）。 |
| `tasks.json` 损坏 | 先备份为 `tasks.json.corrupt-<ts>`，再重建队列；本进程已加载的任务仍按 id 合并保留（不静默丢任务）。 |
| `tasks.json` 被外部删除 | 视为外部重置：磁盘为空但本进程已加载的任务不会被静默丢弃，下一次写盘会把它们写回；需要真正清空请同时停止服务后删。 |
| 另一进程已持有会话写锁 | 新进程 `createTaskManager()` 抛 `409 session-locked`（`details.ownerPid`），不进入「两个写者互相覆盖」状态。 |
| 持锁进程已崩溃 | 遗留锁文件的 pid 不存活 → 接管并记 warn。 |

`createTaskManager().startup` 返回 `{ interrupted:[], foreignRunning:[], queued:[] }`，CLI 启动时打印摘要。

---

## 6. 模块 API（供 W5 集成）

```js
import { createSessionServer } from '../src/core/session-server.js';

const app = createSessionServer({
  root,                       // 仓库根（绝对路径）
  sessionId,                  // [a-z0-9][a-z0-9._-]{0,63}
  executors: {                // 注入；没有注册的 kind 入队即 400
    validate: async (ctx) => ({ summary: '…', artifacts: [{ kind: 'validate', file: 'runs/1/validate.json' }] }),
  },
  pollIntervalMs: 1000,       // 0 关闭轮询
  allowTaskRun: true,         // false → 403
  log,
});
await new Promise((res) => app.server.listen(0, '127.0.0.1', res));
// …
await app.close();            // 同时释放会话写锁
```

`createSessionServer(opts)` → `{ server, store, tasks, snapshot(reason), close(), refresh(), activeTaskCount }`。

**`app.store`（`createSessionStore({ root, sessionId, now?, log? })`）**

| 方法 | 说明 |
|---|---|
| `getVersions()` | `{ model: { n, sha, present, parseOk }, photos: { version, hash, count } }`；模型删除时 `sha:null`、`n` 保留高水位 |
| `snapshot({ correctionTasks })` | 快照体；**只供 server 内部**（其 `tasks` 字段恒为 null，由 server 填充），直接调用请用 `getVersions()` |
| `writeModel(objOrText)` / `readModel()` | 写/读 `model.brick.json`；写后返回 `getVersions()` |
| `readStatus()` / `statusInfo()` | `status.json` 原文 / 归一摘要（`present/parseOk/stage/modelSha/stale`） |
| `listPhotoFiles()` / `savePhoto({name,bytes})` / `readPhotoFile(name)` | 照片索引 / 上传（去重、Windows 名白名单）/ 按 basename 读取 |
| `listCorrections({ since, tasks })` / `findCorrection(key)` / `assertCorrectionKeys(keys)` | 合并视图（按 seq 升序）/ 单条 / 入队前校验 |
| `addCorrection(input)` / `recordCorrectionResolution(input)` / `listResolutions()` | 追加纠正（文件锁内分配 seq）/ 写处理结果 / 读结果行 |
| `registerArtifact(input)` / `listArtifacts()` / `getArtifact(id)` | 产物登记（钉版本、按实时版本判 stale）/ 列表 / 单条 |
| `onChange(fn)` | 进程内写通知，返回取消订阅函数 |
| `refresh()` | 重扫模型/照片/纠正文件，返回 `{ model, photos, corrections }` |
| `sessionId` / `paths` | 会话 id；`root / sessionDir / photosDir / modelFile / statusFile / correctionFile / resolutionFile / stateFile` + 相对路径字段 |

**`app.tasks`（`createTaskManager({ store, executors, now?, log?, instanceId?, lock? })`）**

| 方法 | 说明 |
|---|---|
| `enqueue(input)` | 只写 `queued`；`input` 必须是对象；未注册 kind → 400 `unknown-kind` |
| `runNext({ kind })` / `runTask(id)` | claim + 执行；锁内 claim，跨实例互斥 |
| `cancelTask(id, { reason })` | 终态幂等；外来实例持有的 running → 409 `task-foreign` |
| `recover()` | 手动重扫恢复；构造时已自动跑一次，结果在 `startup` |
| `syncFromDisk({ force })` | 按 id 单向合并磁盘任务，返回 `{ reloaded, adopted, conflicts }` |
| `listTasks({status,kind})` / `getTask(id)` / `summary()` / `snapshotForServer()` | 查询（读前自动合并磁盘） |
| `close()` | 释放会话写锁（server 的 `close()` 已调用） |
| `instanceId` / `lockFile` / `executors` / `tasksFile` / `startup` | 只读元信息 |

**CLI 入口**：`parseArgs(argv)`、`startFromArgs(argv, { root, log })`（返回 `{ ...app, sessionId, host, port, sessionKey, close }`）、`defaultRoot()`、`USAGE`。

**`createSessionStore` 的纯函数导出**（可单独复用/测试）：`stableStringify`、`sha256Bytes`、`sha256Text`、`stableHash`、`shortSha`、`photoSetHash`、`writeFileAtomic`、`appendJsonLine`、`withFileLock`、`resolveInside`、`assertExpectVersions`、`isInside`、`sanitizePhotoName`、`sniffImage`、`SessionError`、`SESSION_ID_RE`、`IMAGE_EXT`、`RESOLUTION_STATUSES`、`CORRECTION_STATES`、`MAX_UPLOAD_BYTES`、`STATE_SCHEMA`、`SNAPSHOT_SCHEMA`、`PHOTO_NAME_RE`。

---

## 7. 本阶段未覆盖（明确声明）

- 页面（`src/viewer/session.js`、`main.js`、`template.html`）**未改**：仍按旧字段读 `/api/info`（`version` 保持整数，因此版本芯片与 `if (S.version >= 0)` 不崩）。
  **一处已知过渡问题**：旧 `/api/info` 的 `photos` 是文件名数组，`src/viewer/session.js:94` 用 `S.photos.join('\n')` 生成 tooltip；现在元素是对象，tooltip 会显示 `[object Object]`。功能不受影响，W6 改成 `S.photos.map(p => p.file)` 即可。**W6 修完前不能声称页面闭环可用。**
- `tools/photo-loop.mjs` 与全部执行器**未实现**：本阶段只有注入点，CLI 端没有任何 kind 可入队。
- 未跑真浏览器端到端、未跑全量 `npm test`（后续由脚本统一执行）。
- 未改动 `src/core/diff.js`、`core/`、`catalog/`、资产锁。

