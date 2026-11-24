# 照片闭环执行器集成实现（photo-loop-implementation）

- 日期：2026-11-08；分支 `fix/catalog-verify-hard-errors`（HEAD `1fa64d60`，工作区未提交改动**保留原样**；本次未 `git add`、未提交、未推送、未调用外部服务）。
- 环境：node v22.22.2 / win32 x64 / Git Bash。
- 本文性质：**W5 接线层交付**。写清「这条链路做什么、怎么判定、哪些是实测、哪些没跑」，并给出可复制的精确验收命令。
- 上游契约（本会话全文实读，不改它们）：`docs/photo-session-api.md`（HTTP/任务/产物/纠正契约）、`docs/photo-revise-api.md`（修订契约）、`docs/development-photo-loop-plan.md` §5/§6.6/§7（阶段表与验收断言）、`docs/photo-loop-acceptance-matrix.md`（验收矩阵与 12 条硬阻断）、`docs/photo-loop-ui-copy.md`（六类状态文案与「默认相机 ≠ 已标定」硬红线）、`docs/photo-benchmark-implementation.md`（基准指纹口径）。
- 基线口径：`docs/catalog-semantics-final-delivery.md` §1.1（711/711、70 测试文件）。

---

## 1. 交付面

| 文件 | 状态 | 作用 |
|---|---|---|
| `tools/photo-loop.mjs`（新） | `??` | 阶段机：inspect / scaffold / validate / diagnose / diff / revise / export；固定命令集、输入指纹、run/status 落盘、五值状态、纠正回执、导出前置 |
| `tools/photo-loop-executors.mjs`（新） | `??` | HTTP 任务执行器（7 个固定 kind），版本绑定 + 产物登记 + 纠正回执 |
| `tools/photo-loop-acceptance.mjs`（新） | `??` | **真实 HTTP 端到端**验收：上传去重 → 纠正 → 任务 → 失败/重启恢复 → 当前版本导出 |
| `test/photo-loop.test.mjs`（新） | `??` | 定向单测（47 例）：纯函数判定 + 真实 `photo-init`/`validate` + 复用/恢复 + 执行器 |
| `tools/session-serve.mjs`（改） | `??` | **唯一既有文件的最小改动**：`parseArgs` 加 `--no-executors`、`startFromArgs` 默认注入执行器、启动日志打印已注册 kind |

未改：`src/viewer/**`、`bench/**`、`src/core/photo-revise.js`、`src/core/session-*.js`、`src/core/diff.js`、`cli/**`、`core/`、`catalog/`（含资产锁）。`tools/session-serve.mjs` 的改动只有三处（见 §9）。

---

## 2. 阶段表与顺序（固定）

```
inspect → [scaffold] → validate → diagnose → diff → revise → export
```

- `all` 展开为 `inspect, validate, diagnose, diff, revise, export`；`scaffold` **只在显式点名或 `--with-scaffold`** 时插入。
- 阶段名未知直接抛 `unknown-stage`（不静默忽略）；顺序永远按上表重排，与命令行书写顺序无关（`resolveStageSequence`）。
- `revise` 在 `all` 里是**可选**阶段：它 `blocked`（例如没有渲染口径诊断）只记日志、不中断主链；其它阶段 `blocked`/`failed` 立即停止循环（`runLoop`，`tools/photo-loop.mjs:1520`）。

| 阶段 | 做什么 | 真实命令（固定表 `COMMANDS`） | 产物（落在 `work/<id>/runs/<runId>/`） |
|---|---|---|---|
| `inspect` | 扫照片 / 机位判定 / 覆盖检查 | `photo-init`（`--init` 时）、`check-photos` | `loop/photos.json`、`loop/photos.pose.json`、`loop/photos.check.json` |
| `scaffold` | 脚手架占位骨架 | `scaffold` → `node --check` → `node <script>` | `loop/gen-scaffold.mjs`、`loop/scaffold.brick.json` |
| `validate` | 结构校验 | `validate --photos --seam-audit --motion-audit --pretty` | `validate.json` |
| `diagnose` | 诊断（默认 `--no-render`） | `convert-diagnose [-o ...] [--no-render]` | `diagnose.json`、`diagnose.summary.json` |
| `diff` | 视觉对账 | `diff --w 640 --mode joint --pretty` | `diff/report.json`、`diff/<photoId>.png`、`diff.summary.json` |
| `revise` | 有限自动修订 | 进程内 `reviseFromDiagnosis`（不启子进程） | `before-model.brick.json`、`revise.json` |
| `export` | 三件套 | `viewer` / `booklet` / `export-ldraw` | `exports/viewer.html`、`exports/booklet.pdf`、`exports/model.mpd` |

---

## 3. 六类结论：五值状态机（`loopState`）

实现：`deriveLoopState()`（`tools/photo-loop.mjs:404`）。**互斥、有优先级**，写进 `status.json.loopState`：

| `loopState` | 触发（按优先级从上到下） | 允许的措辞 | 禁止的措辞 |
|---|---|---|---|
| `pose-unknown` | 参与整机姿态的 `exterior`/`bottom` 照片缺 `azimuth`/`elevation`/`roll` | 「机位未标定：缺 roll 的默认机位不算校准」 | 「默认相机已标定」「0° 即正面」「缺 roll 不影响」 |
| `evidence-missing` | 缺模型 / 缺清单 / 清单为空 / 照片文件缺失 / **照片 sha256 漂移** | 「缺证据：{具体项}」 | 「没跑成 = 验证失败」 |
| `validation-failed` | `validate` 有 error 或 6 个结构码非零；或 `diff` 未过双门槛 | 「验证未通过：{N} 错 / 结构码={...}」「diff 未达双门槛」 | 「分数接近即通过」 |
| `completed` | 导出前置**全部**为真（见 §6） | 「可导出（当前版本）」 | 「导出成功 = 全部验证通过」 |
| `pending-confirmation` | 以上都不满足（还没跑 validate/diff，或纠正仍在队列） | 「待确认：{缺哪条前置}」 | 「已通过」「运行中=完成」 |

另有两条与任务层共享的语义（不由 `loopState` 表达）：任务的 `failed`/`interrupted`/`stale`，以及产物的 `stale`。

### 3.1 「默认相机不是标定」（硬红线，落地为代码）

`initPhotoSet()` 只继承 `azimuth/elevation/kind`（`src/core/photo-convert.js:301-410`），**从不写 `roll`**。因此：

- `classifyPhotoPose()`：`azimuth`/`elevation` 缺失 → `unknown`；只有 `azimuth`+`elevation` 没有 `roll` → **`assumed`**；三项齐 → `measured`。
- `evaluatePose()`：只有 `exterior`/`bottom`（`POSE_CRITICAL_KINDS`）参与姿态门禁；`detail`/`manual` 只登记进 `nonCritical`，**不能**用来凑「已标定」。空集 / 只有 detail 的集一律 `passed:false`（防真空）。
- `inspect --calibrate` 是**真实标定**：调 `calibratePhoto()`（`src/core/diff.js:2870`），把 `best.{az,el,roll}` 写回清单并标 `poseSource:'calibrated'`；未拿到 `best.roll` 时保持 `assumed` 并写 note，绝不猜数。

实测（`--skip-diff` 与全量验收均覆盖）：用 `photo-init` 生成清单 → `pose.passed=false`、`assumed=4`；换成人手填好 `roll` 的 GT 清单 → `measured=4`。

### 3.2 结构判定：6 个审计码零通过

`evaluateValidate()`（`:345`）：`ok = result.ok && errors.length===0 && Σ(6 码计数)===0`。

- 6 码取自 `AGENTS.md`：`seam-disconnected` / `vertical-through-seam` / `cantilever-single-stud` / `stud-intrusion` / `hinge-overconstrained` / `mech-collision`（`STRUCTURAL_CODES`）。
- 其它 warning（如 `--assembly-audit` 的 `insertion-blocked`）进 `advisories`，**不冒充**结构通过或失败。

### 3.3 视觉判定：双门槛 + 防真空

`evaluateDiff()`（`:370`）：`ok = scored>0 && score≥0.6 && structuralGate.passed===true && 非降级≥minValidPhotos && 降级≤maxDegraded`。默认 `minValidPhotos=1`、`maxDegraded=0`（`--min-valid-photos` / `--max-degraded` 可显式放宽，但放宽本身就是可审计输入，会进 run 指纹）。

`diff.js` 自己的 `evaluateStructuralGate([])` 返回 `passed:true`（空集真空通过），所以本模块**另行**拒绝空集与全降级，从不依赖那一条。

---

## 4. 指纹、复用与恢复

### 4.1 输入指纹

- `fingerprintFiles()`：`sha256` 原始字节（`sha256-raw-v1`）。**故意不做 CRLF 归一**：run 缓存落在本机 `work/`（已 gitignore，跨机复用本就不成立），而归一会让「换行风格变了」这类真实输入变化逃过检测。
- `inputDigestOf()`：按 `path:sha256`（缺失记 `:missing`）排序求 sha256。缺失文件本身会改变摘要——不会因为「两边都缺」而误判相同。
- **阶段参数也进指纹**（`stageParamsDigest()`，`:1209`）：revise 的 `spare`/`correctionKeys`/`render`、export 的 `exportKinds`、diff 的 `minValidPhotos`/`maxDegraded`、inspect 的 `init`/`calibrate`/`maxCalibrations`、scaffold 的 `adoptScaffold`。
  这条是实现期实测出来的必要修正：早先只哈希文件，改 `--spare` 后仍命中上一轮的 `reused`，会把「这一轮的输入」和「上一轮的结论」混在一起。
- 参与指纹的引擎文件：`src/core/photo-convert.js`、`core.js`、`diff.js`、`photo-revise.js`、`src/ldraw/loader.mjs`、`cli/brickkit.mjs`、`tools/photo-loop.mjs`、`catalog/parts.json`、`catalog/parts-ldraw.json`、`catalog/colors.json`；diff 额外加 `dist/viewer.html`、`catalog/ldraw/manifest.json`。

### 4.2 `run.json`（每个 run 一份）

```jsonc
{
  "schemaVersion": "photo-loop-run/1", "runId": "diff-20261108T140230Z-b8086f-1718",
  "stage": "diff", "sessionId": "...", "status": "ok",           // running|ok|failed|blocked|interrupted|reused?
  "startedAt": "...", "endedAt": "...", "pid": 12345, "instanceId": null,
  "protocolVersion": "photo-loop@1.0.0",
  "inputDigest": "…", "inputs": [{ "path": "…", "bytes": 1, "sha256": "…", "exists": true }],
  "bindings": { "modelSha": "…", "modelN": 3, "photoHash": "…", "photoCount": 4 },
  "outputs": [{ "path": "…", "bytes": 1, "sha256": "…" }],
  "commands": [{ "name": "diff", "exitCode": 0, "ms": 95231 }],
  "exitCode": 0, "error": null, "nextStage": "revise",
  "summary": { "evaluation": { "ok": true, "score": 0.9262881600924492, "…": "…" } },
  "params": { "render": false, "correctionKeys": ["…"], "spare": [] }
}
```

- `runId` = `<stage>-<UTC 秒级时间戳>-<输入指纹前 6>-<4 位随机>`。随机后缀是必要的：同一秒内对同一输入 `--force` 连跑两次会撞号并互相覆盖。
- 命令级日志落 `runs/<runId>/cmd-<NN>-<name>.log`（含 file/args/cwd/exitCode/ms/timedOut + stdout/stderr 全文）。

### 4.3 复用判据

`findReusableRun()`：**同 stage + `status==='ok'` + 相同 `inputDigest`**，**只看 inputs、不看 outputs**。
理由（计划 §5.3 实测）：`scaffold` 产物含 `generatedAt`（`src/core/photo-convert.js:2926,3032`），同一输入两次生成的脚本 blob 不同——用 outputs 判「未变」永远不会命中。

### 4.4 崩溃恢复

`recoverRuns()`：`status==='running'` 且「pid 已不存活」或「pid 就是本进程」→ 标 `interrupted`（附中文 `error.message` 写明「未完成、不重跑」）。
本模块的 run 是同步推进的，进程内不存在「另一处还在跑同一个 run」，所以 pid 相同也按中断处理；另一个**活着**的进程正在跑的 run 不动。

- 损坏的 `run.json`（无法解析）进 `corrupt[]` 并告警，**不静默丢弃**。
- `interrupted` 的任务/run **不重跑、不标成功、不写纠正结果**。

---

## 5. 纠正绑定与实际处理回执

`matchCorrectionsToActions()`（`:1030`）：把本次任务声明的 `correctionKeys` 绑到修订结果上。

- 有 `applied` 动作且其 `attribution.nodeId` 命中 key → 回执 `status:'applied'`；
- 有 `rejected` 动作命中 → 回执 `status:'rejected'`，note 带**引擎原始 code 与 detail**（例如 `rejected-postvalidate`：提交后 validate 仍有 1 个 error）；
- **匹配不上的 key 保持 `open`**，进 `unresolved[{correctionKey, reason:'no-matching-action'}]`，不写 `corrections.resolution.ndjson`。

任务层还有第二道闸：`session-tasks.js` 只接受任务自己声明过的 key（审查 B11），越权条目丢弃并写任务 log。
本轮验收里实测到「任务 ok 但没有返回该纠正结果 → 纠正仍是 `open`」这条路径（`summary.json` 第 12 条断言）。

---

## 6. 导出前置（`exportGate`）

`evaluateExportGate()`（`:1077`）要求**全部**为真，任一不满足就 `blocked(export-gated)`、**一条导出命令都不执行**、`exports/` 保持为空：

1. 会话模型存在（模型由智能体/Harness 写入，CLI 不代劳）；
2. 当前模型**不是**脚手架占位骨架（`reconstruction !== 'scaffold-placeholder'`）；
3. 机位 `pose.passed === true`；
4. 有 **绑定当前 `modelSha`** 的 `validate` run，且其结论 `ok`；
5. 有 **绑定当前 `modelSha` + `photoHash`** 的 `diff` run，且双门槛通过。

`status.json` 里 `exportGate` 逐条给出 `reasons`，`nextActions` 给出可执行的下一步。
独立 CLI 跑 `export` 时如果不注入状态，会**现算**一遍（`stageExport`，`:1095` 起）——不沿用上一次写下的 `completed`。

### 6.1 脚手架不是实物重建（硬约束）

- `scaffold` 阶段产物只落 `loop/scaffold.brick.json`；`--adopt-scaffold` 才写会话模型，并且 `reconstruction` 永远记 `scaffold-placeholder`。
- 一旦 `reconstruction==='scaffold-placeholder'`，导出前置第 2 条就失败，`status.json.nextActions` 会说明原因。
- 模型识别仍由智能体提供：CLI 不产零件级识别结论，纯照片模式的脚手架只是「可运行的占位骨架」。

---

## 7. 命令安全边界

- **固定命令集**：`COMMANDS`（`:139`）是唯一执行入口，12 个具名命令；每个 builder 返回 `{ file: process.execPath, args: string[] }`。
- `runFixed()`：`spawn(file, args, { shell: false, windowsHide: true })`；`file` 必须是当前 Node 可执行文件；每个参数过 `assertArg()`（非空字符串、拒绝 NUL/CR/LF），**不接受拼接字符串**。
- 未知命令抛 `unknown-command`；非 Node 可执行文件抛 `non-node-command`。
- 服务端只注册 7 个 kind（`TASK_KINDS`）；其它 kind 仍是 `400 unknown-kind`。请求体里的 `params` 只用于**受控字段**（`render`/`init`/`exportKinds`/`spare`…），不参与命令拼接。

---

## 8. 与服务端的接线（`tools/session-serve.mjs` 的三处改动）

| 位置 | 改动 | 原因 |
|---|---|---|
| `parseArgs` | 新增 `--no-executors`（返回 `registerExecutors`） | 保留「一个执行器都不注册」的纯只读形态；默认注册白名单 |
| `startFromArgs` | `executors = null` 入参；默认 `await loadPhotoLoopExecutors()`，失败给出中文错误 | 执行器由**代码**注入，不从请求体取 |
| 启动日志 + 文件头/`USAGE` | 打印已注册 kind 列表；文案改为「白名单注入」 | 之前写的是「CLI 不注册任何执行器」，已不成立 |

`import('./tools/session-serve.mjs')` 仍**零副作用**（`startFromArgs` 才惰性 `import` 执行器），`test/session-serve.test.mjs` 对导出集合的断言（`['USAGE','defaultRoot','parseArgs','startFromArgs']`）保持不变。

任务执行器（`tools/photo-loop-executors.mjs`）：

- `assertInputVersion(ctx)`：任务入队版本 ≠ 当前版本 → 抛 `stale-input`（claim 锁内还有一次复查，这是第二道）。
- `runStageTask()`：`failed` 与 `blocked` **都抛错**（任务只有 ok/failed，把「受阻」写成 ok 会让页面把「没跑成」看成「跑通了」）；错误 code 保留阶段原因（`model-missing` / `no-render-diagnose` / `export-gated`…）。
- 产物：export 用阶段给出的 `artifacts`（已带 sha256）；其它阶段登记 run 目录里的证据文件；全部转成**会话目录内相对路径**，由 `session-tasks.registerArtifact` 按任务 `inputVersion` 钉版本。
- 每次阶段结束刷新 `status.json`（页面与 SSE 都读它）。

---

## 9. 实测记录（全部本会话实跑）

### 9.1 定向单测

```bash
node --test test/photo-loop.test.mjs
# → # tests 47 / # pass 47 / # fail 0
```

覆盖（47 例）：五值状态机与优先级、机位判定（含 `photo-init` 默认值、纯 detail 集不算通过、GT 4 张 measured）、validate 结构码、diff 双门槛/防真空、导出前置逐条阻断、阶段顺序与退出码、固定命令集（含控制字符拒绝、真实 `node --check` 子进程）、指纹（内容/缺失/行尾）、复用（含**参数变化必须重跑**）、崩溃恢复（死 pid / 同 pid / 损坏 run / 已完成不改写）、真实 `photo-init`+`check-photos`（GT 4 张 → `assumed=4`、`complete:false`）、真实 `validate`（0E/0 结构码）、run.json 结构、纠正绑定（applied/rejected/unresolved）、`revise` 无渲染诊断 → blocked 且模型逐字节不变、导出前置不足零命令、脚手架失败不播种模型、执行器 stale-input/正常执行/失败抛错、路径解析、模块导入零副作用（空 cwd 下 import 两个模块不建文件）。

```bash
node --test test/session-serve.test.mjs
# → # tests 34 / # pass 34 / # fail 0   （CLI 改动未破坏既有契约）
```

### 9.2 真实 HTTP 端到端验收（真实 GT 清单 + 真实模型）

```bash
node tools/photo-loop-acceptance.mjs
# → PASS，22 条断言 0 失败，日志 out/photo-loop-validation/20261108T140923Z/
```

关键实测值（`summary.json` 逐条可查）：

| 断言 | 实测 |
|---|---|
| 上传 4 张 GT：首次 201/`duplicate:false`；同内容再传 200/`duplicate:true` 且文件数不变；同名不同内容 201 加 `-1` | ok |
| `photoCount=4`，每张带 64 位 sha256 | ok |
| 模型写入后 `modelVersion.n=1`、sha 64 位 | ok |
| 纠正：`expect.modelSha` 正确 → 201 `open`；同 key → 200 `duplicate`；旧 sha → 409 `version-conflict` 带 `expected`/`current` | ok |
| 任务入队只到 `queued`（`startedAt:null`、`done:false`），引用它的纠正此时显示 `queued` | ok |
| `photo-inspect` 真实跑 `photo-init`+`check-photos`，`pose.passed=true`、`measured=4` | ok |
| 产物登记后可按 id 下载（`x-artifact-stale:0`），`modelVersion.sha` = 任务入队版本 | ok |
| 任务 ok 但未返回纠正结果 → 纠正仍 `open`、`resolutions=0` | ok |
| `photo-revise`（无渲染诊断）→ **failed(`no-render-diagnose`)**，`artifacts=0`，模型逐字节不变，纠正仍 `open` | ok |
| 遗留 `running` run（死 pid 999999）在下一次阶段执行时 → `interrupted`，`error.message` 含「未完成」 | ok |
| `photo-validate`：0 error、6 码全 0 | ok |
| 缺 diff 证据时 `photo-export` → **failed(`export-gated`)**，`exports/` 空 | ok |
| `photo-diff`：**score 0.9262881600924492**、`gatePassed=true`、`nonDegraded=4`、`failedViews=0` | ok（与 `docs/photo-benchmark-implementation.md` 记录的既往值逐位一致） |
| 状态升级：`loopState=completed`，`validateRunId`/`diffRunId` 均绑定当前版本 | ok |
| `photo-export`：viewer 4,496,791 B + ldraw 4,992 B，均可下载且 `stale=false` | ok |
| 改模型后旧产物下载 **409 `artifact-stale`**；`allowStale=1` 200 且 `x-artifact-stale:1`；重算状态 `completed → pending-confirmation`、`exportGate.passed=false`；还原模型后回到 `completed` | ok |
| 重启：`modelN` 不归零、任务数与产物数不变、无幽灵 `queued` | ok |
| 重启：遗留 `running` 任务（旧 instance/死 pid）→ `interrupted` | ok |

验收全程用独立临时 root（`out/photo-loop-validation/<时间戳>/work/`），不碰真实 `work/`；`dist/viewer.html` 复制进该临时 root（服务端要求 `root/dist` 下有页面文件），CLI 侧仍用真实仓库根。

### 9.3 独立 CLI 实跑（不经 HTTP）

```bash
# 1) inspect --init（GT 照片 → photo-init 清单）
node tools/photo-loop.mjs cli1 inspect --init --work-root <tmp> --json
# → loopState pose-unknown / "4 张缺 roll（photo-init 默认 az=0 不算校准）"；exit 3

# 2) 换成带 roll 的人工清单后再 inspect → 复用/重算都判 measured
node tools/photo-loop.mjs cli1 inspect --work-root <tmp> --json
# → loopState pending-confirmation / "机位已标定（4/4 张 measured）"；exit 3

# 3) validate + diagnose（真实模型 v10）
node tools/photo-loop.mjs cli1 validate,diagnose --work-root <tmp> --json
# → validate ok（0 error、6 码全 0）；diagnose ok（no-render：modelMeanRelWidth 全 0，层厚处方不可执行）

# 4) export 被前置拦下
node tools/photo-loop.mjs cli1 export --work-root <tmp> --json    # exit 3，exports/ 为空

# 5) 渲染口径诊断（26.6s）
node tools/photo-loop.mjs rev diagnose --work-root <tmp> --render --json
# → renderMode true，prescriptions 4（正号 0 / 负号 4），orthoHoleCenter false

# 6) 真实修订：无备件 → 3 条 inventory-insufficient；配 3 件 3710/31 → 3 条 rejected-postvalidate
node tools/photo-loop.mjs rev revise --work-root <tmp> --json
# → status rejected changed=0（模型 git hash 与入参一致：逐字节未变）
node tools/photo-loop.mjs rev revise --work-root <tmp> --spare '[{"part":"3710","color":31,"qty":3}]' --corrections p070,p999 --json
# → status rejected changed=0；receipt p070=rejected（rejected-postvalidate：提交后 validate 仍有 1 个 error）；
#   unresolved p999（no-matching-action，保持 open）

# 7) scaffold 真实生成并执行（2.2s）
node tools/photo-loop.mjs sc scaffold --work-root <tmp> --json      # ok；会话模型**未**被写入
node tools/photo-loop.mjs sc scaffold --work-root <tmp> --adopt-scaffold --json
# → ok，但 exportGate.reasons 首条 = "当前模型是脚手架占位骨架（reconstruction=scaffold-placeholder）"
```

`real revision` 与 CLI 的 `--spare` 接线已实测（上表第 6 步）；`revise` 在 v10 上仍是 **0 净变更**（`rejected-postvalidate` 是正确的闸门行为，不是失败）。

---

## 10. 精确验收命令

```bash
# ── A. 定向单测（必需，~5s）
node --test test/photo-loop.test.mjs
node --test test/session-serve.test.mjs

# ── B. 真实 HTTP 端到端闭环（必需，~95s：含真实 diff 95231ms 量级与两次导出）
node tools/photo-loop-acceptance.mjs
#   产物：out/photo-loop-validation/<UTC 时间戳>/{summary.json,acceptance.log,server.log}
#   退出码 0 = 22 条断言全过

# ── B'. 只要链路骨架（跳过 115s 的 diff）
node tools/photo-loop-acceptance.mjs --skip-diff
#   注意：--skip-diff 时 export 会被 exportGate 拦下，summary 里如实记录「未导出」

# ── C. 真实导出含 booklet（需系统 Chrome/Edge 或 CHROMIUM_PATH，+20s）
node tools/photo-loop-acceptance.mjs --with-booklet --keep

# ── D. 独立 CLI 冒烟（不写真实 work/）
node tools/photo-loop.mjs --help                       # exit 0
node tools/photo-loop.mjs                              # exit 2（缺会话 id）

# ── E. 服务端默认执行器可见
node tools/session-serve.mjs --session smoke --port 0 --poll-ms 0   # 日志打印「已注册任务执行器 7 个：…」
```

**判定口径（不得只看 exit 0）**：
1. `acceptance/summary.json` 的 `ok===true` 且 `failures===0`，并逐条核对 `checks[].name` 与本文 §9.2 表；
2. `photo-diff` 的 `score ≥ 0.6` **且** `gatePassed===true` **且** `nonDegraded===4` **且** `failedViews===0`；
3. `photo-export` 的产物 `stale==='0'` 且下载字节 > 0；
4. 「版本绑定」一条必须同时看到 `blocked:409`、`allowed:200`、`header:"1"`、`loopStateAfterDrift:"pending-confirmation"`；
5. 未过前置时 `exports/` 必须为空（`--skip-diff` 情形尤其要看这条）。

---

## 11. 未做 / 已知边界（如实登记）

1. **viewer 未改（W6）**：`src/viewer/session.js:94` 的 `S.photos.join('\n')` 仍会显示 `[object Object]`；页面上的「上传→执行→刷新」闭环仍未接线。当前闭环的消费端是 CLI + HTTP API（验收脚本即其真实用法），**不能声称页面闭环可用**。
2. **`--calibrate` 的真机路径未做端到端**：单测用注入实现验证了「写回 roll → measured」；真实 `calibratePhoto` 扫描（az 0..345 × 5 el × 4 roll）在本机未跑完（单张超 5min 未返回，已中止）。所以**没有任何一次真实 `calibratePhoto → roll 写回` 的实跑证据**；GT 清单的 roll 是人工/历史标定值。
3. **`revise` 在真实 v10 上净收益仍为 0**：3 条 R1 全部 `rejected-postvalidate`（1E + 12W）。这是闸门生效，不是实现失败；本模块**不承诺**分数提升。
4. **R4 无真实阳性**：v10 的 `orthoHole.center.present === false`，R4 只有受控夹具证据（见 `docs/photo-revise-api.md` §7）。
5. **`booklet` 导出未在本轮验收里跑**：`--with-booklet` 分支已实现但本轮用默认（viewer+ldraw）跑通；booklet 需浏览器，既往记录 16–18s（`docs/photo-loop-acceptance-matrix.md` C2）。
6. **`status.json` v2 的 `diff.artifacts` 只是索引**：真正的版本钉死在 `state.json`/任务里；页面若要用 `status.json` 展示产物清单，应以 `/api/artifacts` 为准。
7. **未跑全量 `npm test`**（按任务约束由后续脚本统一执行）。本切片只跑了上面列出的两个测试文件。
8. **未提交**：四个新文件与一处最小改动全部停留在工作区（`??`），未 `git add`、未 commit、未 push。

---

## 12. 证据索引

| 证据 | 位置 |
|---|---|
| 验收 run（真实 diff + 真实导出，22/22） | `out/photo-loop-validation/20261108T140923Z/summary.json` |
| 验收服务日志 | 同目录 `server.log`、`acceptance.log` |
| 单测 | `node --test test/photo-loop.test.mjs`（47 例） |
| 会话服务回归 | `node --test test/session-serve.test.mjs`（34 例） |
| 阶段机实现 | `tools/photo-loop.mjs`（`COMMANDS`:139、`evaluatePose`:316、`evaluateValidate`:345、`evaluateDiff`:370、`deriveLoopState`:404、`runFixed`:186、`stageInspect`:667、`stageValidate`:832、`stageDiff`:910、`stageRevise`:964、`stageExport`:1095、`summarizeSession`:1369） |
| 执行器实现 | `tools/photo-loop-executors.mjs`（`loadCatalog`:34、`assertInputVersion`:54、`runStageTask`:120） |
| 服务端接线 | `tools/session-serve.mjs`（`--no-executors` 在 `parseArgs`、`loadPhotoLoopExecutors`、`startFromArgs` 注入） |
| 契约文档（未改） | `docs/photo-session-api.md`、`docs/photo-revise-api.md`、`docs/development-photo-loop-plan.md` |
