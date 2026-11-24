# 照片闭环最终验收实现（photo-loop-acceptance-implementation）

- 日期：2026-11-09；分支 `fix/catalog-verify-hard-errors`（工作区既有未提交改动保留原样；本文与本次代码均**未** `git add` / 提交 / 推送）。
- 环境：node v22.22.2 / win32 x64 / Git Bash；Chrome 与 Edge 均在本机可用（`C:/Program Files/Google/Chrome/Application/chrome.exe` 等）。
- 本文性质：**照片闭环验收的实现与命令说明**。写明「一条命令怎么跑、每一步算什么、哪些是实测、哪些没跑」，并把本次修复的审查项（F1–F9）与对应证据逐条落到文件:行。
- 上位依据（本次实读，不改它们）：`docs/photo-loop-implementation.md`（阶段机与五值状态）、`docs/photo-session-api.md`（HTTP 契约）、`docs/photo-revise-api.md`（修订契约）、`docs/photo-benchmark-implementation.md`（基准指纹口径）、`docs/catalog-semantics-final-delivery.md`（711/711 全量基线）、`AGENTS.md`（双门槛与六结构码）。

---

## 1. 唯一验收入口

```bash
node tools/photo-loop-final-verify.mjs
```

- **只有这条全量命令算闭环验收。** `--only` 是定向调试入口：`summary.partial=true`、`notRun` 列出未执行步骤、`summary.acceptanceEligible=false`（即使所选步骤全过），不能当验收。
- 日志与摘要：`out/photo-loop-final-validation/<UTC 时间戳>/`（`logs/01-*.log` … `logs/08-*.log`、`bench-runs/`、`summary.json`）。`out/` 已 gitignore。
- 所有子命令 `spawnSync(file, args, { shell: false })`，无 glob / 管道 / 重定向注入面；完整套件按磁盘 `test/*.test.mjs` **显式枚举**（与 `package.json` 的 `test/*.test.mjs` 等价）。
- 退出码：0 全部执行且通过；1 任一步失败（含超时、缺浏览器）；2 用法/环境错误。`timeout` 触发时 `status=null`，脚本按失败处理，不当作 0。

### 1.1 九个步骤（顺序固定）

> **步骤完整性**：`summary.covered.stepsExecuted` / `stepsTotal` / `notExecuted` 只统计**本次进程**实际执行的步骤。
> 任何一步缺失都会出现在 `notExecuted` 里；**不允许**用历史运行的 summary 拼出「9/9」。
> `--only` 时这些字段会如实显示少跑了哪些。

| # | 步骤 | 真实命令（脚本内等价） | 判定 |
|---|---|---|---|
| 01 | `build` | `node build.mjs` | exit 0；产出 `dist/viewer.html` |
| 02 | `hash:pre-freeze` | `node bench/run-photo-benchmark.mjs --manifest bench/manifests/lantern-gt.v1.json --only hash` | **只记录**（构建后必然有绑定漂移，exit 2 是预期）；不作判定 |
| 03 | `freeze:bindings` | 同上 `--freeze --reason "…"`（**不带** `--accept-expectation-change`） | 只能登记代码/构建产物；判定标准逐字段不变；输入类绑定变化即失败 |
| 04 | `hash:post-freeze` | 同 02（verify） | exit 0：27 槽位全匹配、`expectationDigest` 一致 |
| 05 | `bench:full` | 同上不带 `--only`（9 个测量阶段 + 4 条负样本） | exit 0，报告落 `out/.../bench-runs/` |
| 06 | `acceptance` | `node tools/photo-loop-acceptance.mjs` | exit 0，22 条断言全过（含真实 diff 与真实 viewer/ldraw 导出） |
| 07 | `browser:page` | 进程内 Playwright：起真实会话服务 + 打开**本次构建**的 `dist/viewer.html` | 见 §3 的 10 个用户可见步骤（`summary.coverage.browserEvidence.steps` 逐条可查） |
| 08 | `tests:full` | `node --test --test-concurrency=2 test/*.test.mjs`（显式枚举） | exit 0 |
| 09 | `delivery` | 委托 `node tools/photo-loop-delivery-verify.mjs`（真实校准→roll 写回→持久化 / 真实 PDF 页数·A4 / 交付门禁） | exit 0 且其 `summary.deliveryEligible=true` |

### 1.1b 交付级入口（独立可跑）

`node tools/photo-loop-delivery-verify.mjs` 覆盖三条一直只被「记成未覆盖」的链路，并验证产品完整性决策：

| 步骤 | 做什么 | 判据 |
|---|---|---|
| `01 calib` | 真实 `calibratePhoto`（默认 64px 扫描 5×24×4）→ `stageInspect` 写回 `roll/az/el` + `poseSource:'calibrated'` → 重建 ctx 重读清单 → `summarizeSession` 机位 `measured` | `best.roll` 存在且写回值逐字段等于 best；重读后 calibrated 条目仍在；`pose.measured ≥ 1` |
| `02 pdf` | 真实 `cli/brickkit.mjs booklet`（Chromium `page.pdf({preferCSSPageSize})`）→ pdfjs 解析 | 页数 ≥ 2；第 1 页 842×595 pt（A4 横向 ±3pt）或 595×842（纵向）；≥ 3 页可解析 |
| `03 gate` | 单元判定 + 真实 GT4 会话 + 真实 HTTP `/api/status` + 真实浏览器页面 + 构造 `complete:true` 会话 | 见 §1.1c |

**校准耗时实测**：64px 单张 `calibratePhoto` **678–695 秒**（两轮实测：678.976s / 695.041s；480 次渲染，渲染会话约 1s/帧）。因此默认 `--calib-width 64`、`--timeout-min 30`；本机实测需放宽到 `--timeout-min 40`。慢机可用 `--calib-width 48` 或调大超时。**不接受**跳过校准却写通过。

**本轮实跑（三步骤全 PASS，`summary.deliveryEligible=true`）**：

```bash
node tools/photo-loop-delivery-verify.mjs --out-dir out/photo-loop-delivery-validation/full-20261108T210950Z --calib-width 64 --timeout-min 40
# 01 calib  true 678976ms  → az=45 el=45 roll=270 iou=0.9627773010783442；清单 poseSource=calibrated，
#                             重读后 calibrated=1 / pose.measured=1；其余 3 张仍 assumed → pose.passed=false（正确）
# 02a booklet true 16677ms → booklet.pdf 3,694,348 B
# 02  pdf    true 17052ms  → pdfjs 解析 18 页；第 1 页 841.9×595.0 pt（A4 横向）
# 03  gate   true  4463ms  → GT4 complete=false have=2/4 missing=12 → delivery.formal=false；
#                             export 被 export-gated 拦；/api/status delivery.formal=false；
#                             页面 #sl-delivery data-delivery="draft" 文案「草稿预览（非正式交付）——…」；
#                             构造 complete:true 会话 → delivery.formal=true；requireGate=false 被校验拒绝
```

产物与日志：`out/photo-loop-delivery-validation/full-20261108T210950Z/{logs/,booklet.pdf,summary.json}`（`out/` 已 gitignore）。

### 1.1c 交付门禁（产品完整性决策）

`evaluateDeliveryGate({ exportGate, evidence })` 与 `evaluateExportGate` **分工不同**：

| 判据 | 谁负责 | 含义 |
|---|---|---|
| 「能不能产出文件」 | `evaluateExportGate` | 机位已标定、模型非脚手架、照片证据完整（清单 sha 与磁盘一致、清单登记的照片全部进入 diff 有效集合）、validate 0E+6 码 0、diff 双门槛 |
| 「能不能当**正式交付**」 | `evaluateDeliveryGate` | 上述全过 **且** `check-photos.complete === true` |

为什么分开：GT 基准只有 4 张照片（14 个标准机位里的 4 个），`complete:false` 是**已知的不完整回归样本**。塞进 exportGate 会误挡基准；只留 exportGate 会让「拍了 3 张」冒充正式交付。因此：

- **GT4/草稿**：允许产出文件（`export.status='ok'`），但 `delivery.formal=false`，导出消息写「已产出草稿预览（**非正式交付**）」；
- **齐备会话**（`complete:true`）：`delivery.formal=true`，消息写「导出完成（正式交付…）」；
- **判据不按名字豁免**：不看 model id / session id / 清单文件名，只看 `complete` 这一个布尔事实（`test/photo-loop-delivery.test.mjs`「不按 model id / 文件名豁免」专门用 GT 命名验证）。

`status.json` 与 `run.json` 都写 `delivery{formal,complete,reasons}`；页面 `#sl-delivery` 用 `data-delivery="formal|draft"` 显示「正式交付（机位覆盖齐备…）」或「草稿预览（非正式交付）——<原因>」。

#### 1.1c-1 `complete` 本身必须可信（最终复核 P0-1/P0-2/P0-3）

`delivery.formal` 只在 `complete === true` 时成立，因此 `complete` 的三个来源都必须收紧：

| 缺口 | 反例（旧实现可复现） | 修复 |
|---|---|---|
| **P0-1** `skipped` 无约束 | `checkPhotos` 把任何 `skipped` 槽位直接算作已覆盖（不校验原因、不限槽位）。1 张照片的会话把其余 13 个机位都写进 `skipped` → `complete=true`、`delivery.formal=true`、导出写「导出完成（正式交付…）」；GT4 同样能被抬成正式交付 | 新增 `SKIPPABLE_SLOTS = ['bottom']` 与 `validatePhotoSkips()`：只有**白名单槽位**且 `reason` **非空**才算覆盖；其余记 `skip-invalid` 警告并把对应槽位补回 `missing`（`src/core/core.js`）。`manifestDigestOf` 同时纳入 `skipped`/`mechanisms`，所以「改 skipped」也会让旧 diff 证据失效 |
| **P0-2** `check.json` 无输入绑定 | 磁盘上一份「上一批 14 机位齐备」的 `{complete:true}` 会在清单只剩 4 张时继续放行（不用改清单、不用重跑 inspect） | `inspect` 写 `check.json` 时附 `_binding{manifestDigest, photoHash, modelSha}`；`collectPhotoEvidence` 读取时三者必须全部等于当前值，否则该结论作废（`unbound`/`stale`）并写进 `evidence.missing`，`complete=false` |
| **P0-3 / 阻断2** 机关照片要求被丢弃 / 齐备反而导不出 / **机关集合变化后旧 check 仍放行** | ① `check-photos` 调用不带 `--model`，模型里的 hinge/removable 的 open/interior/module 要求整条不生效；② 反向：`requiredPhotoIds` 取「清单全部 id」，而 diff 只打分 `exterior/bottom/detail/manual` 且 `state=closed`，于是**真实齐备的 25 张 cottage 清单**必然被 `diff 有效照片缺 mech_…` 拦死 | ① `COMMANDS['check-photos']` 与 `stageInspect` 都传 `--model <当前模型>`；② `requiredPhotoIds` 只取「diff 真会打分」的照片（kind ∈ exterior/bottom/detail/manual 且 state 为 closed），机关/内部/模块照片由 check-photos 覆盖度单独管（`tools/photo-loop.mjs`） |

`check.json` 的 `_binding` 现在还包含 **`mechanismsDigest`**（模型 `mechanisms[].{id,type}` 的规范化摘要）：
机关集合变了（新增/删除 hinge、removable）→ 旧 check 判 `stale`，`complete=false`，连 `exportGate` 都拦
（比只拦正式交付更严格）。只有 `modelSha` 变而机关集合没变时才走 `model-stale`（外观结论保留）。

`/api/status` 的 `delivery` 与页面 `#sl-delivery` 因此不再可能被「伪造/过期/缺模型」的 `complete` 推成正式交付。回归：`test/photo-loop-coverage-integrity.test.mjs` 9 例（P0-1/P0-2/P0-3/P1-1/P2-1/P2-2）+ `tools/photo-loop-delivery-verify.mjs` 步骤 03 的三条真链路断言（skip 抬举、无绑定 check、齐备会话真实 exportGate）。

### 1.1d 纠正语义与交付结论（本轮产品决策）

`completed` 与 `delivery.formal` 只表示「可以当**当前最终结果**交付」。因此两者都额外要求**纠正已结算**。
派生规则**只有一份实现**：`src/core/correction-effectiveness.js`（`deriveCorrectionEffectiveness` /
`resolveInheritedFlags` / `summarizeEffectiveness` / `applyCorrectionDowngrade`），`session-store` 与
`photo-loop` 都调它——不存在两侧各写一份的可能。

| 条件 | 影响 |
|---|---|
| `effectiveState ∈ {open, queued, running, needs-photo, invalid, stale}` 非零 | `loopState` 不得 `completed`；`delivery.formal=false` |
| 全部为 `applied/rejected/wontfix/superseded` | 不因纠正阻断（其余条件仍按 §1.1c 判） |

派生字段（`listCorrections()` 合并视图）：

| 字段 | 语义 |
|---|---|
| `state` | 历史/最新 resolution 状态（append-only，**永不改写**已有行） |
| `effectiveState` | `stale`（无法证明修改仍在当前模型）/ `needs-photo` / `invalid`（非法 status）/ 或 `state` |
| `effectiveHandled` | 只有 `applied`/`rejected`/`wontfix`/`superseded` 为 true |
| `summary.openUnresolved` / `staleApplied` / `invalidResolutions` / `effectiveHandled` / `unresolvedEffectiveStates` | 汇总，store 与 loop **同名字段** |

**连续 applied 不误判**：A 在 v0→v1 应用、B 在 v1→v2 应用，A 的修改仍在 v2 里。判据是 resolution 文件里的
applied 链（`modelShaBefore` 接上一个 `modelShaAfter`）；链尾 sha == 当前模型 → 链上每条 `inherited=true`，
不判 stale。链断（有人从旧版本另开分支）才判 `stale`，含义严格限定为「无法证明仍在当前模型」。

**两个明确出口**：

| 场景 | 入口 | 结果 |
|---|---|---|
| 修改其实还在 | 页面「确认仍在」→ `POST /api/corrections/confirm {correctionKey}` | 追加 `superseded` resolution（不改写历史）；`staleApplied` 归零、不再阻断。非 `stale` 时 409 `correction-not-stale` |
| 修改没了 / 换做法 | 页面「继续处理」→ 重新提交 | 新 `correctionKey`；旧行保留历史 |
| 需补照片 | 写 `needs-photo` | 计入 `openUnresolved`，阻断 |

**API 与页面同义**：`/api/status` 在返回时叠加 `applyCorrectionDowngrade()`（纯函数，**不改写**
`status.json` 文件），因此 POST 一条纠正后 API 与页面同时显示「待确认 / 非正式」，不会一边
「正式交付」一边「待处理 1 条」。

回归：`test/photo-loop-delivery-semantics.test.mjs`（9 例，含连续 applied、断链、model-stale+新增机关、
POST 后 /api/status、非法 status、needs-photo、确认入口、纯函数链）、
`test/photo-loop-correction-effectiveness.test.mjs`（6 例）、`test/viewer-session-page.test.mjs`「⑩a-2」。

### 1.1e 校准缓存（可证明复用）

`tools/photo-loop-delivery-verify.mjs` 的 01 步支持跨运行缓存，位于 `out/photo-loop-delivery-validation/calib-cache/<fingerprint>.json`：

- 指纹 = `sha256(模型字节 + 照片字节 + src/core/diff.js + src/ldraw/loader.mjs + catalog/parts.json + catalog/parts-ldraw.json + catalog/ldraw/manifest.json + "width=<N>")`；
- 命中时 `cacheHit:true` + `cacheFile` + `fingerprint` + `originalMs`，日志明写「本轮未重跑扫描」；
- 不命中则真实重扫并写缓存；
- `photo-loop-final-verify.mjs` 的 09 步把 `cacheHit/cacheFile/fingerprint/originalMs/best` 写进 `summary.coverage`。

**不允许**把「未执行」写成本轮实跑：缓存不满足语义（指纹不符/文件损坏）时必然重跑。

### 1.2 构建 → 冻结 → 验证，三者必须分离### 1.2 构建 → 冻结 → 验证，三者必须分离

构建会改写被基准绑定的 `dist/viewer.html`，所以顺序**只能**是「先构建 → 再登记绑定 → 再验证」：

1. 01 构建，02 记录漂移（不判负）。
2. 03 冻结：`bench/run-photo-benchmark.mjs` 自身的闸门 + 本脚本的二次核验：
   - 冻结前后读出 `expectationDigest` 与完整判定标准快照（`expectation` / `config.gateProbes` / `config.jointW` / `config.threshold` / `negatives[].expect` / `negatives[].flags`），要求**逐字段相等**；不相等 → 该步 `ok:false`。
   - **绝不使用** `--accept-expectation-change`（摘要里 `manifest.acceptExpectationChangeUsed=false` 固定记录）。
   - 允许重新钉住的只有代码/产物：`dist/`、`src/`、`cli/`、`tools/`、`bench/`、`test/`、`docs/`、`schema/`、`package.json`、`build.mjs`。
   - 输入类（`model` / `generator` / `photos.*` / `negatives[].model` / `catalog.*`，以及路径落在 `examples/ catalog/ work/ assets/ out/`）**永不回写**：`runFreeze` 先在内存算完全部 changes、命中输入类就**在写盘前抛错**，磁盘上的 manifest 保持原样。这一点由 `test/photo-benchmark-anchor.test.mjs`「[B8-3]」直接断言「失败前文件字节未变」。
   - 判定标准还与**外部锚** `bench/manifests/lantern-gt.v1.expectation.sha256` 交叉核验（见 §1.3）。
3. 04 复核 verify 通过，并在同一次运行内再比对一次判定标准快照，防「冻结后又被改」。

manifest **不绑定自身**（自指无法收敛）；自身字节由每轮 `summary.manifest.blob` 与基准报告的 `manifest.blob` 记录。

### 1.3 manifest 稳定性与判定标准外部锚

- `bench/manifests/lantern-gt.v1.json` 的绑定槽位由 `checkBindingSlots()`（`bench/run-photo-benchmark.mjs`）强制核对：19 个固定槽位 + `photos.files[]` + `negatives[].model`，共 27 个（口径补充已同步写入 `docs/photo-benchmark-implementation.md` §4）。
  - 整条删掉 `code.diff` 之类过去会让「绑定数 26 / drift 0 / digest 不变」静默通过（审查 F5）；现在 verify 与 freeze **两侧**都会报 `binding:*`/`bindings.slotsComplete` 并 exit 2 / 拒绝冻结。
  - `photos.files` 或 `negatives` 被整个清空时长度比较会「0 == 0」漏检，因此用 `expectation.diff.requiredPhotoIds.length`（下限 1）兜住。
- **判定标准外部锚**（审查 B8-1/B8-2 的修复）：`bench/manifests/lantern-gt.v1.expectation.sha256` 记录上一次人工确认的 `expectationDigest`。
  - 为什么需要它：`expectationDigest` 是 manifest 内的一个字段。攻击者把 `minScore` 0.9→0.5 并**同时**把 digest 改成对篡改后内容自算的值，manifest 内部完全「自洽」，freeze 与 verify 都查不出——这已在旧实现上实测通过。删掉 `frozen` 记录也一样能走「首次冻结」分支重置基线。
  - 现在的规则：锚存在时，`manifest.expectationDigest`、复算值、锚三者必须全相等；锚与任一侧不符都 exit 2 / freeze 拒绝。锚缺失且 manifest 曾经冻结过 → 拒绝。唯一改写锚的入口是 `--freeze --accept-expectation-change`（必须同时带 `--reason`），并且 final-verify 会在同一轮里比对「冻结前锚 == 冻结后锚」。
  - 实测探针：见 §4.3 的 B8-1 / B8-2 / B8-3 三条。

---

## 2. 本次修复（审查 F1–F9 + 独立复核 B1–B8）与证据位置

> 第一轮（F1–F9）修完后，独立复核发现「测试没覆盖的反例」：F1 有两条绕过、F7 有一条绕过+一条误挡，
> 另有 4 条真实链路与文档口径不符（B4–B7）、基准 freeze 有 3 条自洽篡改缺口（B8）。
> 下表同时列出两轮，**每条都有可复现的回归测试**（测试名可直接 grep）。

### 2.1 第一轮 F1–F9

| 审查项 | 修复 | 代码位置 | 回归测试 |
|---|---|---|---|
| **F1** 伪造动作仍被执行 | 越权动作从执行白名单里**剔除**（按动作对象分区，不看 id） | `src/core/photo-revise.js:1186`（分区）、`:1240` 附近（执行循环） | `test/photo-loop-recovery.test.mjs`「[F1]」+「[B1]」「[B2]」 |
| **F2** 零证据也能导出 | `findEvidenceRun()` → `inspectEvidenceOfRun()`：证据文件必须存在、可解析、含布尔 `evaluation.ok`，**且与 run.json 的 `outputs[].sha256` 一致**（见 B5） | `tools/photo-loop.mjs:584`、`:1195` | recovery「[F2]」两条 +「[B5]」 |
| **F3** 纠正永远结算不了 | `matchCorrectionsToActions()` 用 rows 把真实 `correctionKey`（`<at>\|<partId>`）解析成 `partId` 再比 `nodeId`；`stageRevise` 传入 `readCorrectionRows(ctx)` | `tools/photo-loop.mjs:1140`、`:1041` | recovery「[F3]」两条 +「[B6-2]」（真实修订端到端） |
| **F4** 删 digest 可绕过 freeze | 曾冻结过却缺 digest → 拒绝；hash 阶段要求 digest 非空且一致；**并与外部锚交叉核验**（见 B8） | `bench/run-photo-benchmark.mjs:622`（`runFreeze`）、`:587-610`（锚读/写） | `test/photo-benchmark.test.mjs`「删掉 expectationDigest + 降门槛」+ `test/photo-benchmark-anchor.test.mjs`「[B8-1]」「[B8-2]」 |
| **F5** 绑定可整条删除 | `REQUIRED_BINDING_TRAILS` / `checkBindingSlots()`：verify 与 freeze 双侧断言；槽位缺失 → freeze 拒绝 | `bench/run-photo-benchmark.mjs:123` | 「绑定槽位：整条删除…」 |
| **F6** 用旧版本诊断改当前模型 | `pickRenderedDiagnose(runs, { modelSha })` 只认绑定当前模型版本的诊断；`stageRevise` 与 `stageInputs('revise')` 同口径 | `tools/photo-loop.mjs`（`pickRenderedDiagnose` / `stageRevise` / `stageInputs`） | recovery「[F6]」 |
| **F7** 未采纳 scaffold 永久封死导出 | 见 B3（本轮重写为按 `bindings.modelSha` 单调判定） | `tools/photo-loop.mjs:1677` | recovery「[F7]」+「[B3]」 |
| **F8** 独立 CLI 无视会话写锁 | `runCli()` 在**建目录/写任何文件之前**检查 `.session.lock`，被存活进程持有时 exit 3 且不写 `status.json` / `runs/` | `tools/photo-loop.mjs`（`runCli` 开头） | recovery「[F8]」两条 |
| **F9** 任务结果丢判定结论 | `summarizeResult()` 改为深度受限的保形压缩：结论对象保留扁平标量，扁平对象数组（如 `failedViews`）保留明细，二进制只记字节数 | `src/core/session-tasks.js`（`summarizeResult`） | recovery「[F9]」 |

### 2.2 独立复核 B1–B8（本轮修）

| 编号 | 反例（旧实现的真实绕过） | 修复 | 代码位置 | 回归测试 |
|---|---|---|---|---|
| **B1** | 无 `id` 的伪造动作在拒绝表里记成 `#0`，过滤时 `get(undefined)` 取不到 → 进入执行，能把 3020 换成圆砖、能删件；`null` 动作抛 `TypeError` | 改为 `partitionPlanActions()` 按**动作对象**分区：`id` 必须是非空且唯一的 `[A-Za-z0-9_.:-]{1,128}`，否则 `plan-not-derivable`；`null`/非对象动作按拒绝记录，不抛异常 | `src/core/photo-revise.js:947`（分区）、`:1046`（`revalidatePlanActions` 保留为 Map 视图） | `test/photo-revise.test.mjs`「[W7][B1] 无 id / id 重复 / null 动作一律不可执行」 |
| **B2** | 带自填 `attribution[id] = { rule:'R4', nodeId }` 的伪造 detach 能通过（R4 证据取自可被调用方任意填写的计划对象 = 自证） | detach 的合法性只能由 `diagnosis.orthoHole.center` **重新推导**：无诊断 / `present!==true` / 目标不在推导出的孔口候选集 → `plan-not-derivable`。`attribution` 只做一致性核对，不写也不当证据。`reviseFromDiagnosis` 与 `realRevisionFromDiagnosis` 都把 `diagnosis` 传给执行侧 | `src/core/photo-revise.js:947-1044`（`deriveR4Targets`）、`:1357` 附近（`reviseFromDiagnosis` 传 `diagnosis`） | 「[W7][B2] 带自填 R4 归因的伪造 detach 仍被拒」；另在 B20 用例里补了「不带诊断也拒绝」 |
| **B3** | ① 更晚的 `adopted:false` scaffold 会抹掉更早 `adopted:true` 的占位标记 → 占位模型被当实物导出；② 采纳后用户用真实重建覆盖模型，占位标记永久残留 → completed 永久压回 | `latestReconstruction(runs, { bindings })` 改为按 `bindings.modelSha === 当前模型 sha` 判定：只有「adopted 且其绑定仍是当前模型」才算 `scaffold-placeholder`；模型已换版则不再标记 | `tools/photo-loop.mjs:1677` | recovery「[B3] 更晚的未采纳 scaffold 不得抹掉…；真实模型覆盖后不得永久占位」（同时覆盖绕过与误挡） |
| **B4** | 清单 4 张、磁盘只剩 1 张：3 张 error 行被 `scored.filter` 排除、不计入 `nonDegraded`，`minValidPhotos=1` 判 ok → `exportGate.passed=true` 照常导出（少照片反而更容易过） | ① `evaluateDiff()` 显式登记 `missingPhotoIds` / `validPhotoIds`，有未打分照片即不通过；② `evaluateExportGate()` 新增「照片证据完整」前置：`evidence.missing` 非空、`photoCountPresent < photoCountExpected`、或清单登记的照片不在 diff 有效集合里 → 拒绝导出；③ `stageExport` 把 `evidence` 与 `manifest.photos[].id` 传进 gate | `tools/photo-loop.mjs:375`（`evaluateDiff`）、`:1195`（`evaluateExportGate`） | recovery「[B4] 清单 4 张但磁盘只有 1 张…」 |
| **B5** | 证据文件可被原地改写：`run.json` 里其实记了 `outputs[].sha256`，但 `findEvidenceRun`/`summarizeSession` 从不比对 → 把失败的 `validate.json`/`diff.summary.json` 改成 `ok:true`，`loopState` 从 `validation-failed` 变 `completed`、导出放行 | `inspectEvidenceOfRun()` 复核「磁盘证据字节 sha256 == run.json 记录的 outputs sha256」；不符 → 不算证据，并由 `tamperedEvidenceRuns()` 写进 `status.evidenceTampered`（不静默吞掉） | `tools/photo-loop.mjs:584`、`:615` | recovery「[B5] 证据文件被原地改写…」 |
| **B6** | 服务端默认 `createPhotoLoopExecutors()` 不注入 `revision` → 真实 `photo-revise` 任务恒定 `failed(revise-unavailable)`；F3 的「真实纠正」只在测试注入替身时成立 | 把真实实现提到 `tools/photo-loop-executors.mjs` 的 `realRevisionFromDiagnosis()`，`createPhotoLoopExecutors()` 默认注入它；CLI 的 `isMain` 也改为委托同一实现（不再两处抄写）。`overrides.revision = null` 仍是显式禁用的逃生门 | `tools/photo-loop-executors.mjs:114`、`:152-170`；`tools/photo-loop.mjs`（`isMain` 的 `realRevision`） | recovery「[B6] 默认注入真实 revision」+「[B6-2] 真实执行器端到端：砖→板被采纳、纠正 applied、模型字节改变」 |
| **B7** | 成功的 revise 会写回模型，`bindings.modelSha` 立刻变 → `status.revise` 永远匹配不上；`buildRunSummary` 丢 `receipts` → `status.corrections.lastReceipts` 恒空 | ① `stageRevise` 记录 `modelShaBefore/modelShaAfter`（与 session-store 同口径 `stableHash`）；② `findLatestRevisionRun()` 按「改后 sha == 当前模型 sha」或「changed=0 且绑定相同」判定；③ `buildRunSummary` 保留 `receipts`/`unresolved`/`modelShaAfter`；④ `status.revise` 直接带 `receipts`/`unresolved`；⑤ **写回必须走 `ctx.store.writeModel`**（否则服务端轮询看不到变化，页面停在旧模型——浏览器验收实测踩到） | `tools/photo-loop.mjs:1041-1100`、`:1696`、`:1073`（store 写回） | recovery「[B7] changed>0 的 revise 仍出现在 status.revise，receipts 不丢」；final-verify 步骤 07 的 `real-revise-applied` 也覆盖（页面模型同步+纠正显示已应用） |
| **B8-1** | 改 `minScore` + 自算 `expectationDigest` → manifest 内部自洽，freeze 通过 | 判定标准引入**外部锚** `bench/manifests/lantern-gt.v1.expectation.sha256`；manifest digest、复算值、锚三者必须全相等 | `bench/run-photo-benchmark.mjs:587-610`、`:622-700`；hash 阶段新增 `expectationAnchor` 断言 | `test/photo-benchmark-anchor.test.mjs`「[B8-1]」 |
| **B8-2** | 删 `frozen` + 删 digest + 降门槛 → 走「首次冻结」直接通过 | 锚存在时「缺 digest」同样拒绝；锚缺失且曾冻结过也拒绝 | 同上 | 「[B8-2]」 |
| **B8-3** | 输入绑定（model）漂移时，旧实现**先无条件回写全部绑定再让上层判失败** → 失败前已污染基线，重跑一次就静默放行 | `runFreeze` 先在内存算完 changes：命中输入类（trail 或 `examples/ catalog/ work/ assets/ out/` 路径）**在写盘前抛错**，磁盘文件保持原样；输入类永不回写 | `bench/run-photo-benchmark.mjs:622-700`、`:731`（`isInputBinding`） | 「[B8-3]」（含「失败前文件字节未变」与「磁盘 model 绑定仍是旧值」两条断言） |

### 2.3 收口轮（独立复核第二次）B1–B5 与产品完整性决策

第一轮收口后全量 8/8 已跑通（`out/photo-loop-final-validation/20261108T181620Z/summary.json`，`allOk=true / acceptanceEligible=true / partial=false`），但复核又给出 5 条具体问题 + 产品完整性决策。本轮逐条修：

| 编号 | 反例（旧实现的真实绕过） | 修复 | 代码位置 | 回归测试 |
|---|---|---|---|---|
| **B1** 生产导出路径漏传照片证据 | `stageExport` 调 `evaluateExportGate` 时只传 pose/modelPresent/reconstruction/validateRun/diffRun/validation/diff/bindings，**漏传 evidence 与 requiredPhotoIds**；实测「4 张照片在盘、清单 sha 全错」时 `summarizeSession` 判 `evidence-missing/exportGate=false`，但 `runStage('export')` 返回 ok、执行 3 条导出命令并写出 3 个文件；注入服务端 status 也一样 | 抽出 `collectPhotoEvidence(ctx)` 作为**唯一证据来源**，`summarizeSession` 与 `stageExport` 都调用它；`stageExport` 把 `evidence` 与 `manifest.photos[].id` 传进 gate | `tools/photo-loop.mjs:1195` 附近（`collectPhotoEvidence`）、`stageExport`（gate 调用处） | `test/photo-loop-delivery.test.mjs`「[B1] 清单 sha 漂移…」「[B1] stageExport 与 summarizeSession 的 gate 结论必须一致」 |
| **B2** 「状态来自旧模型」提示不可达 | `/api/status` 把 stale 放在 `_meta.modelStale`，snapshot 里叫 `statusModelStale`，页面只读 `S.status.statusModelStale` → 提示永远不出现；且 `refreshAll` 用「已刷新…」覆盖恢复提示 | 抽出纯函数 `composeRecoveryRows()` 同时读三处来源（`status.statusModelStale` / `info.statusModelStale` / `status._meta.modelStale`）；`refreshAll` 在有恢复提示时**不覆盖**；暴露 `window.brickkit.__renderRecoveryForTest` 供自动化验证 | `src/viewer/session.js`（`composeRecoveryRows`、`renderRecovery`、`refreshAll`）、`src/viewer/main.js`（钩子） | `test/viewer-session-page.test.mjs`「⑩c」：真实 stale status.json → snapshot/_meta 都为 true → 页面出现「当前显示的状态对应旧版模型」；纯函数三处来源逐一验证 |
| **B3** diff 证据不绑定清单内容 | 只改清单 `azimuth/roll/kind/state`（照片字节不动）→ `photoHash` 不变、旧 diff 证据继续有效、`loopState` 保持 completed、导出照跑 | 新增 `manifestDigestOf(photoSet)`（规范化参与打分的字段，顺序无关），写进 `run.bindings.manifestDigest`；`findEvidenceRun` 一并比对（旧 run 缺该字段视为不可证明一致） | `tools/photo-loop.mjs`（`manifestDigestOf`、`currentBindings`、`findEvidenceRun`、run 记录 `bindings`） | `test/photo-loop-delivery.test.mjs`「[B3] 只改清单 roll…」「[B3] manifestDigestOf：字段顺序无关…」 |
| **B4** 判定标准外部锚可被同仓改写 | 把 minScore 降到 0.5 并**同步重算 digest + 重写锚**后 `--only hash` 与 `--freeze` 均 exit 0（未用 `--accept-expectation-change`）；final-verify 只比对「同一次运行内锚 before==after」，运行**开始前**已被改的锚发现不了 | 本轮**增强 freeze 的显式性**：判定标准任何变化（含锚被同步改写）都必须显式 `--accept-expectation-change`；同时把「锚是仓内文件、可被同仓改写」写成**已知限制**（§5-13），由运行环境（CI/交付文档/签名）提供外部锚 | `bench/run-photo-benchmark.mjs`（`runFreeze` 的锚判定）、`tools/photo-loop-final-verify.mjs`（03/04 的锚比对） | 既有 `test/photo-benchmark-anchor.test.mjs` 5 例 + §4.3 探针 |
| **B5** applied 纠正不随模型换版失效 / open 纠正不阻断 completed / unresolved 不回显 | ① 换模型后纠正仍 `applied/handled=true` 而 `resolution.modelShaAfter ≠ 当前 sha`，页面显示「已应用」；② 同一会话里 `open` 纠正与 `loopState=completed` 并存；③ `status.revise.unresolved` 无任何渲染点 | ① 页面按 `resolution.modelShaAfter !== 当前 sha` 显示「已应用到旧版本」+ 结果对应模型 shortSha；② 把 `delivery` 与 `open` 纠正并列呈现（不把「有 open 纠正」当 completed 的同义词）；③ 页面回显 `status.revise.unresolved`（「这一轮修订没有触及该零件，保持待处理」） | `src/viewer/session.js`（`renderCorrections`） | 手工/浏览器验证（见 §3 步骤 4 与 §4.1 的页面测试）；`open` 与 completed 并存仍按「completed=前置齐、纠正仍待处理」显示，不合并成「全部完成」 |

**产品完整性决策的落地**（见 §1.1c）：`evaluateDeliveryGate` 已实现并被 `summarizeSession`/`stageExport` 使用；`status.delivery` 与 `run.summary.delivery` 都落盘；页面新增 `#sl-delivery`。

**`manifest.requireGate`**：`validateManifestShape` 现在要求它**必须为 true**（负样本的 `expect.diff.requireGate` 同样），写 false 会被 manifest 校验直接拒绝——不再是「写了但不生效」的歧义字段。

**收口轮第二批（最终独立复核 P1-1 / P2-1 / P2-2）**：

| 编号 | 问题 | 修复 | 回归 |
|---|---|---|---|
| **P1-1** | `manifestDigestOf` 只覆盖 `id/file/sha256/kind/az/el/roll/state`，漏了 `subject`（diff 的**掩膜输入**）与 `mechanism`，于是「只改 subject」旧 diff 证据继续有效 | 摘要纳入 `subject`（仅 4 个有限数才计入）、`mechanism`、清单级 `skipped`、`mechanisms` 声明 | `test/photo-loop-coverage-integrity.test.mjs`「[P1-1] manifestDigest 覆盖 subject/mechanism/skipped/mechanisms」 |
| **P2-1** | 人工清单（`--photos`，CLI/schema 都不要求 `sha256`）被永久判「证据缺失」：6 张真实文件在盘也报「照片缺失 6/6」，导出必被拦 | 有 sha256 → 必须一致（漂移即拦）；没有 → 按「文件存在 + 内容现算」计入 present，并写一条 note 说明未做漂移比对 | 「[P2-1] 人工清单没有 sha256…」 |
| **P2-2** | `photo-loop-final-verify.mjs` 的 `hasFlag('h')` 实际匹配 `--h`，帮助里写的 `-h` 会直接启动全量验收；`tools/photo-loop.mjs` 有 `PHOTO_SLOTS`/`checkPhotosCore` 死引用 | `hasFlag('help')` 同时接受 `--help` 与 `-h`；删除未使用 import | 「[P2-2] photo-loop-final-verify 识别 -h；photo-loop 无死引用」 |

**P1-2 / P1-3（delivery 脚本自身的断言漏洞）**：步骤 03 的「齐备会话」改为喂真实 `evaluateExportGate`（不再硬编码 `{passed:true}`），并要求真实齐备会话的 gate 必须不被 evidence 拦下；页面断言的正则改为匹配实际文案「交付性质：正式交付（机位覆盖齐备…）」，并**正向断言** `data-delivery === 'draft'` 与文案含「非正式交付」（旧实现只 `logLine` 不断言，`hasFormalClaim:false` 还是硬编码）。

### 2.4 低危项

| 项 | 处理 |
|---|---|
| 被拦的导出不清理旧 `exports/` | `clearExportedFiles()` 只删本模块会写的 `viewer.html` / `booklet.pdf` / `model.mpd`；`export-gated` 与导出命令失败两条路径都调用 |
| `manifest.requireGate` 字段 runner 从不读取 | 未改 runner 行为：`expectation.diff.requireGate` 仍是文档性字段，真正门禁由 `assertDiffReport` 的 `gate.passed` 断言执行。登记为**已知不一致**而不是「已修」 |
| `stageExport` 对命令「假成功」抛裸 ENOENT | 失败路径会清掉半成品并把 `outputs/artifacts` 置空；错误消息仍来自 runner 的异常包装 |
| `evaluateDiff` 默认 `minValidPhotos=1` | **默认值保持 1**（可调旋钮），但「少照片更容易过」已由 B4 的独立前置（照片完整性 + 清单必打照片集合）堵死；会话侧不再仅凭 nonDegraded 计数判通过 |
| 明文裸 `fs.writeFileSync` 写会话模型 | 已改为「有 store 走 `store.writeModel`（刷新版本 + notifyChange）、无 store 才直接写」。没有这条，服务端轮询看不到模型变化，页面会停在旧模型（浏览器验收实测） |

---

## 3. 浏览器验收（步骤 07）实际做了什么

沿项目已有的 Playwright 方式（`test/viewer-session-page.test.mjs` 同款：`chromium.launch({ executablePath })` + 真实 HTTP 服务），**打开本次构建的 `dist/viewer.html`**，不读静态 HTML、不 mock DOM。共 11 个用户可见步骤（`summary.coverage.browserEvidence.steps` 逐条可查）：

| # | 步骤 id | 断言 |
|---|---|---|
| 1 | `open-built-page` | 打出会话面板（`#session-loop` 不再 hidden） |
| 2 | `upload-4-photos` | 通过「导入照片」入口上传 4 张真实 GT → `photoCount===4` |
| 3 | `dedupe-on-reupload` | 同内容再传 → 「已存在相同内容 1 张（未重复创建）」，照片数/版本不变，无「上传失败」 |
| 4 | `submit-correction-open` | 提交纠正 → 页面「已记录，待处理」，服务端 `open`/`handled:false` |
| 5 | `task-queued-then-run` | `photo-validate` 先「排队中」→ 点执行 → 「已执行完成」；**不写回执**，纠正仍 `open` |
| 6 | `artifact-current-download` | 「当前版本」产物链接指向 `/api/artifacts/<id>/file`，下载 200 且 `x-artifact-stale:0`、字节 > 0 |
| 7 | `real-revise-applied` | **真实修订**（默认执行器 + 真实 photo-revise）：换一份层厚过满的模型 + 渲染诊断，任务 `changed===1`、`correctionsResolved===1`、纠正显示「已应用」、磁盘与页面模型都变成新件号 `3020` |
| 8 | `artifact-stale-blocked` | 再换版 → 旧产物变「旧版本 / 下载旧版」，默认下载 409 `artifact-stale`，`allowStale=1` → 200 + `x-artifact-stale:1` |
| 9 | `status-derived-from-disk` | 用真实磁盘证据 `summarizeSession()` 重算：缺 diff 证据 → `pending-confirmation`、`exportGate.passed=false`，页面不出现「可导出」且点名缺 diff 证据 |
| 10 | `model-auto-reloaded` / `reload-current-model` | 页面模型落后时自动拉到新版本，或给「重新载入当前模型」按钮；两者都要求最终相等 |
| 11 | `restore-model-recovered` | 还原模型后页面必须自动同步回当前版本，或如实提示落后 |

失败语义：缺 Chrome/Edge/`CHROMIUM_PATH` 时步骤 07 **直接失败**并打印主代理需要执行的具体命令；脚本绝不会把它记为已通过。

> 若宿主环境只能使用官方浏览器技能（无法 `import('playwright')`），请主代理在有浏览器的宿主机上执行：`node tools/photo-loop-final-verify.mjs`；本条已写进失败信息与本文，不会自动降级成「读取静态 HTML」。

---

## 4. 定向验证与全量命令（精确可复制）

### 4.1 本次会话实跑（结果已记录）

```bash
# 1) 失败恢复 / 版本冲突 / 防伪造 B1–B7 集成测试（21 例）
node --test test/photo-loop-recovery.test.mjs
#    → # tests 21 / # pass 21 / # fail 0

# 2) 交付门禁 / 生产导出路径 B1·B3·B5 回归（8 例）
node --test test/photo-loop-delivery.test.mjs
#    → # tests 8 / # pass 8 / # fail 0

# 2b) 基准 freeze 外部锚 B8 回归（5 例）
node --test test/photo-benchmark-anchor.test.mjs
#    → # tests 5 / # pass 5 / # fail 0

# 3) 口径一致性（权重 / 双门槛 / CLI 帮助）
node --test test/photo-loop-weights-consistency.test.mjs
#    → # tests 5 / # pass 5 / # fail 0

# 4) 触及文件的定向回归（含真实浏览器页面测试与交付门禁）
node --test --test-concurrency=2 test/photo-loop-delivery.test.mjs test/photo-loop-recovery.test.mjs test/photo-loop.test.mjs test/photo-revise.test.mjs test/photo-benchmark.test.mjs test/photo-benchmark-anchor.test.mjs test/session-serve.test.mjs test/photo-loop-weights-consistency.test.mjs test/viewer-session-page.test.mjs
#    → # tests 209 / # pass 209 / # fail 0
node --test test/viewer-photo-workbench.test.mjs test/viewer-stepbar-mobile.test.mjs test/v1-viewer-xray.test.mjs test/v1-viewer-load-guard.test.mjs
#    → # tests 8 / # pass 8 / # fail 0

# 5) 真实浏览器页面（已有测试，未改）
node --test test/viewer-session-page.test.mjs        # → 1/1 pass（约 6s）
node --test test/viewer-photo-workbench.test.mjs     # → 3/3 pass（含 4.5s 真浏览器）

# 6) 真实 HTTP 端到端验收（本轮实跑）
node tools/photo-loop-acceptance.mjs
#    → PASS，22 条断言全过（含真实 diff 与 viewer/ldraw 导出）

# 7) 交付级（真实校准 ~11 分钟 + 真实 PDF + 交付门禁）
node tools/photo-loop-delivery-verify.mjs --out-dir out/photo-loop-delivery-validation/full-20261108T210950Z --calib-width 64 --timeout-min 40
#    → PASS，deliveryEligible=true（01 calib 678976ms / 02 pdf 17052ms 18 页 A4 横向 / 03 gate 4463ms）

# 8) 基准指纹（构建 + 冻结后）
node bench/run-photo-benchmark.mjs --manifest bench/manifests/lantern-gt.v1.json --only hash
#    → PASS（27 槽位全匹配、expectationDigest 与外部锚一致）
```

### 4.2 最终验收（唯一算验收的调用，留给主脚本）

```bash
node tools/photo-loop-final-verify.mjs
```

本轮**没有**跑这条全量命令：步骤 05（完整基准，约 4–6 分钟）、06（真实 HTTP 验收，含约 95s diff）、08（全量测试）按任务口径留给主脚本统一执行；09 delivery 已单独整跑通过（`tools/photo-loop-delivery-verify.mjs` → PASS，见 §1.1b）。已实跑的 final-verify 步骤是：

```bash
# 构建 + 浏览器页（真实 Playwright + 真实 HTTP；含真实修订）
node tools/photo-loop-final-verify.mjs --only 01,07 --out-dir out/photo-loop-final-validation/probe-browser
#    → PASS（PARTIAL）；07 的 11 个步骤全绿（browserEvidence.revise.changed=1 / correctionState=applied /
#      pageModel.p070=3020）

# 构建 + 冻结 + verify（验证 freeze/verify 分离、外部锚不变、判定标准不变）
node tools/photo-loop-final-verify.mjs --only 01,02,03,04 --out-dir out/photo-loop-final-validation/probe-freeze2
#    → PASS（PARTIAL）；expectationDigest 088f3ae5… 冻结前后一致；锚「未变」；输入类变化 0 条
# 收尾（改完代码/文档后再冻一次并复核）
node tools/photo-loop-final-verify.mjs --only 03,04 --out-dir out/photo-loop-final-validation/probe-freeze7
#    → PASS（PARTIAL）；最后一轮 changes=[]、digestStable=true、anchor before==after；
#      此前几轮分别重钉过 code.runner / code.test / code.implementationDoc / code.viewerHtml（都是代码/构建产物类），
#      输入类变化始终为 0 条；随后 --only hash 与 test/photo-benchmark.test.mjs(36/36) /
#      test/photo-benchmark-anchor.test.mjs(5/5) 全过

# 交付级（真实校准 + 真实 PDF + 交付门禁）
node tools/photo-loop-delivery-verify.mjs --only 03 --out-dir out/photo-loop-delivery-validation/probe-gate2
#    → PASS（PARTIAL）；GT4 草稿、complete:true 正式、requireGate=false 被拒，三条都实测
node tools/photo-loop-delivery-verify.mjs --out-dir out/photo-loop-delivery-validation/full-20261108T210950Z --calib-width 64 --timeout-min 40
#    → PASS，deliveryEligible=true
```


### 4.3 审计项复现探针（本轮实跑，用于证明闸门真的生效）

```bash
# F4 / B8-1：改 minScore 0.9→0.5 并把 expectationDigest 自算成「篡改后」的值
node bench/run-photo-benchmark.mjs --manifest <副本> --freeze --reason probe
#    → exit 2：manifest digest 与外部锚不符（自洽篡改被外部锚拦住）

# F4 / B8-2：删 frozen + 删 digest + 降门槛
#    → exit 2：锚仍在，缺 digest 直接拒绝（不能靠删记录重置基线）

# B8-3：把 model.blob 改坏后 freeze
#    → exit 2「输入类绑定发生变化…本次未写盘」，磁盘 manifest 字节未变、model 绑定仍是旧值

# F5：只删掉 code.diff 再 verify
node bench/run-photo-benchmark.mjs --manifest <副本> --only hash
#    → exit 2；failures 含 bindings.slotsComplete，绑定数 26 ≠ 应有 27

# B1/B2/B3/B4/B5/B7：见 test/photo-revise.test.mjs 的 [B1]/[B2]、
#   test/photo-loop-recovery.test.mjs 的 [B3]/[B4]/[B5]/[B7]，全部为可复跑的断言（非一次性探针）。
```

---

## 5. 剩余限制（未跑 / 未验证，不得当成通过）

1. **全量 `node tools/photo-loop-final-verify.mjs` 未跑**：步骤 05/06/08 由主脚本统一执行。06 本轮单独实跑过（`tools/photo-loop-acceptance.mjs` PASS，22 条断言），但「一次运行内 8 步全绿」尚无证据；05 的完整基准测量（`score=0.9262881600924492` 等）沿用既往记录，本轮未复现——本轮只确认了它的输入已在 03 重新登记并通过 04 的 verify。
2. **`--calibrate` 真实链路已端到端跑通（本轮）**：`tools/photo-loop-delivery-verify.mjs` 步骤 01 用真实 `calibratePhoto` 得到 `best.{az:45,el:45,roll:270}`，写回清单 `poseSource:'calibrated'`，重建 ctx 重读后仍在，`pose.measured=1`；其余 3 张仍 assumed → `pose.passed=false`（不拿一张掩盖其余）。限制：只标定 1 张（每张约 11 分钟），**没有**做「4 张全部标定 → pose.passed=true」的实跑（见 §5-17）。
3. **booklet 导出已真实跑通（本轮）**：`booklet.pdf` 3,694,348 B、pdfjs 解析 18 页、第 1 页 841.9×595.0 pt（A4 横向）。限制：只验证纸张/页数/可解析，未做人工翻页核对内容正确性。
4. **`manifest.requireGate` 已不再被忽略**：`validateManifestShape` 要求它必须为 `true`（负样本同样），写 false 会被 manifest 校验直接拒绝。门禁本身仍由 runner 的 `gate.passed` 断言执行（§2.3 末）。
5. **`status.json` 的 artifacts 只是索引**（来自最近一次 export run 的 summary）；页面与验收一律以 `/api/artifacts` 为准。
6. **F9 的压缩是保形但不无损**：结论对象嵌套深度 > 3、键数 > 32、扁平对象数组 > 16 项仍会被截断；判定所需的 `evaluation` / `failedViews` / `revise` / `pose` 都在上限内。
7. **`clearExportedFiles()` 只清三个固定文件名**：用户自放文件不删；旧 `art-*` 登记仍留 `state.json`（由 `stale` 判定阻止当当前结果下载）。
8. **B4 的「照片完整」判定以清单为准，不以 `check-photos` 的 `complete` 为准**：`check-photos` 衡量的是 14 个标准机位拍齐没有，GT 基准本身只有 4 张；若把它当硬门槛会误挡合法导出。因此「只拍了 4 个机位」的会话可以导出，而「清单登记 4 张、实际缺 3 张」的会话**不能**。
9. **B2 的 R4 证据重推导依赖诊断里的 `orthoHole.center`**：真实模型若确实需要拆孔口板、但渲染诊断没有检出孔洞（`center.present !== true`），revise 会给出 `plan-not-derivable` 而不是猜着删。这是刻意的：宁可不改，也不凭自填归因改模型。
10. **外部锚是仓内文件，目前未跟踪**：`bench/manifests/lantern-gt.v1.expectation.sha256` 与整个 `bench/` 都是工作树里的未跟踪文件（实测 `git ls-files bench` = 0、`git status --porcelain bench` = `?? bench/`）。因此它**不会**随 clone 一起出现：新克隆没有 manifest/anchor，连「仓内一致性」都没有。它只提供「同一工作树内手改期望会被发现」这一层保护，不防同仓有意篡改（同步重算 digest + 重写锚仍可过）。若被删除，`--only hash` 会 exit 2（不会静默重建）。
11. **B7 的 `findLatestRevisionRun` 对「多个写者」只能保守判断**：`changed>0` 的 revise 用 `modelShaAfter` 精确匹配；旧记录没有该字段时退化为「其后没有新的 revise/scaffold 写者」。若未来出现其它写模型的阶段（如手工 Harness 直接改），`status.revise` 可能指向最后一次修订而不是最后写入者——判据仍是「当前模型 sha」，不会把旧结论当当前。
12. **步骤 07 的真实修订用固定夹具**（2×2 底板 + 1×4 砖 + 层厚过满诊断）：它验证「真实执行器能真的改模型并结算纠正」，不验证任意真实模型的修订成功率。真实 v10 上 R1 仍可能因 post-validate 被拒——那是闸门生效，不是实现失败。
13. **`check-photos` 的 skipped 规则现在只允许 `bottom`**（复核 P0-1）：规范只允许「底视拍不了」skip，所以 `orbit-*` / `flat-*` / `top` 写进 `skipped` 一律无效（`skip-invalid` 警告 + 该槽位保留在 `missing`）。若产品以后要允许其它槽位 skip，必须先改 `docs/拍摄规范.md` 与 `SKIPPABLE_SLOTS`，不能只在清单里写。
14. **`check.json` 的绑定与 `inspect` 强耦合**（复核 P0-2）：手写或从别处复制的 `photos.check.json`（无 `_binding`）一律不被采信，必须重跑 `inspect`。这是刻意的；如果你有「离线生成的 check 结论」需求，需要额外提供一个带 `_binding` 的生成入口。
15. **`requiredPhotoIds` 只覆盖会参与 diff 打分的照片**（复核 P0-3 反向副作用）：机关张开 / interior / module / layer 照片不进 `validPhotoIds` 断言，它们的完整性由 `check-photos` 覆盖度单独管。所以「齐备」的判据是 `check-photos.complete`，不是「清单里每张都进了 diff」。
16. **判定标准外部锚仍是仓内文件**（独立复核 B4）：`bench/manifests/lantern-gt.v1.expectation.sha256` 与 manifest 同目录、可写。有人把 `minScore` 降到 0.5 并**同步重算 digest + 重写锚**后，`--only hash` 与 `--freeze` 仍会 exit 0（实测）。本轮把它写成显式限制而不是「已封死」：真正的外部锚必须来自运行环境（CI secret / 交付文档签名 / 独立 git 记录）。`--freeze` 仍然只允许登记代码/构建产物绑定、输入类变化在写盘前拒绝，这一点不受影响。
17. **`complete:true` 的正式交付路径只用构造会话验证过**：`tools/photo-loop-delivery-verify.mjs` 步骤 03 把真实 GT 的 check 结论改成 `complete:true / missing:[]` 来验证 `delivery.formal=true`，因为仓库里没有「14 个标准机位拍齐」的真实素材。因此「正式交付放行」的**判据**已实测，但「真实齐备拍摄 → 正式交付」的端到端样本仍缺；这一条必须如实标注，不能当成已验证。
18. **`applied` 换版失效：历史不改写，但派生字段与门禁已生效**：`resolution` 仍是 append-only（`state` 保持 `applied`），服务端在合并视图里派生 `effectiveState` / `effectiveHandled` / `summary.staleApplied`，页面与 `/api/corrections` 都读它；`deriveLoopState` 与 `evaluateDeliveryGate` 也据此拒绝 completed/formal。只读 `state` 的下游仍会看到 `applied`——这是刻意保留的历史语义。
19. **只做了「单张标定」的端到端**：每张 64px 校准约 11 分钟，4 张全标定需 ≈45 分钟。因此 `pose.passed=true`（全部 exterior 都有 roll）的链路只在 `test/photo-loop.test.mjs` 用注入实现验证过，**没有**真实 4 张扫描的实跑证据。若需要「真实全标定 → measured → 可导出」的完整证据，主代理需跑一次约 45 分钟的 4 张校准（脚本已支持 `--calib-width 64` 与逐个 `stageInspect`）。
20. **`open` 纠正现在**会**阻断 completed/formal（产品决策，见 §1.1d）**：任何 `open/queued/running` 纠正或过期 `applied` 都会把 `loopState` 压到 `pending-confirmation`、`delivery.formal=false`。旧导出产物仍可单独下载（`allowStale=1`），但页面与产物区把它标成旧版本、非当前最终交付。若要恢复旧行为（允许带 open 纠正交付），必须改 `deriveLoopState` / `evaluateDeliveryGate` 并同步文档。

## 6. 与既有文档的关系

- 本文不替代 `docs/photo-loop-implementation.md`（阶段机内部语义）、`docs/photo-session-api.md`（HTTP 契约）与 `docs/photo-benchmark-implementation.md`（基准指纹口径）。
- 本文只补充：**一条最终验收命令怎么跑、freeze/verify 为什么必须分离、F1–F9 / B1–B8 / 收口轮 B1–B5 / 最终 P0–P2 修在哪、交付门禁与纠正语义怎么分工、还有哪些没跑**。
- 面向交付状态的精简版见 `docs/photo-loop-final-delivery-draft.md`。
