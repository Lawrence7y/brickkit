# 照片闭环最终交付（正式报告）

- 日期：2026-11-09；分支 `fix/catalog-verify-hard-errors`（HEAD `1fa64d60`）；node v22.22.2 / win32 x64。
- 本文性质：**最终交付状态与证据报告**。只写「本轮实际跑出什么、代码在哪儿、还差什么」，不重复设计动机。
- 前序草稿保留在 `docs/photo-loop-final-delivery-draft.md`（其 §8-1/§8-14 的「全量 9 步尚未整跑」与 §5.1 的「09 的 cache 字段尚未被一次运行验证」已被本文取代，原文未删）。
- 本轮为**独立核对切片**：只读实现/测试/日志，只新增本文件并对草稿加一行指针；未改代码、未改 manifest/锚、未重建 `dist/`、未 `git add` / 提交 / 推送。
- **证据性质声明**：§1–§7 的九步结果、基准分数、测试计数、HTTP/浏览器断言，全部**读自** `out/photo-loop-final-validation/20261109T013040Z/` 这一轮由 `node tools/photo-loop-final-verify.mjs` 产出的 `summary.json` 与 `logs/`；**本切片没有重跑该 9 步套件**（也不重跑单测/基准）。凡我本人另行执行过的核对，均在正文注明命令与结果（见 §7.1 指纹复算、§7.3 `check-photos` 复现、§12.1 `git status` 计数、§8/§9/§10 的代码实读行号）。

---

## 1. 结论（一句话 + 机器计数）

**9 步统一验收本轮一次性全绿（exit 0 / `allOk=true` / `acceptanceEligible=true`），基准 0.9263 双门槛通过、全量 946/946、真实 HTTP 23 条断言、真实浏览器 11 步；但「正式交付」仍只对构造出的齐备会话成立——GT4 这 4 张照片的会话是草稿（`delivery.formal=false`），且校准这一步本轮是缓存命中、未重跑扫描。**

| 项 | 机器值 | 来源 |
|---|---|---|
| 步骤数 | `commands.length = 9`（01…09，无缺项） | `out/photo-loop-final-validation/20261109T013040Z/summary.json` |
| 资格字段 | `partial=false`、`notRun=[]`、`covered.stepsExecuted=9` / `stepsTotal=9`、`covered.allStepsExecuted=true`、`acceptanceEligible=true`、`allOk=true` | 同上 |
| 每步退出码 | 01..09 **全部 0** | 同上 `commands[].exitCode` |
| 基准总分 | `0.9262881600924492`（门槛 ≥ 0.9；AGENTS.md 交付门槛 ≥ 0.6） | `bench-runs/lantern-gt.v1-20261109T013042Z/summary.json` → `observed.diff.score` |
| 单视角最低分 | `0.9144`（门槛 ≥ 0.85） | 同上 `observed.diff.minPhotoScore` |
| 结构门禁 | `gatePassed=true`、`failedViews=[]`、4 张全部 `degraded=false`、`chiralMismatch=false` | `bench-runs/.../diff/report.json` |
| 基准断言 | 19 阶段 / 93 条断言 / 0 error | bench summary `stages[]`（逐阶段求和） |
| 全量测试 | `# tests 946 / # pass 946 / # fail 0 / # cancelled 0 / # skipped 0 / # todo 0`；`# suites 3`；82 个测试文件 | `logs/08-tests-full.log` 尾段；`summary.commands[8].testFileCount=82` |
| 真实 HTTP 验收 | 23 条断言、0 失败（`ok:true`, `failures:0`） | `out/photo-loop-validation/20261109T013454Z/summary.json` |
| 真实浏览器 | 11 个操作步骤、`pageErrors=[]` | `summary.coverage.browserEvidence` |
| 交付级三步 | calib / booklet+pdf / gate 全部 exit 0；`partial=false` | `delivery/summary.json` |
| 校准 | **`cacheHit=true`**，`originalMs=678441`，本轮**未重跑扫描** | `logs/09-delivery.log`；`delivery/summary.json` |
| PDF | 18 页；首页 841.92×594.96 pt（A4 横向）；3,694,348 B | `delivery/summary.json` → `commands[02].detail` |

日志根：`out/photo-loop-final-validation/20261109T013040Z/logs/`（01-build … 09-delivery，共 9 份）。

---

## 2. 九步逐条（结论均来自本轮日志原文）

| # | 步骤 | exit | 耗时 | 实际证据 |
|---|---|---|---|---|
| 01 | build | 0 | 443 ms | `01-build.log`：`dist/viewer.html 3819 KB` |
| 02 | hash:pre-freeze | 0 | 405 ms | `02-hash-pre-freeze.log`：`27 个绑定全部匹配（槽位 27/27）`、`probes ok：12 条阈值边界与 diff.js 一致` |
| 03 | freeze:bindings | 0 | 180 ms | `03-freeze-bindings.log`：`bindings: 27`、`changes: []`、`note:"绑定与上次冻结一致（无漂移）"`；`acceptedChange:false` |
| 04 | hash:post-freeze | 0 | 446 ms | `04-hash-post-freeze.log`：27/27 匹配、digest 未漂移 |
| 05 | bench:full | 0 | 251 896 ms | `05-bench-full.log`：14 条测量阶段 `passed` + `PASS exit=0 code=bench-passed`；bench summary 共 19 个 stage（5 gate + 14 measure） |
| 06 | acceptance | 0 | 98 269 ms | `06-acceptance.log`：23 行 `ok`、0 失败；`runDir=out/photo-loop-validation/20261109T013454Z` |
| 07 | browser:page | 0 | 6 670 ms | `07-browser-page.log`：14 行输出、11 步全绿 |
| 08 | tests:full | 0 | 104 757 ms | `08-tests-full.log`：946/946 通过 |
| 09 | delivery | 0 | 22 296 ms | `09-delivery.log`：`[delivery] PASS` |

`04` 的外部锚复核：`summary.manifest.expectationAnchor.digest = 088f3ae5261fcee1e6f5b5b15da04e45ef89351a`，与 `bench/manifests/lantern-gt.v1.expectation.sha256` 文件内容逐字相同（本轮 `cat` 该文件核对）——**freeze 前后 digest 一致、锚未被改写**。

---

## 3. 基准分数与各视角门禁（本轮实跑，非历史引用）

来源：`out/photo-loop-final-validation/20261109T013040Z/bench-runs/lantern-gt.v1-20261109T013042Z/diff/report.json` 与 bench summary 的 `diff.positive` 阶段。

| 视角 id | score | silhouetteIoU | peripheralIoU | positionSim | degraded | chiralMismatch |
|---|---|---|---|---|---|---|
| `lantern_gt_base_ortho` | 0.9263 | 0.9505 | 0.9316 | 0.9535 | false | false |
| `lantern_gt_side_flat_1` | 0.9144 | 0.9347 | 0.9301 | 0.9514 | false | false |
| `lantern_gt_top_ortho` | 0.9405 | 0.9669 | 0.9541 | 0.9703 | false | false |
| `lantern_gt_side_flat_2` | 0.9239 | 0.9472 | 0.9589 | 0.9631 | false | false |

- `overall.score = 0.9262881600924492`、`overall.minPhotoScore = 0.9144`、`structuralGate = {passed:true, failedViews:[]}`。
- 门禁阈值实现（本轮实读）：单图 `score<0.48`、`silhouetteIoU<0.54`、`peripheralIoU<0.42`、`chiralMismatch===true`、或 `structureSim<0.22 && colorSim<0.25` 一票否决 —— `src/core/diff.js:2588-2594`；`hasPos`（缺 `positionSim`）时整段跳过轮廓类判据，故 runner 另有 `positionSimActive` 断言（bench summary `diff.positive` 断言第 12 条 `actual: []`）。
- 权重：`JOINT_W = {iou:0.45, aspect:0.10, color:0.05, structure:0.22, rawIou:0.18}`（`src/core/diff.js:1632`），与 manifest/config 冻结值一致（`summary.coverage.frozenBindings`）。
- 12 条阈值边界探针全部符合预期（`bench summary.stages[name=probes].assertions[0].actual="all matched"`）。
- 负样本 v9（故意错 30° 偏转）：`score=0.7939240582150254`、`minPhotoScore=0.7455`、`yawDelta=30`，落在 manifest 规定的 `[0.7, 0.88]` 内且 gate 通过（10 条断言）。其余负样本的 warning/error 计数与 manifest 逐项相等（如 v10 缝缺陷 `seam-disconnected:8 / vertical-through-seam:4 / cantilever-single-stud:32`，mecha `mech-collision:1` error）。
- 诊断口径：`diagnose.render` 4 条负号层厚处方（`minThickness=-0.267`）、`poseCalibration=4`、`hasHorizontalAsymmetry=false`；`diagnose.norender` 5 条正号处方且 `modelMeanRelWidth` 全 0 —— 与 manifest 期望一致。

> 口径提醒：这 4 张 GT 照片参与了 v9→v10 迭代，分数只证明**对已知照片集的收敛**，不是盲测（沿用 `docs/photo-loop-user-guide.md` §2.2 的既有边界）。

---

## 4. 全量测试（本轮验收内的唯一一次全量运行）

- 命令（`summary.commands[8].command` 原文）：`node --test --test-concurrency=2` + **显式枚举的 82 个 `test/*.test.mjs`**（不是 `test/*.test.mjs` 通配）。本轮核对：磁盘 `test/*.test.mjs` 共 82 个，与命令枚举的 82 个**互为子集**（无遗漏、无多余）。
- TAP 尾段：`# tests 946 / # suites 3 / # pass 946 / # fail 0 / # cancelled 0 / # skipped 0 / # todo 0 / # duration_ms 104648.1132`；`1..938` 计划行，`grep "^not ok"` 命中 0。
- 计数对齐（本轮实算）：日志里 `ok` 行按缩进分两组——顶层 938 行、缩进 4 空格的 11 行（`ok 901` / `ok 902` / `ok 903` 三条父用例下分别挂 3 / 3 / 5 条子测试）；另有 3 处 `type: 'suite'`。938 − 3 + 11 = **946**，与 `# tests 946` 相符。
- **旧基线已过期**：`docs/catalog-semantics-final-delivery.md:24` 记载的 711/711、70 文件是那次迁移收口的值；本轮实际是 **946/946、82 文件**。两者不矛盾，但引用时不得混用。

---

## 5. 真实 HTTP 端到端（06 acceptance）

`out/photo-loop-validation/20261109T013454Z/summary.json`：`ok:true`、`protocol:"photo-loop-acceptance/1"`、`sessionId:"accept-20261109013454"`、`checks.length=23`、`failures:0`。

服务真实启动 3 次（`acceptance.log`：第一次 50520 → 关闭 → 第二次 57904 → 关闭 → 第三次 57906），因此「重启后版本号不归零 / 遗留 running 标 interrupted」是在**同一会话的第二次进程**上验证的，不是同进程内模拟。

23 条断言的覆盖点（按能力归并，逐条原文见 `summary.json` 的 `checks[].name`；下面的 `checks[i]` 是 0 基下标）：

1. 上传 4 张 GT 全部 201 且非 duplicate；同内容重传 200 `duplicate:true` 不新增；同名不同内容 201 加 `-1` 后缀。
2. 照片集 `photoCount=4` 且每张带 sha256（内容寻址）。
3. 模型写入后版本 n/sha 可读、产物绑定可算。
4. 纠正：`expect.modelSha` 提交 201 `open`；同 idempotencyKey 重提 200 duplicate；旧 `expect.modelSha` → 409 `version-conflict`。
5. 任务：入队只到 `queued`；`photo-inspect` 真实执行 `photo-init`/`check-photos`，落 `run.json` + `status.json`，机位 `measured`（`checks[9].actual.measured = 4`）。
6. 产物按 id 下载、版本绑定当前模型；纠正「任务 ok 但无回执 → 仍 open」。
7. `photo-revise`（`--no-render` 诊断）→ `failed(no-render-diagnose)`，模型与纠正都不变。
8. 死 pid 遗留 `running` → 下次阶段执行标 `interrupted`，不重跑不标成功。
9. `validate` 阶段 0 error、6 个结构审计码全 0（`checks[14].actual = {errors:0, structuralTotal:0, warnings:0}`）。
10. 缺 diff 证据时 `export` → `failed(export-gated)`、`exportFiles=0`（`checks[15].actual`）。
11. `photo-diff` 真实 4 张对账：`score=0.9262881600924492`、`gatePassed=true`、`nonDegraded=4`、`failedViews=0`（`checks[16].actual`）。
12. 证据齐备但有 open 纠正 → `exportGate=true` 而 `loopState=pending-confirmation`、`deliveryFormal=false`；结算（rejected）后 `loopState=completed`（`checks[17..18].actual`）。
13. `photo-export` 产出 viewer(4,578,624 B)+ldraw(4,992 B) 且 `stale=0`；改模型后旧产物 409 `artifact-stale`，`allowStale=1` → 200 + 头（`checks[19..20].actual`）。
14. 重启：模型版本 n 不归零、任务与产物仍在、`status.json` 可读；遗留 running 标 interrupted。

---

## 6. 真实浏览器（07 browser:page）

`summary.coverage.browserEvidence`：11 步、`pageErrors=[]`、`taskStatus="ok"`、`artifact={id:"art-loop-validate-c76ad73a-001", kind:"loop-validate", bytes:1417}`、`revise={changed:1, correctionState:"applied", pageModel:{part:"3020"}}`、`loopState="pending-confirmation"`、`modelVersionChip="模型 v4"`、`modelSync="auto-pull"`。

11 步：`open-built-page → upload-4-photos → dedupe-on-reupload → submit-correction-open → task-queued-then-run → artifact-current-download → real-revise-applied → artifact-stale-blocked → status-derived-from-disk → model-auto-reloaded → restore-model-recovered`。

实现要点（本轮实读 `tools/photo-loop-final-verify.mjs`）：真实 Playwright + 真实 `createSessionServer`，上传走 `#photo-files`（`:354`），纠正走 `#sb-correction-send`（`:380`），任务走 `POST /api/tasks` + 点 `[data-task-run]`（`:391-397`），产物下载走真实 HTTP（`:411-420`），换版 409/allowStale（`:516-526`），状态由磁盘重算（`:531-542`），模型恢复两条路径（`:547-559`），还原后观察（`:561-586`）。**不是 mock DOM、不是静态读 HTML**（`:286-292` 明写）。

### 6.1 「真实修订」这一项的准确性质（必须标清）

`browser:page` 的 `real-revise-applied` 走的是**默认执行器**（未注入替身，`tools/photo-loop-executors.mjs:114-126`），这点是真的；但**它的输入是构造夹具**：

- 模型是**临时写的 2 件模型**：`base:3958` + `p070:3001`（`tools/photo-loop-final-verify.mjs:431-438`）；
- 诊断是**手写的** `diagnose.json`（`thicknessMismatch:-0.26`、`orthoHole.center.present:false`，`:450-455`）；
- 备件表 `spare:[{part:'3020',color:15,qty:1}]` 由请求参数给出（`:459`）。

所以它能证明的是：**R1 换件链路（诊断→动作→逐条复核→回写模型→纠正 applied→页面同步新件号）在真实服务上是通的**；它**不能**证明「任意真实照片重建出的模型都能被自动修订成功」，也不能证明该夹具代表真实灯笼的层厚缺陷。性质是「真实执行器 + 构造夹具」，不是「真实照片驱动的修订」。

---

## 7. 交付级三步（09 delivery）的准确口径

`out/photo-loop-final-validation/20261109T013040Z/delivery/summary.json`：`partial=false`、`notRun=[]`、`allOk=true`、`deliveryEligible=true`；`commands = 01:calib / 02a:booklet / 02:pdf / 03:gate` 全部 exit 0。

### 7.1 校准：**cacheHit，本轮未重扫**

`logs/09-delivery.log` 原文：`[calib] cacheHit：复用 out/photo-loop-delivery-validation/calib-cache/4735d2ae….json（fingerprint 4735d2ae1242，原始耗时 678441ms）——本轮未重跑扫描`。

| 字段 | 值 |
|---|---|
| `cacheHit` | `true` |
| 缓存文件 | `out/photo-loop-delivery-validation/calib-cache/4735d2ae1242202af39b869b3ab6f46e74b3dfbb51687d01422ecedc7ce21426.json` |
| `originalMs` / `capturedAt` / `sourceRun` | `678441` / `2026-11-08T21:09:50.000Z` / `full-20261108T210950Z` |
| 原始扫描日志 | `out/photo-loop-delivery-validation/full-20261108T210950Z/logs/01-calib.log`：`[calib] 完成 678441ms：az=45 el=45 roll=270 iou=0.9627773010783442` |
| 写回 | 清单 `lantern_gt_base_ortho poseSource=calibrated roll=270 az=45 el=45` |
| 机位门禁 | `pose.passed=false`、`measured=1`、`assumed=3`、`loopState=pose-unknown` |

本轮**独立复算**了缓存指纹（按 `calibFingerprint` 原文逐字节拼接：模型 + 该照片 + `diff.js` + `loader.mjs` + `catalog/parts.json` + `parts-ldraw.json` + `ldraw/manifest.json` + `"width=64"`），结果 **`4735d2ae1242…` 与缓存文件名字节一致**（做法：从 `tools/photo-loop-delivery-verify.mjs` 抽出 `calibFingerprint` 函数体，以当前工作区文件为输入求值 —— 命令与输出见本节下方）。结论：缓存相对当前输入**未过期**，但**本轮没有产生新的扫描耗时证据**——不得把 678 s 说成本轮耗时。

复算命令（只读，不写盘）：

```bash
node -e "…抽取 calibFingerprint 源码并以当前文件求值…"
# 输出：exact-call fingerprint: 4735d2ae1242202af39b869b3ab6f46e74b3dfbb51687d01422ecedc7ce21426
```

**缓存来源的一处诚实说明**：该缓存条目里有 `sourceRun: "full-20261108T210950Z"` 字段，而当前 `writeCalibCache`（`tools/photo-loop-delivery-verify.mjs:213-219`）只写 `fingerprint/originalMs/capturedAt/photoId/photoFile/width/result`，**不会写 `sourceRun`**。所以这份缓存不是当前版本 writer 直接产出的（可能是更早版本或人工补录）。它的数值仍可交叉验证：`sourceRun` 指向的 `out/photo-loop-delivery-validation/full-20261108T210950Z/logs/01-calib.log` 记录了 `完成 678441ms：az=45 el=45 roll=270 iou=0.9627773010783442`，与该缓存 `originalMs` 与 `result.best` 完全一致。**这一点只能证明「缓存里的数值来自一次真实扫描」，不能证明该次扫描是本轮或当前代码版本执行的。**

限制照旧：只有**单张**标定（`measured=1 / assumed=3`），`pose.passed` 仍为 false。

### 7.2 PDF：结构可解析，未验内容

`delivery/summary.json → commands[02].detail`：`numPages=18`、`page1={widthPt:841.92, heightPt:594.96, orientation:"A4-landscape"}`、`bytes=3694348`、`sha256=2865d8d734f2d63aad2c1cbc9f0fd5bf24df6f3bbdf03357d1480e115ca02fc6`。产物：`out/photo-loop-final-validation/20261109T013040Z/delivery/booklet.pdf`，由 `cli/brickkit.mjs booklet examples/lantern.reconstructed.v10.brick.json` 生成（`02a-booklet.log`，16 000 ms）。

**解析范围（实现 `tools/photo-loop-delivery-verify.mjs:373-390`）**：pdfjs 打开全文取 `numPages`；第 1 页取精确尺寸做 A4 ±3pt 判定；第 2–4 页仅校验 `width>100 && height>100`。**没有**逐页内容、图元、文字、装配步序的核对，也没有实物复拼。

### 7.3 交付门禁：GT4 只到草稿，正式成功仅构造契约

`delivery/logs/03-gate.log` 共 12 条 `[gate]` 记录（`grep -c "^\[gate\]"` 实测），关键三条：

```
[gate] GT4 真实 check-photos：complete=false have=2/4 missing=12
[gate] 页面交付标记：data-delivery=draft 文案「交付性质：草稿预览（非正式交付）——没有与当前版本绑定的 validate 证据…」✓
[gate] 齐备会话（complete:true + 真实 exportGate）：delivery.formal=true ✓
```

- **GT4（真实 4 张）**：`complete=false`（`have=2`: top/bottom；`missing=12`: orbit-0…315 与 flat-0/90/180/270，本轮另用 `node cli/brickkit.mjs check-photos examples/lantern.photos.gt.json --dir examples/lantern-photos-gt` 复现同一结果）；导出被拦 `blocked/export-gated`；`/api/status` → `loopState=pending-confirmation, exportGatePassed=false, deliveryFormal=false`；页面 `data-delivery=draft`、文案含「非正式交付」、`hasFormalClaim=false`。
- **正式成功路径**：`completeSession` 的构造方式是「复制真实 check 结论，只把 `complete` 置 true、`missing` 清空」（`tools/photo-loop-delivery-verify.mjs:742-743`），再用**真实** `evaluateExportGate`（`validateRun`/`diffRun` 是 `fixture-*` stub，`:749-754`）与真实 `evaluateDeliveryGate`（`:756`）求值 → `formal=true`、`requiredPhotoIds=4`。**这是契约测试，不是一次真实齐备拍摄的交付**（没有 14 机位齐备的真实素材）。
- 另外三条闸门本轮实测：`skipped` 不能抬成 complete（`checkComplete=false, invalidSkips=13`）；无 `_binding` 的旧 check 判 `unbound` 且不 formal；纠正语义 `open→pending-confirmation/formal=false`、`resolved→completed/formal=true`、过期 `applied→staleApplied=1/formal=false`。

---

## 8. 「未处理纠正阻止正式完成」与 effectiveState（实现核对）

| 事实 | 实现位置 | 本轮证据 |
|---|---|---|
| 有未解决纠正 → `loopState` 不得 `completed` | `tools/photo-loop.mjs:442-454`（`deriveLoopState` 的 corrections 分支） | `delivery/logs/03-gate.log:11`；acceptance `checks[17]`：`openUnresolved=1 → pending-confirmation` |
| 有未解决 / 过期 applied → `delivery.formal=false` 且原因点名 | `tools/photo-loop.mjs:1475-1509`（`evaluateDeliveryGate`，`corrections` 参数 1486-1494） | 同上 + `checks[18]`（结算后 `completed`，仍 `deliveryFormal=false`——因 GT4 机位不完整，两条独立原因叠加，方向正确） |
| `state`（append-only 历史）与 `effectiveState`（当前有效性）分离 | `src/core/correction-effectiveness.js:54-91`：`applied` 且 `modelShaAfter ≠ currentModelSha` 且未继承 → `effectiveState='stale'`、`staleApplied=true`；历史 `state` 不改写 | 代码实读；`photo-loop` 与 store 共用同一实现（`src/core/session-store.js:850`、`tools/photo-loop.mjs:2049`） |
| 连续 applied 的继承判定（链尾 sha == 当前模型才算继承） | `src/core/correction-effectiveness.js:108-149`（`resolveInheritedFlags`），链断即 `flushChain`（`:130`） | 代码实读；`test/photo-loop-correction-effectiveness.test.mjs:105/135/165/193/223/255`（6 例）与 `test/photo-loop-delivery-semantics.test.mjs:117/160` 在 946 全绿套件内 |
| 未解决集合口径 | `UNRESOLVED_EFFECTIVE_STATES = open/queued/running/needs-photo/invalid/stale`（`correction-effectiveness.js:36`）；汇总 `summarizeEffectiveness`（`:155-165`） | 代码实读；gate 日志 `needs-photo / 非法 status 都计入未解决` |
| `/api/status` 与页面同义（不靠 status.json 碰巧是新的） | `src/core/session-server.js:352-362` 在返回时叠加 `applyCorrectionDowngrade`（纯函数，`correction-effectiveness.js:183-215`） | 代码实读；`test/photo-loop-delivery-semantics.test.mjs:268`（[B3]）在绿套件内 |
| 页面交付标记 | `src/viewer/session.js:349-377`：`el.dataset.delivery = formal ? 'formal' : 'draft'`（`:367`），草稿文案 `:374` | `delivery/logs/03-gate.log:7`：`data-delivery=draft`、文案含「非正式交付」、`hasFormalClaim=false` |

`POST /api/corrections/confirm` 是 stale 的唯一受控出口（`src/core/session-server.js:443-449`），非 stale 返回 409（`test/photo-loop-delivery-semantics.test.mjs:380` [B6]）。

---

## 9. 修订能力的真实边界（不承诺任意新模型可修）

- 规则只有两条：`RULES = ['R1','R4']`（`src/core/photo-revise.js:33`）。R1 = 层厚换件，只在**渲染口径**诊断上成立（`modelMeanRelWidth>0` 且 `|thicknessMismatch|≥0.18`，`:4-6`）；R4 = 中央孔洞拆板，证据必须由 `diagnosis.orthoHole.center` **重新推导**（`:958-983`、`:1023-1024`）。
- 同足印换件只用 14 对**严格形**（`:36-51`：2456/3795、3001/3020 … 6112/60479），运行时按合并目录逐条核验，核验不过就丢弃（`:121-156`）；目录未合并直接报 `catalog-not-merged`（`:159-167`）。
- 动作只有 `replace` / `detach`（`:997`），**不含 at/rot/candidateId，不新增零件**（`:9-10`）——即不会手算坐标。
- SNOT / 机关模型**整体拒绝**：`mechanism-model` / `snot-model` 门禁（`:619-622`），安装敏感判定见 `makeSensitiveCheck`（`:313-324`）。
- 每条动作提交后重新 `validate`（seamAudit + motionAudit），0 error 且无新增 warning 才接受，否则丢弃工作模型（`:12-14`）。
- **没有完整照片识别自动化**：`photo-init` 只自动提主体框（`proposeSubject`，`src/core/photo-convert.js:60`；CLI `cli/brickkit.mjs:618-635`），机位是 `assumed` 初值；零件号靠「视觉候选 → catalog/colors → check-observations」人工闭环（`docs/photo-loop-user-guide.md` §2.1）。

因此：**不承诺任意新照片 / 新模型都能被自动修订成功**；本轮能证明的只有「白名单规则 + 构造夹具」这一条链路可达（§6.1、§7.3）。

### 9.1 照片不完整与「真实复原是否已验收」的关系（必须分开说）

- **不影响回归基准**：基准 runner 用的是同一份 4 张 GT 照片，`minValidPhotos=4`、`maxDegraded=0`、`requiredPhotoIds` 恰为这 4 个 id（`bench/manifests/lantern-gt.v1.json:327-341`），本轮 4 张全部有效打分，`score=0.9263`、`gate.passed=true` —— 所以「4/14 不完整」**不阻止基准跑绿**，它是被显式设计成回归样本的。
- **不得宣称真实复原已验收**：同一份 4/14 在交付侧被判 `complete=false` → `delivery.formal=false`（§7.3）。两条口径并不冲突：基准证明「模型对这 4 张已知照片收敛」，交付门禁证明「这不是一次完整拍摄的正式交付」。把前者说成「真实复原已通过验收」是错的；把后者说成「基准失败」也是错的。

---

## 10. 期望锚的真实强度（无 CI / 无签名 / 无外部防篡改）

- 锚就是仓内纯文本：`bench/manifests/lantern-gt.v1.expectation.sha256`（内容 `088f3ae5261fcee1e6f5b5b15da04e45ef89351a`）。
- 读取逻辑 `bench/run-photo-benchmark.mjs:604-611`；只有 `--freeze --accept-expectation-change` 才写锚（`:613-618`、`:715`）；freeze 时的拒绝条件在 `:638-676`（digest 被替换、锚被改、复算不符、删除基线、输入类漂移）。
- 本轮实测：`changedBindings=[]`、`acceptedChange=false`、锚 before/after 相同（`summary.coverage.frozenBindings.anchorBefore/After`、`commands[2]`）。
- **强度边界**：`git ls-files bench` = 0（`bench/` 整体未跟踪）；`git check-ignore bench/manifests/lantern-gt.v1.json` 无输出（未忽略，只是未 add）。仓库内**没有** `.github/` 或任何 CI 配置（`ls .github` → No such file or directory；无 `.gitlab-ci.yml`/`Jenkinsfile`），也没有签名/时间戳类机制（`grep sigstore|cosign|gpg|signature` 在 `bench/ tools/ package.json` 命中 0）。
- 结论：**它能挡住「改门槛忘了改 digest / 改 digest 忘了改锚」，挡不住「同仓同时改门槛 + 重算 digest + 重写锚」，也不提供跨机/跨人证明。**

---

## 11. 现在能做什么（完成能力）

1. **本地照片会话服务**：回环监听、单写者锁、7 个白名单任务执行器（`tools/session-serve.mjs:35-49`，`src/core/session-server.js`）。
2. **照片入库与去重**：内容寻址 sha256；同内容重传不新增；同名不同内容加 `-1` 后缀（acceptance 1-4 条）。
3. **机位检查与标定**：`check-photos` 14 标准机位 + 机关缺位；`calibrate` 单张真实扫描写回 roll（本轮为缓存命中）。
4. **结构校验**：`validate --seam-audit --motion-audit`，0 error + 6 结构码全 0（acceptance `checks[14]`）。
5. **视觉对账**：`diff` 联合标定打分 + 单视角结构否决门禁（本轮 0.9263 / 4 视角全过）。
6. **有限自动修订**：R1/R4 白名单 + 逐条复核 + 失败不采纳（§9）。
7. **版本绑定产物**：viewer / booklet / ldraw；换版即 stale（409），`allowStale=1` 才放行（带响应头）。
8. **交付性质判定**：`evaluateExportGate`（能否产出文件）与 `evaluateDeliveryGate`（能否算正式交付）分离；未处理/过期纠正、机位不完整都会挡住 formal（§8）。
9. **崩溃恢复**：遗留 `running` 任务在下一次阶段执行标 `interrupted`，不重跑、不写成功。
10. **一键验收**：9 步 `tools/photo-loop-final-verify.mjs`（本轮 9/9 exit 0）。

---

## 12. 实际更改范围（本轮切片）

- **新增**：`docs/photo-loop-final-delivery.md`（本文件）。
- **最小编辑**：`docs/photo-loop-final-delivery-draft.md` 顶部加一行指向本文的指针（历史正文不删、不复制）。
- 未改任何代码 / 测试 / manifest / 锚 / `dist/`；未 `git add`、未提交、未推送；未调用外部服务。

### 12.1 工作区未提交状态（`git status --porcelain` 摘要，本轮实测）

| 类别 | 条数 |
|---|---|
| 变更总计 | 4 915（含本文 1 条新增） |
| `M` 修改 | 4 680（其中 `catalog/` 下 4 615，`catalog/assets-v1/definitions/*` 4 611） |
| `D` 删除 | 71 |
| `??` 未跟踪 | 164（含本文） |

（计数命令：`git status --porcelain | awk '{print $1}' | sort \| uniq -c`；本轮在写本文前后各跑一次，差异恰为本文 1 条。）

与照片闭环直接相关的交付物**全部处于未跟踪或未提交状态**（这是「能跑但没入库」的事实，不是缺陷申报）：

- 未跟踪：`bench/`（4 个文件：manifest、锚、runner、blob-hash）、`tools/` 下 6 个（`photo-loop.mjs`、`photo-loop-final-verify.mjs`、`photo-loop-delivery-verify.mjs`、`photo-loop-acceptance.mjs`、`photo-loop-executors.mjs`、`session-serve.mjs`）、`src/` 下 8 个（`core/{photo-revise,photo-convert,session-server,session-store,session-tasks,correction-effectiveness}.js`、`viewer/{photo-workbench,session}.js`）、15 个照片/会话相关 `test/*.test.mjs`、`docs/` 下 14 份照片专项文档、`examples/lantern.reconstructed.v10.brick.json`。
- 已跟踪但本地修改：`dist/viewer.html`（构建产物，`M`）、`examples/lantern.photos.gt.json`（`M`，v1.2 机位/roll 改写）、`src/viewer/{main,booklet,style,template}.*`（`M`）、`schema/photoset.schema.json`（`M`）、`.gitignore`（`M`，新增 `work/`）。
- 新克隆的风险：由于 `bench/` 未跟踪，**新克隆既没有 manifest 也没有锚**，连「仓内一致性保护」都不存在。

---

## 13. 运行启动方式

```bash
# ① 一次完整 9 步验收（唯一算「全量验收」的调用；本轮 251.9s + 98.3s + 6.7s + 104.8s + 22.3s ≈ 8 分钟）
node tools/photo-loop-final-verify.mjs

# ② 只跑交付级三步（校准 / PDF / 交付门禁）
node tools/photo-loop-delivery-verify.mjs

# ③ 只跑某一/几步（summary 会标 partial=true，不算全量验收）
node tools/photo-loop-final-verify.mjs --only 07
node tools/photo-loop-final-verify.mjs --only 01,02,03,04     # 改完代码后重建绑定

# ④ 真实 HTTP 端到端（含真实 diff）
node tools/photo-loop-acceptance.mjs

# ⑤ 基准（单跑，可指定 runs 目录）
node bench/run-photo-benchmark.mjs --manifest bench/manifests/lantern-gt.v1.json

# ⑥ 全量测试（本轮 946/946）
node --test --test-concurrency=2 test/*.test.mjs
```

产物与日志一律在 `out/`（已 gitignore）：

- `out/photo-loop-final-validation/<ts>/{summary.json,logs/,bench-runs/,delivery/}`
- `out/photo-loop-delivery-validation/<ts>/{summary.json,logs/,booklet.pdf}`
- `out/photo-loop-delivery-validation/calib-cache/*.json`
- `out/photo-loop-validation/<ts>/`（acceptance 自己的 summary）

---

## 14. 演示：当前版本怎么操作

### 14.1 起服务

```bash
node tools/session-serve.mjs --session demo --port 8787
# 页面：http://127.0.0.1:8787/?session=demo
# 需要页面文件时先在仓库根跑 node build.mjs 产出 dist/viewer.html
```

### 14.2 页面上的真实路径（对应 §6 的 11 步）

1. **导入照片**：点 `导入照片 / 清单`（`#open-photos` → 隐藏 `#photo-files`，`src/viewer/template.html:103-104`），选多张 JPG/PNG/WebP 或 `.photos.json`；同内容重复导入会提示「已存在相同内容…未重复创建」。
2. **看照片计数**：`#photo-count`；照片同步到会话（`#photo-sync-hint`）。
3. **点选零件提纠正**：在 3D 视图选中零件 → 侧栏 `#sb-correction-text` 输入 → `提交纠正`（`#sb-correction-send`，`src/viewer/session.js:931-933`）；提交后只显示「已记录，待处理」，状态仍是 `open`。
4. **跑任务**：在会话面板看到「排队中」后点该任务的执行按钮 `[data-task-run]`；完成显示「已执行完成」。**任务成功 ≠ 纠正已应用**——只有真正返回回执的 `photo-revise` 才会把纠正变 `applied`。
5. **下载产物**：产物区显示「当前版本」，点链接 `#sl-artifacts a.sl-link`；链接指向 `/api/artifacts/<id>/file`。换版后旧产物变「旧版本」，默认 409，只有「下载旧版」入口带 `allowStale=1`。
6. **看状态与交付性质**：`#sl-state`（五值 state）+ `#sl-delivery`（`data-delivery=formal|draft`，文案「交付性质：正式交付…」或「草稿预览（非正式交付）——<前三条原因>」）。
7. **刷新 / 恢复**：`#sl-refresh` 重新拉 info/status/corrections；页面模型落后时 `#sl-reload-model`（`src/viewer/session.js:1061-1074`）；恢复提示写在 `#sl-refresh-msg`。
8. **处理 stale 纠正**：页面给两个按钮——「确认仍在」（`POST /api/corrections/confirm`，追加 `superseded`，历史 applied 保留）与「继续处理」（定位零件后重新提交，新 correctionKey）。

### 14.3 命令行等价路径

```bash
node tools/photo-loop.mjs demo inspect     # photo-init / check-photos / 机位判定
node tools/photo-loop.mjs demo validate    # --seam-audit --motion-audit
node tools/photo-loop.mjs demo diagnose --render
node tools/photo-loop.mjs demo diff        # 双门槛
node tools/photo-loop.mjs demo revise --spare '[{"part":"3020","color":15,"qty":1}]'
node tools/photo-loop.mjs demo export
```

（阶段顺序与选项以 `tools/photo-loop.mjs:2176-2208` 的 USAGE 为准。）

---

## 15. 已知限制（不得当成已验证）

1. **GT4 = 4/14 机位**：`check-photos.complete=false`，只能草稿；**没有任何真实「14 机位齐备」素材**跑过正式交付，`formal=true` 只有构造会话（§7.3）。
2. **校准本轮是缓存命中**：`cacheHit=true`、`originalMs=678441` 来自 `full-20261108T210950Z`（该缓存条目带 `sourceRun` 字段，而当前 writer 不写此字段，见 §7.1）；**本轮没有重扫**。且只标定了 1 张（`measured=1 / assumed=3`），`pose.passed=false`。
3. **PDF 只验结构**：页数 / 首页 A4 横向 / 2–4 页尺寸可解析；未核对内容、未实物复拼。
4. **「真实修订」是构造夹具**：2 件模型 + 手写 diagnose（§6.1）；不代表任意真实模型的修订成功率。
5. **照片识别无自动化**：主体框自动、机位初值是 assumed、零件号靠人工闭环（§9）。
6. **期望锚是仓内纯文本**，`bench/` 未入库、无 CI、无签名（§10）。
7. **`/api/status` 的纠正降级是视图层叠加**（`applyCorrectionDowngrade`），`status.json` 文件本身可能仍是旧值；直接读文件的脚本会看到未降级结论。
8. **`superseded` / `stale` 是派生判定**：历史 `applied` 行不改写；某些下游只读 `state` 时仍会看到 `applied`。
9. **连续 applied 的继承只看 sha 链**：链断即判 stale，即使修改实际还在——刻意保守。
10. **`skipped` 白名单只有 `bottom`**（`src/core/core.js:4325`）；放宽需先改拍摄规范与常量。
11. **已知照片集参与过调参**：0.9263 不是盲测成绩。
12. **`dist/viewer.html` 由 01 build 从当前源码重新生成**（`01-build.log`：3819 KB），但我没有做「与上一次产物字节对比」或「逐行核对模板注入」；`out/` 之外的历史 run 目录未全量盘点。

---

## 16. 本轮「未运行 / 未覆盖」的诚实清单

以下事项**本轮没有执行**，结论不得借用：

- 未重跑 4 张全量标定（约 45 分钟）；未产生新的 `calibratePhoto` 计时。
- 未做真实 14 机位齐备拍摄的正式交付；`formal=true` 仅构造契约。
- 未人工翻页核对 PDF 内容；未实物复拼。
- 未跑 `catalog-verify` / 目录迁移类命令（与本切片无关）。
- 未验证 GT4 照片与 v10 模型之外的任何模型；未跑盲测。
- 未新增/修改任何功能代码，未做性能或内存测量。

---

## 17. 附：本文引用的关键文件索引

| 主题 | 文件 |
|---|---|
| 9 步编排与资格字段 | `tools/photo-loop-final-verify.mjs`（STEPS `:88-100`，浏览器 `:293-596`，资格 `:803`） |
| 交付三步 | `tools/photo-loop-delivery-verify.mjs`（calib `:221-347`，pdf `:359-398`，gate `:435-772`） |
| 阶段机与门禁 | `tools/photo-loop.mjs`（`deriveLoopState :424-462`，`evaluateExportGate :1418-1457`，`evaluateDeliveryGate :1475-1510`） |
| 纠正有效性 | `src/core/correction-effectiveness.js`（`:36`、`:54-91`、`:108-149`、`:155-165`、`:183-215`） |
| 会话服务 | `src/core/session-server.js`（status 叠加 `:345-363`，confirm `:443-455`） |
| 页面 | `src/viewer/session.js`（交付标记 `:349-377`，刷新/重载 `:1061-1074`），`src/viewer/template.html:103-104` |
| 机位完整性 | `src/core/core.js`（`PHOTO_SLOTS :4317-4322`，`SKIPPABLE_SLOTS :4325`，`checkPhotos :4353-4406`） |
| 修订边界 | `src/core/photo-revise.js`（头注释 `:1-21`，`RULES :33`，14 对 `:36-51`，门禁 `:619-622`，白名单 `:997`） |
| 视觉门禁 | `src/core/diff.js`（`evaluateStructuralGate :2582-2631`，权重 `:1632`） |
| 期望锚 | `bench/run-photo-benchmark.mjs`（读取 `:604-611`，写锚 `:613-618`/`:715`，拒绝 `:638-676`） |
