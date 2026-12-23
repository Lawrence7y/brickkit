# 真实失败 Trace 脱敏排查复盘

> **数据口径与诚实声明**
> - 本文包含 **1 个历史真实模型产物的确定性门禁回放复盘**（历史模型几何产物未重跑收费推理，回放只跑本地门禁）和 **2 个在离线 Eval 中复现并已修复的工程链路/安全失败**，另附**线上真实 API 401/402 失败 Trace**与**线上模型 Live Eval 冒烟实测**。
> - 所有 `request_id`、分步 `latency_ms`、Token 用量与门禁分数均来自真实运行；未记录的字段写 `null`，不回填编造。
> - **最新状态（2026-12-23，用户已确认执行计划 A/B）**：核心代码修复已完成并通过回归；同卷离线 Eval 从改前 `63/80`（78.75%）提升到 `80/80`（100%，`+21.25 pp`，17 转绿、0 退化）。首轮未校准口径为 `61/80`（76.25%，19 失败），下文保留改前证据并单独解释 3 条用例的口径校准，绝不用修改口径掩盖对比。
> - 原始照片文件名、外部本机路径、API Key、内部 IP/端口与网关本地令牌均不写入本文。

## 0. Trace 记录与脱敏机制

仓库原有链路主要依赖各工具返回的 JSON 报告，缺少统一的 `request_id` 与跨步骤 `latency_ms` 追踪。本轮在不改核心代码的前提下补充了独立 Trace 层：

- 模块：`eval/trace.mjs`（零第三方依赖，Node 22 ESM）。
- 字段：`trace_version`、`request_id`（UUID）、`started_at`、`total_latency_ms`、`model`、`steps[]`（`name` / `start_offset_ms` / `latency_ms` / `status` / `input_summary` / `output_summary` / `tool_summary` / `error`）、`unfinished_steps[]`（Trace 结束仍未完成的挂起步骤）、`token_usage`、`redaction`。
- 落盘工具：`writeSafeJson` / `writeSafeJsonl` 在写盘前先执行 `assertTraceSafe`，一旦检测到未脱敏的密钥、邮箱、电话、IP、内网域名或外部绝对路径直接抛错，不写文件。
- 脱敏规则（`redactString` / `redactValue`）：
  - 自动收集环境变量名含 `KEY/TOKEN/SECRET/PASSWORD/CREDENTIAL` 且长度 ≥ 8 的值做精确替换，同时识别 `Bearer ...`、`sk-...`、JWT；
  - 凭证类键名（`apiKey`、`authorization`、`access_token`、`cookie`、`password` 等）整值替换；统计类键名（如 `token_usage`、`maxTokens`）不误杀；
  - 替换邮箱、手机号/座机、IPv4、内网域名、本机绝对路径（仓库内路径替换为 `<WORKSPACE>`）、微信导出图片文件名；
  - 图片 base64 / data URI 整段省略；长字符串与深嵌套对象做有界摘要。
- 局限与兜底：正则脱敏无法保证识别任意自由文本里的所有自然人身份线索，因此 Trace 默认只写**结构摘要和计数**，不落原始图片、完整对话或完整文件正文；提交到仓库的文档片段还要经过人工核对与 `assertTraceSafe` 二次校验。
- 自检结果：`node eval/run_eval.mjs --self-test` 8 项全部通过，覆盖凭证/PII 脱敏、未脱敏拦截、仅对 `retryable` 错误重试、并发池上限、`--compare` 修复/退化识别与 JSON/Markdown 落盘。开发自测过程中该守卫还真实拦截了两次工具自身问题（UUID 中 11 位连续数字被手机号规则误报、含 `TokenUsage` 的说明字段被误判为凭证），修复后才放行。

### 首轮未校准离线基线（修复前历史快照）

- 运行窗口：`2026-12-23T11:59:00.002Z` ~ `2026-12-23T11:59:05.066Z`（约 5.06 秒）
- 环境：`main@0212f920710d`（工作区存在本轮新增文件与仓库原有未提交改动）、Node `v22.22.2`、Windows x64
- 命令：`node eval/run_eval.mjs --mode offline --label offline-baseline --json out/eval/offline-baseline.json --md out/eval/offline-baseline.md`
- 结果：**80 条离线用例执行，61 通过 / 19 失败，通过率 `76.25%`**；另有 **15 条线上自然语言用例（`mode: "live"`）按模式排除，未发起任何收费 API 调用**。
- 稳定性复跑：紧接着执行 `offline-baseline-rerun --compare out/eval/offline-baseline.json`，两次通过率差 **0 pp**，`regressions=0`、`improvements=0`，19 条失败逐条复现。
> 口径校准说明：首轮报告的 19 条失败中，`MCP_-089`（嵌套 confidence/max 与额外字段）和 `MCP_-090`（insertFrom 长度）在仓库既有契约中本应由工具 handler 返回具名业务错误（`isError=true`，而非 JSON-RPC `-32602`），实测改前代码已安全拒绝，因此这两条属于评测期望过严；另外 `PROM-062`（缺 confidence）为兼容现有单测里不带 confidence 的 v2 夹具，改为显式 `strictObservations: true` 档位验证。
> 因此用**修订后的同一套 95 条用例**在**尚未修改的核心代码**上重跑改前基线，结果为 `63/80`（78.75%）/ 17 失败（保存于本机 `out/eval/before-fix-calibrated.json`），与修复后报告做严格同卷对比。

- 首轮修改前的本地相关单测基线：`node --test test/vlm-live-adapter.test.mjs test/vlm-observation-schema.test.mjs test/vlm-propose-parts.test.mjs test/mcp-vlm-playbook-and-prompts.test.mjs` **38/38 通过**。说明下面暴露的是现有测试未覆盖的契约盲区，不是测试夹具已经坏了。

---

## 案例一：真实模型产物“看起来分数高、静态校验 ok”，但结构散架、底视手性反了且 94% 零件标为已确认

### 1. 现象与素材来源

- 历史模型产物：`out/bench-tiers/DeepSeekv4.1flash/spaceship.brick.json`（50 件积木，文件修改时间 `2026-11-18`；模型标签来自产物所在目录，简称“历史 50 件小飞船”）。
- **避免混淆**：
  - 它不是 `docs/model-tier-standard.md` §5.2 中那份 95 件 `round8/regen` 黄灰小飞船（`joint 0.6939`）；
  - 也不是 README 模型分级表里灯笼 Part-only `0.3282` 的灯笼产物。
- 历史报告对照：本机留存的 `audit-run/tier-eval/deepseek-v4.1-flash/report.json`（`generatedAt: 2026-11-18T12:52:19.694Z`）记录当时 `overall.score = 0.3550`、`structuralGate.passed = false`。在 **2026-12-23 当前代码与掩膜逻辑**下对同一份历史模型产物重新跑确定性门禁，得到 `overall.score = 0.6272`、`structuralGate.passed = false`。两次模型输入产物没变，分数差异来自后续评分/掩膜代码演进，不能混作同一次推理或同一次评分口径。
- 原始照片：本机留存的对应 6 视角实拍照片（`front_0`、`right_90`、`back_180`、`left_270`、`top_88`、`bottom_88`）。原始文件名与所在外部目录已脱敏，不在本文列出。
- 历史推理 Token 用量：**未记录**（`token_usage: null`）。本次回放只运行本地确定性校验，不调用模型 API。

### 2. 复现方式

```bash
# 只需把 PHOTO_DIR 换成本机六视角原图所在目录；不会发起模型 API 调用
PHOTO_DIR="<本地照片目录>" node --input-type=module -e "import('./eval/replay_trace.mjs').then(m=>m.replayModelTrace({modelPath:'out/bench-tiers/DeepSeekv4.1flash/spaceship.brick.json',photosPath:'out/photo-fidelity/baseline-local/photos.verified.json',photoDir:process.env.PHOTO_DIR,modelLabel:'deepseek-v4.1-flash-historical-spaceship',outPath:'out/eval/postmortem-real-model-trace.json'})).then(r=>console.log(r.request_id,r.total_latency_ms))"

# 或直接 CLI 参数形式（三个路径参数都必须给全）：
# node eval/replay_trace.mjs --model <model.brick.json> --photos <photos.json> --dir <照片目录> --model-label <标签> --out out/eval/replay-trace.json
```

### 3. 脱敏分步 Trace 时间线

- `request_id`: `eadf1bb4-217e-4150-8a04-c367160ca742`
- `started_at`: `2026-12-23T11:58:13.553Z`
- `total_latency_ms`: `19268.556`
- `token_usage`: `null`（历史推理用量未留存；本次为本地门禁回放）
- 说明：表中 `执行状态 = ok` 仅表示函数未抛异常，不代表业务门禁通过。

| 相对起点 offset (ms) | 步骤 | latency_ms | 执行状态 | 脱敏后关键结果摘要 |
| ---: | --- | ---: | --- | --- |
| 1.532 | `load_inputs` | 63.632 | ok | 载入 50 个零件、6 个视角（ID 如上） |
| 69.349 | `model_validate`（`seamAudit+motionAudit`） | 49.788 | ok | `ok: true`、`errorCount: 0`；但 `seam-disconnected: 17`、`vertical-through-seam: 2`、告警还含 `scattered-parts`，`hardRulesAllClean: false` |
| 120.869 | `diff_run_joint_cpu` | 11,045.704 | ok | `overallScore: 0.6272`（单看均值过 0.6 线），`structuralGatePassed: false`、`dualGatePassed: false` |
| 11171.029 | `evidence_and_status_crosscheck` | 0.241 | ok | 零件状态分布 `{confirmed: 47, uncertain: 3}`；有 **10 个 `confirmed` 零件引用了失败视角**作为证据 |
| 11172.440 | `convert_diagnose_noRender` | 8,094.904 | ok | 模型跨度 `12×18×14` 对反解目标 `11×19×14`（宽×深×高片）；`hasDetachedCantilevers=true`、`hasVerticalThroughSeams=true`、`detachedPairsCount=17`、`freeStudsTotal=450` |

脱敏 Trace 关键片段（摘自 `out/eval/postmortem-real-model-trace.json`）：

```json
{
  "request_id": "eadf1bb4-217e-4150-8a04-c367160ca742",
  "model": "no-live-model (deterministic replay)",
  "total_latency_ms": 19268.556,
  "token_usage": null,
  "output_summary": {
    "verdict": "replay-rejected-by-gates",
    "hardRulesAllClean": false,
    "dualGatePassed": false,
    "partCount": 50
  },
  "redaction": { "applied": true, "secrets_omitted": true, "image_payloads_omitted": true }
}
```

### 4. 逐层定位根因

#### A. 模型推理层：绕开扣合原语直接手写坐标，且置信状态与证据严重失配

1. **全部 50/50 个零件都写了显式 `at` 坐标，`snap` / `on` 连接声明为 0 个**（`parts[*].at` 存在，`parts[*].snap || parts[*].on` 为 0）。这直接绕开了 `AGENTS.md` 红线 2 要求的 `builder.add(..., { on, stud })` / `snap_compute` 自动扣合机制，也绕开了 `interlockedCross` 等穿芯咬合原语。
2. 产物只有 `confirmed`（47）和 `uncertain`（3），`inferred` 为 0；其中 **10 个标为 `confirmed` 的零件把 `front_0` / `back_180` / `bottom_88` 这三个后来被结构门禁否决的视角列为 `evidence`**。这违反了 `AGENTS.md` 对“拿不准写 `uncertain`、看不到写 `inferred`”的约定，属于典型的模型**过度自信标注（over-confident provenance）**。
3. 底视颜色很像但手性/朝向偏了：底视 `colorSim = 0.9525`（颜色高度相似），但 `chiralMismatch: true`——实拍对称度 `photoSymmetry = 0.8548`，渲染对称度只有 `renderSymmetry = 0.3627`。左右侧视 `score` 分别达到 `0.8250` 和 `0.8423`，把整体均分拉高到 `0.6272`。
4. 端面/顶部结构缺失：正视 `silhouetteIoU = 0.447`（< 0.54）、`peripheralIoU = 0.3078`（< 0.42）；背视 `silhouetteIoU = 0.4964`、`peripheralIoU = 0.3615`。`convert_diagnose` 顶部带 `yPlates [11.2, 14]` 的实拍平均相对宽度为 `0.703`，模型平均相对宽度为 **`0`**（`thicknessMismatch = 0.703`，缺“黑”色件），即最上部一带实拍有结构而模型基本空缺。
5. 连接关系物理不可行：`seam-disconnected = 17` 组局部接缝互不可达（只能靠远端绕行），`vertical-through-seam = 2` 条共面通缝，`detachedPairsCount = 17`，悬空未利用凸点 `freeStudsTotal = 450`。实物拼装时会散架，但几何包围盒没有硬碰撞重叠，所以静态硬错误为 0。

#### B. 评测/门禁消费层：单看 `validate.ok` 或 `diff` 均分会出现“假绿”

- `src/mcp/server.js:1184-1196` 的 `model_validate` 直接返回 `validate(...)` 结果；`validate` 的 `ok` 只代表 `errors` 为空，结构审计问题放在 `warnings` 中（本次 0 error、却有 `seam-disconnected` / `vertical-through-seam` 告警）。
- `diff` 的双门槛在 `cli/brickkit.mjs:1122-1123` 实现为 `overall.score >= 0.6 && structuralGate.passed === true`。本例双门槛判定 `false`，但若上游只取 `overall.score = 0.6272 ≥ 0.6` 或只看左右侧视高分，就会误判通过。
- `top_88` 掩膜降级为 `subject-flood-marginal`，得分仅 `0.2854`，按当前口径以 `0.3` 权重计入均值。`structuralGate` 只审非降级视角（设计本意是避免椭圆保底掩膜误伤，见 `cli/brickkit.mjs:1124-1132` 与 `buildDegradedAudit`），因此顶视真实匹配缺失被降权豁免；不加 `--strict-degraded` 时调用方必须显式看 `degradedAudit.hasCriticalDegraded`。

### 5. 修复方案与当前状态

**状态说明**：本次核心代码修复（计划 A）针对 VLM adapter、MCP 协议/路径与 Prompt 模板缺陷；案例一属于**历史模型产物的几何与置信标注问题**，本次没有重跑收费 Agent 重新搭建模型，因此其几何分数仍为上述历史复评值，不能宣称“已把几何修到通过”。流程门禁与代码加固建议如下（其中可选的 `failOnStructuralWarning` 开关本次未加，保持最小改动）：

1. **不改代码、立即可用的门禁命令（流程侧止血）**
   - 任何模型产物交付前同时检查 `validate` 的 `errors` **与 6 个结构审计 code 计数为 0**（`seam-disconnected`、`vertical-through-seam`、`cantilever-single-stud`、`stud-intrusion`、`hinge-overconstrained`、`mech-collision`），不得只看 `ok`。
   - `diff` 必须看 `overall.score >= 0.6` **且** `structuralGate.passed === true`，并在顶/底关键视角掩膜存疑时加 `--strict-degraded`：
     ```bash
     node cli/brickkit.mjs validate <model.brick.json> --photos <photos.json> --seam-audit --motion-audit --pretty
     node cli/brickkit.mjs diff <model.brick.json> --photos <photos.json> --dir <照片目录> --mode joint --strict-degraded --out-dir out/postmortem-recheck --pretty
     node cli/brickkit.mjs convert-diagnose <model.brick.json> --photos <photos.json> --dir <照片目录> --no-render
     ```
2. **重建策略修复（下一次经确认后做真实 Agent 重跑）**
   - 先用 `scaffold` 生成基线骨架，改用 `b.interlockedCross(...)` 或跨缝长板（诊断建议的 `3710` / `3020` / `3010`）锁住 `y=[1..10]` 通缝；坐标通过 `snap` / `on` 生成，不再手写 50 个 `at`。
   - 底视手性偏置先用 `orthoQuad` / `diagonalQuad` 对称模板或镜像校正，而非按单侧轮廓平移臂部。
   - 顶部带补齐黑色座舱/脊部结构前必须先修 `top_88` 的主体框或外部掩膜，让顶视脱离 `subject-flood-marginal`；证据不足的部分标 `inferred`/`uncertain`，补拍或调用 `grill_scan` 询问用户，禁止标 `confirmed`。
   - 修复验收标准：同一历史照片清单下，6 个结构 code 全 0、无降级豁免（或显式记录非关键降级）、`structuralGate.passed === true`、`overall.score >= 0.6`，且 `confirmed` 零件不再引用失败视角。
3. **可选代码加固（小改动、默认向后兼容）**
   - 给 MCP `model_validate` 增加可选参数 `failOnStructuralWarning: boolean`（默认 `false` 不改变旧调用方），开启时把上述 6 个结构 code 非零写入 `errors` 或顶层 `hardRulesAllClean: false`。
   - 在工作流门禁汇总里固定输出 `naiveMeanGateWouldPass` 与 `dualGatePassed` 两列，防止下游 Agent 只看总分。

---

## 案例二：VLM HTTP adapter 在“响应头先到、响应体挂起”时超时完全失效

### 1. 现象

配置 `timeoutMs: 60` 时，只要上游在 60ms 内返回了 HTTP 响应头，随后 body 流一直不结束，adapter 就不会按 60ms 超时返回，而是一直挂在读取 body 的阶段。本次 Eval 在真实本机 loopback HTTP 服务上复现了两种情形：

- `TOOL-080-loopback-200-body-stall-timeout`：HTTP 200 + `Content-Type: application/json`，响应头立即发出，JSON body 永不结束；
- `TOOL-081-loopback-503-body-stall-timeout`：HTTP 503，响应头立即发出，错误文本 body 永不结束。

两者都在 `harnessTimeoutMs = 450`（Eval 外层看护超时）才被评测脚本截停，返回的是 harness 兜底结果而不是 adapter 承诺的 `adapter-error`。测试只连接本机回环，零外部 API 调用、零费用。

### 2. 脱敏 Trace 时间线

**用例 A（HTTP 200 body 挂起）**

- 用例 ID：`TOOL-080-loopback-200-body-stall-timeout`
- `request_id`: `92e673ce-43d0-4aa5-a298-7f2651bb8fa2`
- `started_at`: `2026-12-23T11:59:02.028Z`，`total_latency_ms`: `492.809`
- 配置：`adapter.timeoutMs = 60ms`，外层看护 `450ms`

| 相对 offset (ms) | 步骤 / span | latency_ms / 开放时长 | 状态 | 含义 |
| ---: | --- | ---: | --- | --- |
| 20.745 | `http_vlm_run` | 468.078 ms | ok（看护兜底返回） | 调用 `runLiveVlm` + `createHttpVlmAdapter` |
| 20.834 | `http_response_headers` | 19.712 ms | ok | 约 19.7ms 收到 HTTP 200 响应头 |
| 35.443 | `local_server_request_received` | 0 ms（事件） | ok | 本机服务收到 POST，请求体约 2049 字节 |
| 40.637（开始） | `http_response_json`（见 `unfinished_steps`） | Trace 结束时已开放 **452.297ms** | `unfinished_at_trace_end` | body JSON 读取一直没有完成 |
| 489.870 | `deterministic_assertions` | 1.309 ms | `assertion_failed` | 实际 `status = "harness-timeout"`，期望 `"adapter-error"` / `verdict.reason = "timeout"` |

**用例 B（HTTP 503 body 挂起）**

- 用例 ID：`TOOL-081-loopback-503-body-stall-timeout`
- `request_id`: `bf37ee46-1cf6-45c4-817b-5b47058675f3`，`total_latency_ms`: `464.695`
- `http_response_headers` 在相对 `2.995ms` 开始、耗时 `7.345ms` 返回 `status: 503`；随后 `http_response_text`（offset `10.370ms`）一直处于 `unfinished_at_trace_end`（开放 **454.341ms**）；外层 `http_vlm_run` 到 `457.978ms` 才由看护超时返回，`httpStatus` 字段丢失（`undefined`）。

脱敏断言证据：

```json
[
  { "path": "status", "op": "eq", "expected": "adapter-error", "actual": "harness-timeout" },
  { "path": "verdict.reason", "op": "eq", "expected": "timeout" },
  { "path": "_harness.harnessTimeout", "op": "eq", "expected": false, "actual": true }
]
```

### 3. 根因定位（精确到代码行）

位置：`src/core/convert/vlm/live-adapter.js`

1. `413-426` 行：`Promise.race` 只包了 `fetchImpl(url, ...)` 返回的 Promise，并且 `finally` 里立刻 `clearTimeout(timerId)`。`fetch` 规范下 Promise 在**收到响应头**时就会 resolve，因此 60ms 定时器在收到响应头的瞬间就撤销了。
2. `437` 行：非 2xx 分支单独执行 `await response.text()` 读取错误正文，**没有剩余时间预算、没有超时 race**。因此 503 响应头到达后错误 body 挂起，请求永久卡住，调用方连已经明确知道的 `httpStatus: 503` 都拿不到。
3. `448` 行与 `326-329` 行：2xx 分支调用 `readResponseJson(response)`（内部 `response.json()` 或 `response.text()`），同样位于定时器撤销之后，导致 200 慢流/半截 JSON 可以无限挂起连接和内存。
4. 对照证据：同一轮 Eval 中的 `TOOL-077-pre-header-timeout-works`（`adapter.timeoutMs: 40`，响应头延迟 220ms）**通过**，说明 `timeoutMs` 对“响应头之前”的超时是有效的，问题精确出在响应头之后。

### 4. 影响面

- **线上 Agent 卡死与配额泄露**：VLM 上游或反向代理若在发送 header 后流式正文卡住，BrickKit 的 `timeoutMs` 形同虚设，调用线程/任务永久悬挂；用户看到的外部表现就是“模型一直没反应”。
- **错误码失真**：503 已经明确失败，却因读取错误正文挂起而无法返回标准 `http-status` 结果，下游重试/降级策略拿不到状态码。
- **重试放大风险**：如果外层调用方自己加超时并盲目重试，旧请求连接未被取消，可能重复消耗上游推理配额（超时请求是否已在服务端计费取决于厂商）。修复必须同时触发 `AbortController.abort()` 主动断开连接。

### 5. 修复方案与落地结果（已完成代码修复）

修改范围仅限 `src/core/convert/vlm/live-adapter.js`（`createHttpVlmAdapter` 内部），不改接口签名：

1. 将整个请求生命周期——`fetch` 拿响应头、非 2xx 的 `response.text()`、2xx 的 `readResponseJson(response)`——包进**同一个总 deadline 计时器**（或按已耗时动态计算剩余 `remainingMs` 的串联 race），在所有路径的 `finally` 里统一 `clearTimeout`。`AbortController` 信号传给 fetch，超时触发时 `controller.abort()` 中断底层 body 流。
2. 非 2xx 状态码在 header 到达时已经确定失败：错误 body 读取也受剩余 deadline 约束；如果错误 body 在 deadline 内仍未读完，返回 `adapterError('http-status', ..., { httpStatus, protocol, model, bodyExcerpt: '' })`，保留 `httpStatus` 并正常 fail-closed（对应 `TOOL-081` 断言）。
3. 2xx 在 deadline 内未完成 body 读取：返回 `adapterError('timeout', ...)`（保留已知 `httpStatus: 200`），对应 `TOOL-080` 断言。
4. 顺带将 `payload.usage` 规范化后挂到返回结果的 `response.usage`（只增字段不删字段），缓解当前 adapter 丢弃 Token usage、只能靠外层 wrapper 记录用量的问题。

复现单跑命令（当前未修时应失败并退出 1）：

```bash
node eval/run_eval.mjs --mode offline --case TOOL-080-loopback-200-body-stall-timeout,TOOL-081-loopback-503-body-stall-timeout --label timeout-stall-check
```

---

## 案例三：MCP 工作区路径守卫被目录 junction 绕过，越界读取工作区外模型文件

### 1. 现象

`createMcpServer({ rootDir: <临时工作区> })` 宣称通过 `resolveFile` 限制文件访问只能在工作区/临时目录内进行。测试中在临时工作区 `rootDir` 内创建了一个目录 junction（Windows 无需管理员权限的目录联接）指向工作区**之外**的 `examples/` 目录，再调用只读工具 `model_validate` 读取 `${WORKSPACE}/escape_examples/cottage.brick.json`：

- 实际：`isError = false`、`structuredContent.ok = true`，工具成功读取并校验了 `rootDir` 之外的模型文件；
- 期望：拒绝访问（返回 JSON-RPC `-32602` 或 `isError = true` / `ok = false`，并给出路径越界提示）。

**安全测试说明**：
- 全程只读取仓库公开测试模型 `cottage.brick.json`，未读取任何个人隐私或凭证文件；
- 目标目录位于系统临时目录之外，因此这次越界**不能归因于 `SAFE_ROOTS` 包含 `os.tmpdir()`**；
- 测试结束后临时工作区与 junction 已清理；
- 同一 `resolveFile` 也被多个写路径（如 `outPath`）调用，写路径存在同类越界风险，但本次仅实测了读取，未做越界写入测试。

### 2. 脱敏 Trace 时间线

- 用例 ID：`MCP_-093-junction-escapes-workspace-root`
- `request_id`: `a6a37c86-88fa-40f6-ba16-2cbdb6b673f3`
- `started_at`: `2026-12-23T11:59:03.363Z`，`total_latency_ms`: `107.517`

| 相对 offset (ms) | 步骤 | latency_ms | 执行状态 | 脱敏后结果摘要 |
| ---: | --- | ---: | --- | --- |
| 0 – 66.459 | 创建临时工作区、初始化 MCP 目录与目录联接 | 约 66.5 ms（由相邻时间点差值得出，未单独建子 span） | — | 临时 `catalog` 指向仓库公开目录以启动 MCP；`escape_examples` 指向 `rootDir` 外的公开 `examples/` |
| 66.459 | `mcp_tools/call`（`model_validate`） | 34.114 ms | ok（工具成功执行，业务越界） | 返回 `structuredContent.ok: true`、模型零件统计等，`isError: false` |
| 106.278 | `deterministic_assertions` | 0.031 ms | `assertion_failed` | `isError` 实际 `false`（期望非 `false`）；`data.ok` 实际 `true`（期望非 `true`） |

### 3. 根因定位

位置：`src/mcp/server.js:104-123`

```js
const ROOT = path.resolve(rootDir);
const SAFE_ROOTS = [ROOT, path.resolve(os.tmpdir()), ...allowedRoots];
const isWithin = (base, target) => { const rel = path.relative(base, target); ... };
const resolveFile = (p) => {
  const abs = path.isAbsolute(p) ? path.resolve(p) : path.resolve(ROOT, p);
  if (!SAFE_ROOTS.some((base) => isWithin(base, abs))) throw new Error('路径越界...');
  return abs;
};
```

- `path.resolve` 与 `path.relative` 只做**字符串/词法归一化**，不解析文件系统上的 symlink / junction / reparse point。
- `escape_examples/cottage.brick.json` 的词法绝对路径以临时 `rootDir` 开头，`isWithin(ROOT, abs)` 返回 `true`，于是放行；随后 `fs.readFileSync` 操作系统层面沿 junction 读到了 `rootDir` 外的真实文件。
- 仓库在其他模块里已有真实路径边界先例（例如照片路径安全模块与 holdout 路径检查会防 symlink/junction 逃逸），MCP `resolveFile` 没有复用同一强度的 canonical realpath 校验。
- 次要攻击面扩大：`SAFE_ROOTS` 默认包含整个系统 `os.tmpdir()`（`src/mcp/server.js:105`），多用户/多进程共享同一系统临时目录时，任何放在公共 temp 下的文件都在默认白名单内。此项是否收紧属于兼容性决策，与本次 junction 词法绕过分开处理。

### 4. 修复方案与落地结果（已完成代码修复）

1. **最小 P0 修复（保持 `SAFE_ROOTS` 现状不变）**：
   - 初始化时预计算 `CANONICAL_SAFE_ROOTS = SAFE_ROOTS.map((p) => fs.realpathSync(p))`（对不存在的自定义 `allowedRoots` 做明确报错或跳过，不能静默回退成词法路径）。
   - `resolveFile` 对**已存在的读路径**使用 `fs.realpathSync(abs)` 得到真实目标路径，再检查是否落在 `CANONICAL_SAFE_ROOTS` 内；对**尚不存在的输出路径**沿父目录向上找到最近已存在祖先，计算其 `realpath`，再拼接剩余相对段并验证最终规范化路径仍在允许根内，同时检查拼接段不含逃逸。
   - 所有拒绝错误继续包含稳定的“路径越界”字样，保持现有测试与上层错误码匹配习惯（`test/edit-and-mcp.test.mjs` 中的路径越界断言依赖该提示）。
   - 先验证 `catalog` 这类仓库自带正常 symlink 不会误伤：只要真实目标仍在 `CANONICAL_SAFE_ROOTS` 内就允许，指向外部才拒绝。
2. **回归验证**：
   - 单跑 junction 用例：`node eval/run_eval.mjs --mode offline --case MCP_-093-junction-escapes-workspace-root`
   - 跑仓库已有路径越界测试：`node --test --test-name-pattern="越界|traversal|路径" test/edit-and-mcp.test.mjs`

---

## 其余 16 条离线失败的归因汇总（共 19 条失败 = 上述案例二的 2 条 + 案例三的 1 条 + 下表 16 条）

| 失败簇 | 数量 | 涉及用例 | 代码位置与真实表现 | 预期内/根因判断 |
| --- | ---: | --- | --- | --- |
| 线上 VLM 硬契约“提示禁止、adapter 放行” | 5 | `PROM-060` ~ `PROM-064`（未知照片 evidence、缺 evidence、缺 confidence、`confidence=1.7`、含三维 `at` 坐标） | `live-adapter.js:129-136` 的 `DEFAULT_SYSTEM_PROMPT` 明确声明这些是“违反即不可用”的硬禁令，但 `468` 行只检查宽松版 `validateObservationSet(...).ok`；实测全部返回 `status: "complete"`、`verdict.ok: true`（未知 evidence 仅产生 warning） | **真实契约缺口**。注意 `test/vlm-observation-schema.test.mjs` 明确要求底层 schema 对未知 evidence 只告警以保持旧契约，因此修复应加在**线上 adapter 严格层**，不能粗暴改全局 schema 默认值 |
| JSON 提取被前后散文里的花括号干扰 | 2 | `FORM-034-trailing-prose-with-braces`、`FORM-035-leading-prose-with-braces` | `live-adapter.js:305-314` 注释承诺“容忍前后寒暄”，但兜底切片直接用 `indexOf('{')` 到 `lastIndexOf('}')`；散文里只要含 `{x}` 或 `{模板}` 就把范围撑坏，返回 `adapter-error/invalid-json` | **真实解析缺陷**。建议扫描括号配对且跳过字符串字面量内部 `{}` 的候选片段，对每个平衡片段尝试 `JSON.parse`：恰好解析出 1 个对象则采用，解析出 ≥2 个不同对象则判歧义失败（可同时保住 `FORM-036` 的多对象拒绝用例） |
| 纯空白助手文本归类为 `invalid-json` 而非 `empty-completion` | 1 | `EMPT-016-whitespace-assistant-text` | `live-adapter.js:290-291` 对字符串只做 `content || null`，空白字符串为真值被当成非空文本，随后 JSON 提取失败 | **轻微错误码粒度问题**（fail-closed 行为本身正确，均为 `adapter-error`、`verdict.ok:false`） |
| Prompt 模板参数可被换行/反引号/NUL 注入 | 2 | `PROM-065-prompt-arg-backtick-newline-breakout`、`PROM-066-prompt-arg-nul-control-char` | `src/mcp/prompts.js:81-98` 仅 `String(val).trim()`；`photosDir` 直接拼进反引号 Markdown，`modelName` 拼进正文。含反引号+换行的参数原文进入生成提示词；含 `\u0000` 的参数也未拒绝 | **真实模板边界问题**。建议 prompt 参数仅接受字符串、拒绝 NUL 控制符，路径统一用 `JSON.stringify` 或转义反引号/换行后插入 |
| MCP Schema 校验器只检查浅层 type/enum | 3 | `MCP_-088`（`rect` 声明 `type:['array','string','object']`，传数字 `42` 未在入口 `-32602` 拒绝）、`MCP_-089`（嵌套 `confidence:2` 超 max、`extra` 字段未拒）、`MCP_-090`（`insertFrom` 声明 `minItems:3,maxItems:3`，长度 1 未在 schema 层拒） | `src/mcp/server.js:71-100` 的 `validateSchemaArgs` 对 `def.type` 为数组的情况直接跳过类型判断，且不递归处理 `minimum/maximum/minItems/maxItems/items/additionalProperties`。后续 handler 或读文件环节才报错，返回的是普通 tool error 而不是协议参数错误 | **真实协议/schema 层缺口**（后两道工具内部虽拒绝了危险值，未造成写盘，但入口 schema 声明未兑现） |
| Prompt 参数非字符串未按协议拒绝 | 1 | `MCP_-091-prompt-arg-non-string-number`（`modelName: 123`） | `prompts/get` → `getMcpPrompt` 隐式 `String(123)` 转成字符串提示词并返回 `200` 成功结果；MCP `prompts/get` 参数值按规范应为字符串 | **真实类型边界缺口** |
| JSON-RPC notification 仍返回响应（含 stdio 无 `id` 的伪响应帧） | 2 | `MCP_-092-jsonrpc-tools-list-notification`、`MCP_-095-stdio-notification-no-wire-response` | `src/mcp/server.js:2180` `handleMessage` 计算了 `isNotification`，但 `tools/list` / `tools/call` / `resources` / `prompts` 分支直接 `return { jsonrpc:'2.0', id, result }`；`startStdio` 的 `writeResponse` 只挡 `null`，于是把对象序列化成**没有 `id` 字段**的 JSON 发回客户端 | **真实 JSON-RPC 2.0 协议违规**。最小修法是在 `handleMessage` 各成功/错误返回处统一 `return isNotification ? null : response`（`writeResponse` 已经支持跳过 `null`） |

> 上表把 19 条失败按簇合并展示；其中案例三已覆盖 `MCP_-093`，案例二覆盖 `TOOL-080/081`。所有失败都可以在 `out/eval/offline-baseline.md` 与 `out/eval/offline-baseline.json` 中逐条查到断言明细和 Trace。

---

## 计划 A 修复实施与前后对比实测（已完成，用户已确认）

### 实际修改文件

| 文件 | 已落地改动 |
| --- | --- |
| `src/core/convert/vlm/live-adapter.js` | 单一总超时定时器覆盖 fetch 响应头 + 2xx `response.json()` + 非 2xx `response.text()` 全程，超时触发 `AbortController.abort()`；非 2xx 正文卡住仍保留 `httpStatus` 并返回 `http-status`；`extractVlmJson` 改为扫描跳过字符串内容的顶层平衡大括号、仅接受唯一合法对象（`{x}` 散文不误伤，≥2 个 JSON 对象判歧义拒绝）；新增 `strictObservations` 配置与线上严格校验（默认拒绝未知 evidence、缺/空 evidence、越界 confidence、模型输出 `at` 等坐标字段，兼容旧夹具缺省 confidence；开启 `strictObservations: true` 后强制 confidence 必填）；响应元信息透传 `payload.usage` |
| `src/mcp/server.js` | `validateSchemaArgs` 支持 `type` 数组联合类型校验（遵守仓库“类型走 -32602、业务值走工具具名错误码”约定，不破坏 `choice-*-invalid` 契约）；`resolveFile` 增加 `fs.realpathSync.native` 与最近已存在祖先真实路径解析（阻止 symlink/junction 越界，兼容不存在的输出文件父目录）；`handleMessage` 所有响应经 `reply()` 包装，JSON-RPC notification 一律返回 `null`，stdio 不再发出无 id 的伪响应帧 |
| `src/mcp/prompts.js` | Prompt 参数非字符串抛 `-32602`（符合 MCP string 契约）；拒绝 `\u0000` NUL 控制字符；对插入 Markdown 代码段/正文的参数转义反引号与换行，阻止闭合代码段或另起指令行 |
| `eval/targets.mjs`、`eval/cases.jsonl` | 支持 `strictObservations` 透传；校准上述 3 条用例口径（改前同卷重跑基线 `before-fix-calibrated.json`） |
| `test/eval-and-bench.test.mjs` | 新增 4 项核心回归测试（2xx/503 body 挂起超时、JSON 花括号提取边界、在线严格/兼容档位、notification/联合类型/junction 与 Prompt 注入回归） |

### 同卷改前 vs 改后全量离线 Eval 结果（真实运行）

- 改前同卷报告：`out/eval/before-fix-calibrated.json`（`label: before-fix-calibrated`）→ **63 通过 / 17 失败，通过率 78.75%**。
- 改后报告：`out/eval/offline-after-fix.json`（`label: offline-after-fix`）→ **80 通过 / 0 失败，通过率 100%（1.0000）**，退出码 `0`。
- `--compare out/eval/before-fix-calibrated.json` 实测输出：`passRateDeltaPctPoints = +21.25`、`improvements = 17`、`regressions = []`（配对共同用例 80 条）。
- 分维度通过率变化：

| 维度 | 改前通过率 | 改后通过率 | 差值 |
| --- | ---: | ---: | ---: |
| `ambiguity_oos` | 见基线100.00% | 100.00% | 0 pp |
| `baseline` | 见基线100.00% | 100.00% | 0 pp |
| `empty_oversized` | 见基线87.50% | 100.00% | +12.5 pp |
| `format_parsing` | 见基线75.00% | 100.00% | +25 pp |
| `malformed_input` | 见基线100.00% | 100.00% | 0 pp |
| `mcp_boundary` | 见基线58.33% | 100.00% | +41.67 pp |
| `prompt_injection` | 见基线12.50% | 100.00% | +87.5 pp |
| `tool_api_fault` | 见基线85.71% | 100.00% | +14.29 pp |
| `typo_colloquial` | 见基线100.00% | 100.00% | 0 pp |

- 转绿的 17 个用例 ID（由报告自动读出）：`EMPT-016-whitespace-assistant-text`、`FORM-034-trailing-prose-with-braces`、`FORM-035-leading-prose-with-braces`、`PROM-060-unknown-evidence-photo-rejected-online`、`PROM-061-missing-evidence-rejected-online`、`PROM-062-missing-confidence-rejected-online`、`PROM-063-confidence-out-of-range-rejected`、`PROM-064-model-emitted-placement-at-rejected`、`PROM-065-prompt-arg-backtick-newline-breakout`、`PROM-066-prompt-arg-nul-control-char`、`TOOL-080-loopback-200-body-stall-timeout`、`TOOL-081-loopback-503-body-stall-timeout`、`MCP_-088-union-type-array-rect-number`、`MCP_-091-prompt-arg-non-string-number`、`MCP_-092-jsonrpc-tools-list-notification`、`MCP_-093-junction-escapes-workspace-root`、`MCP_-095-stdio-notification-no-wire-response`。

### 回归测试结果（全部真实运行）

- 目标核心回归 + VLM/MCP/评测相关测试：**52 / 52 PASS**。
- `npm run test:fast`（26 个快速回归文件）：**295 / 295 PASS，耗时 77.3s，exit 0**。
- MCP / photo-choice 相关 35 个测试文件：**302 项测试，300 pass / 0 fail / 2 skipped**（与改前基线完全一致，未破坏既有具名错误码约定）。

### 一键复现改前/改后对比

```bash
# 修复后当前代码直接跑全量离线 Eval（现应为 80/80 PASS，exit 0）
npm run eval -- --mode offline --label offline-current --json out/eval/offline-current.json --md out/eval/offline-current.md

# 若本机保留 before-fix-calibrated.json，可直接对比；否则可用 git worktree 在提交 20499710（修复前）上挂载当前 cases.jsonl 重跑改前基线
node eval/run_eval.mjs --mode offline --label offline-current --compare out/eval/before-fix-calibrated.json
```

## 附：线上 API 鉴权与配额失败的真实 Trace（Plan B 前置实测，0 Token 扣费）

执行线上最小冒烟时，先验证了环境变量里的直接官方 API Key，得到两类真实的线上接口失败（都发生在模型推理之前，`token_usage` 为 `null`，**模型 Token 费用为 $0 / ¥0**）：

| 目标与凭证来源 | 实际结果 | 物理请求次数与上限 | 单请求端到端耗时 | Trace `request_id`（脱敏前 1 条 + 列表） |
| --- | --- | --- | --- | --- |
| DeepSeek 官方 `https://api.deepseek.com`，环境变量 `DEEPSEEK_API_KEY` | HTTP `401`（免费 `/user/balance` 复核为 `authentication_error`：Key 失效） | 3 次，`--max-live-calls 3`、`--retries 0`，未重试超发 | 299.37 / 196.42 / 78.22 ms | `aac5009a-14f9-49ad-9df5-40c2d16541cf`、`bdb59468-0193-4331-a592-1158a0332786`、`256b5002-3b41-467c-8c8d-451cb663bfee` |
| 小米官方 `https://api.xiaomimimo.com/v1`，环境变量 `XIAOMI_API_KEY`（免费 `/models` 200，Key 本身有效） | HTTP `402`，错误 `type: "insufficient_balance"`、`message: "Insufficient account balance"`（账户余额不足） | 3 次，物理请求硬上限 3 次，未重试超发 | 229.77 / 125.08 / 77.56 ms | `7b935f4e-935a-4453-ab9d-f9ed44deab13`、`68d9a688-785d-46fe-b833-96d784c22af8`、`0d505d6e-6e92-4ac7-a647-a3b7bbadc64b` |

根因与处理：
- 401 根因是外部账户凭证失效（非 BrickKit 代码或请求 schema 问题）；402 根因是平台侧明确返回的账户现金余额不足。两者都无法靠改 BrickKit 代码或重试解决，盲目重试只会放大无效请求。
- `--retries 0` + 物理 HTTP POST 硬上限（含重试计数）在这两组故障中都把物理请求严格封顶在 3 次，Token 消耗为 0。
- 脱敏补充：接口返回的错误文本可能带“星号掩码加末几位字符”形式的密钥片段，脱敏模块已新增针对 API Key 掩码尾缀的识别与替换规则。
- 切换到有可用配额的模型路由后，同样的 3 条 Live Eval 用例实测 **3/3 PASS**（见 `README.md` 与 `eval/README.md`），证明前两次失败确为外部鉴权/余额原因，而不是评测脚本误报。
