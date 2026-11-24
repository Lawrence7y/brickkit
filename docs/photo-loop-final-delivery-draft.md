# 照片闭环最终交付（草稿）

> **已被正式报告取代**：本轮的 9/9 全绿实跑、基准 0.9263、946/946、校准 cacheHit、PDF 18 页与交付门禁结论，见 `docs/photo-loop-final-delivery.md`。本文保留为历史草稿（正文原文未删；其中 §8-1/§8-14「全量 9 步尚未整跑」与 §5.1「09 的 cache 字段未经一次运行验证」等限制已在正式报告中更新）。

- 日期：2026-11-09；分支 `fix/catalog-verify-hard-errors`；工作区既有未提交改动保留原样，**未** `git add` / 提交 / 推送。
- 本文性质：**最终交付状态说明**。只写「本仓库现在能证明什么、不能证明什么、怎么复跑」，不重复设计动机。
- 更详细的实现与冲突记录见 `docs/photo-loop-acceptance-implementation.md`（本文不复制其内容）。

---

## 1. 一次完整运行的实际结果（本会话实测）

统一入口：`node tools/photo-loop-final-verify.mjs`（9 步固定顺序，全部 `spawnSync(..., { shell: false })`）。

本会话读取的实跑记录：`out/photo-loop-final-validation/20261108T230330Z/`。

| # | 步骤 | 退出码 | 耗时 | 结论 |
|---|---|---|---|---|
| 01 | build | 0 | 448 ms | 产出 `dist/viewer.html` |
| 02 | hash:pre-freeze | 0 | 400 ms | 构建后绑定一致（无需漂移） |
| 03 | freeze:bindings | 0 | 156 ms | `expectationDigest` 088f3ae5… → 一致；锚未变 |
| 04 | hash:post-freeze | 0 | 374 ms | 27/27 槽位匹配 |
| 05 | bench:full | 0 | 226 444 ms | 19 阶段 93 断言全过 |
| 06 | acceptance | **1** | 83 487 ms | 见 §2（已修复，修复后单独复跑 PASS） |
| 07 | browser:page | 0 | 4 983 ms | 11 个浏览器步骤全绿 |
| 08 | tests:full | 0 | 95 638 ms | 全量套件通过 |
| 09 | delivery | 0 | 573 066 ms | 真实校准（552 003 ms，**那轮无缓存**）+ PDF + 交付门禁 |

**9/9 步全部执行**：`summary.json` 的 `commands` 恰好 9 条（`01…09`）、`partial=false`，没有任何一步缺失。整体**进程退出码 1、`allOk=false`、`acceptanceEligible=false`**，仅由 06 一步导致（该 summary 没有顶层 `exitCode` 字段，只有 `commands[].exitCode`）。（该次运行的 summary 生成于本轮新增 `stepsExecuted/notExecuted` 字段之前，因此只有 `commands.length===9` 这一种证据；修复后的运行会额外写出 `covered.stepsExecuted=9`、`notExecuted=[]`。）

---

## 2. 06 acceptance 的失败与修复

失败断言原文（`out/photo-loop-validation/20261108T230718Z/summary.json`）：

> 改模型后重算的状态（reasons=["机位覆盖证据不可用：check-photos 结论与当前清单/照片/模型不一致（清单或照片已变），需重跑 inspect"]）：期望 `pending-confirmation`，实得 `evidence-missing`

根因：上一轮把 `check.json` 的 `_binding` 做成「清单 + 照片 + 模型」三者全等才算有效，于是**只换模型**（清单与照片没变）也会把机位覆盖结论整条作废，进而把 `loopState` 打成 `evidence-missing`。

修复（`tools/photo-loop.mjs` 的 `collectPhotoEvidence`）：分级判定。

| binding 状态 | 判定 | 对 loopState 的影响 |
|---|---|---|
| `manifestDigest` 与 `photoHash` 都一致、`modelSha` 也一致 | `match` | 结论有效 |
| 清单/照片一致，**只有 `modelSha` 变** | `model-stale` | 外观机位结论**仍有效**；只记一条 note「机关照片要求需重跑 inspect」 |
| 清单或照片变 | `stale` | 结论作废，计入 `evidence.missing` |
| 无 `_binding` | `unbound` | 结论作废，计入 `evidence.missing` |

修复后同场景实测（临时会话）：`loopState=pending-confirmation`、`checkBinding=model-stale`、`evidence.missing=[]`。

`node tools/photo-loop-acceptance.mjs` 修复后**单独整跑 PASS**（日志 `out/photo-loop-validation/20261108T233416Z/`，23 条断言 0 失败）。

---

## 3. 产品语义：什么时候能宣称「正式交付」

本轮明确并实现（`deriveLoopState` / `evaluateDeliveryGate` / `summarizeCorrections`）：

**`delivery.formal === true` 需要同时满足：**

1. `exportGate.passed === true`（机位已标定、模型非脚手架、照片证据完整、validate 0E+6 码 0、diff 双门槛）；
2. `check-photos.complete === true`（14 个标准机位齐备；`skipped` 只允许 `bottom` 且必须写 `reason`）；
3. 当前模型版本上**没有未结算的纠正**：`corrections.openUnresolved === 0` 且 `corrections.staleApplied === 0`。

**`loopState === 'completed'` 同样要求第 3 条。** 「未结算」= `effectiveState ∈ {open, queued, running, needs-photo, invalid, stale}` 中任意一个非零。

### 3.1 纠正的「当前有效性」（append-only 历史不改写）

`corrections.resolution.ndjson` 是历史记录，**不**改写已有行。派生规则只有一份实现
（`src/core/correction-effectiveness.js`），`session-store` 与 `photo-loop` 都调它：

| 字段 | 含义 |
|---|---|
| `state` | 历史/最新 resolution 状态（`applied` / `rejected` / `wontfix` / `needs-photo` / `superseded` / …） |
| `effectiveState` | 当前有效性：`stale`（无法证明修改仍在当前模型）、`needs-photo`、`invalid`（非法 status）、或 `state` 本身 |
| `effectiveHandled` | 只有 `applied` / `rejected` / `wontfix` / `superseded` 为 true；其余一律 false |
| `summary.openUnresolved` | 上述「未解决」集合的条数（含 `needs-photo` / `invalid` / `stale`） |
| `summary.staleApplied` | `stale` 的条数 |
| `summary.invalidResolutions` | resolution 里 status 非法的行数 |
| `summary.unresolvedEffectiveStates` | 未解决状态的去重列表（页面/门禁直接展示） |

**连续 applied 不会被误判 stale**（这是本轮的关键修正）：A 的 `modelShaAfter=v1`、B 在
`modelShaBefore=v1` 的基础上把模型推到 v2 时，A 的修改仍在 v2 里。判据是 resolution 文件里的
applied 链：链尾 sha 等于当前模型 → 链上每条都算 `inherited`，不算 stale、不阻断交付。
只有链断开（有人从旧版本另开分支）才判 `stale`——含义严格限定为「无法证明仍在当前模型」，
不是断言「修改丢了」。

### 3.2 未解决纠正的两个明确出口

| 场景 | 入口 | 结果 |
|---|---|---|
| 修改其实仍在当前模型 | 页面「确认仍在」→ `POST /api/corrections/confirm {correctionKey}` | 追加一条 `superseded` resolution（不改写历史 applied）；`staleApplied` 归零、不再阻断 |
| 修改确实没了 / 想换个做法 | 页面「继续处理」→ 选中零件、聚焦输入框后重新提交 | 生成新 `correctionKey`；旧行保留历史，仍以 `stale` 阻断，直到被确认或新纠正结算 |
| 需要补照片证据 | 任务/执行器写 `needs-photo` | 计入 `openUnresolved`，阻断 completed/formal |

`POST /api/corrections/confirm` 只在当前 `effectiveState === 'stale'` 时可用（否则 409 `correction-not-stale`），
不接受任意 status。

页面与 `/api/status` 用**同一组派生字段**：`/api/status` 在返回时叠加
`applyCorrectionDowngrade()`（纯函数、不改写 `status.json` 文件），因此 POST 一条纠正后
API 与页面同时显示「待确认 / 非正式」，不会一边「正式交付」一边「待处理 1 条」。

回归：`test/photo-loop-delivery-semantics.test.mjs`（9 例：连续 applied 继承、断链判 stale、
model-stale+新增机关、POST 后 /api/status、非法 status、needs-photo、确认入口、纯函数链）、
`test/photo-loop-correction-effectiveness.test.mjs`（6 例）、`test/viewer-session-page.test.mjs`「⑩a-2」
（真实浏览器：两个按钮、`确认仍在` 走受控入口并清除阻断、`继续处理` 不清除）。

---

## 4. 完整性与交付门禁的可信来源

以下三条是「不能把不完整照片集抬成正式交付」的硬闸（对应最终复核 P0-1/P0-2/P0-3）：

| 闸门 | 实现 | 反例已被堵住的证据 |
|---|---|---|
| `skipped` 只允许 `bottom` 且 `reason` 非空 | `src/core/core.js` 的 `SKIPPABLE_SLOTS` + `validatePhotoSkips()` | 1 张照片 + 13 个无 reason 的 skipped → `complete=false`、`skip-invalid=12`；GT4 把缺位全写进 skipped → 仍 `complete=false` |
| `check.json` 必须带输入绑定 | `stageInspect` 写 `_binding{manifestDigest, photoHash, modelSha}`；读取时分级校验 | 无绑定旧结论 → 不采信；清单变了 → `stale`；只有模型变 → `model-stale`（外观仍有效） |
| 机关照片要求真的生效，且机关集合变化会让旧 check 作废；`requiredPhotoIds` 只取 diff 打分集合 | `check-photos --model <当前模型>`；`check.json` 的 `_binding` 含 `mechanismsDigest`；`requiredPhotoIds` 过滤 kind/state | 14 外观机位 + cottage 模型 → `complete=false`（报 5 项机关缺位）；真实 25 张 cottage 清单 → `complete=true`，`requiredPhotoIds` 25→16；**加 hinge 后旧 check 判 `stale`（不再是 `model-stale`），exportGate/formal 都被拦** |

`manifest.expectation.diff.requireGate` 现在**显式要求为 true**（负样本同样），写 false 会被 manifest 校验直接拒绝。

---

## 5. 校准与 PDF：真实执行 + 可证明缓存

### 5.1 校准（`tools/photo-loop-delivery-verify.mjs` 步骤 01）

真实 `calibratePhoto`（64 px，5×24×4 扫描）单张耗时实测 **538 s / 552 s / 678 s / 695 s**（四次不同运行，均未命中缓存）。结果：

```
az=45  el=45  roll=270  iou=0.9627773010783442
→ 清单写回 poseSource='calibrated' roll=270 az=45 el=45
→ 重建 ctx 重读：calibrated=1、pose.measured=1
→ 其余 3 张仍 assumed → pose.passed=false（不拿一张掩盖其余）
```

**缓存**：`out/photo-loop-delivery-validation/calib-cache/<sha256>.json`，指纹 =
`sha256(模型字节 + 照片字节 + diff.js + loader.mjs + catalog/parts*.json + catalog/ldraw/manifest.json + "width=64")`。
命中时明确写 `cacheHit:true` + `cacheFile` + `fingerprint` + `originalMs`，并打印「本轮未重跑扫描」；不命中则真实重扫并写缓存。

`final-verify` 的 09 步**已加**代码把这些字段写进 `summary.coverage`（`tools/photo-loop-final-verify.mjs`），但**尚未有一次 09 运行验证它**：被引用的 9 步运行 `20261108T230330Z` 的 09 条目只有 `allOk/deliveryEligible/commands`，那次运行早于这段代码。目前只有 `probe-calib2`（单独跑 delivery-verify）实测了 `cacheHit=true` + 493 ms + `originalMs=678441`。

**限制**：只做过**单张**标定。`pose.passed=true`（全部 exterior 都有 roll）的链路只在注入实现的单测里验证；4 张全标定需 ≈45 分钟，本任务未重复。

### 5.2 PDF（步骤 02）

真实 `cli/brickkit.mjs booklet`（Chromium `page.pdf({ printBackground, preferCSSPageSize })`）→ pdfjs 解析：

```
booklet.pdf  3,694,348 B
18 页；第 1 页 841.9 × 595.0 pt（A4 横向 ±3pt）
前 4 页逐页尺寸可解析
```

**限制**：只验纸张/页数/可解析，**未人工翻页核对内容正确性**，也未做实物复拼。

---

## 6. 期望锚的真实定位

`bench/manifests/lantern-gt.v1.expectation.sha256` 是**仓内一致性保护**，不是独立外部锚：

- 能挡住：手改 `expectation` / `gateProbes` / `negatives[].expect` 而忘记同步 digest；
- **不能**挡住：把门槛改低并**同时**重算 digest + 重写锚（同一仓库内可完成）。本任务没有 CI/签名授权，不引入外部服务，**不宣称**「防同仓有意篡改」。

---

## 7. 精确复跑命令

```bash
# 一次完整 9 步（唯一算验收的调用；约 20–25 分钟，含校准缓存命中）
node tools/photo-loop-final-verify.mjs

# 只跑交付级三步（真实校准 + PDF + 交付门禁）
node tools/photo-loop-delivery-verify.mjs

# 只跑浏览器页面（真实 Playwright + 真实 HTTP）
node tools/photo-loop-final-verify.mjs --only 07

# 只跑构建 → 冻结 → 验证（改完代码后重新登记绑定）
node tools/photo-loop-final-verify.mjs --only 01,02,03,04

# 真实 HTTP 端到端（含真实 diff）
node tools/photo-loop-acceptance.mjs

# 定向回归
node --test --test-concurrency=2 test/photo-loop-coverage-integrity.test.mjs \
  test/photo-loop-correction-effectiveness.test.mjs test/photo-loop-delivery.test.mjs \
  test/photo-loop-recovery.test.mjs test/photo-loop.test.mjs test/session-serve.test.mjs \
  test/viewer-session-page.test.mjs
```

产物与日志一律落在 `out/`（已 gitignore）：

- `out/photo-loop-final-validation/<ts>/{logs/,bench-runs/,delivery/,summary.json}`
- `out/photo-loop-delivery-validation/<ts>/{logs/,booklet.pdf,summary.json}`
- `out/photo-loop-delivery-validation/calib-cache/*.json`

---

## 8. 剩余限制（不得当成已验证）

1. **全量 9 步尚未在「修复后」再整跑一次**：本会话只验证了 06 修复后单独 PASS、09 的 gate 步骤 PASS、07 PASS、03/04 PASS。9/9 单次全绿需主脚本运行。
2. **无真实「14 标准机位齐备」素材**：`complete:true → formal=true` 用构造会话（真实 `evaluateExportGate` 输入）验证，不是实拍齐备。
3. **只有单张标定的端到端**；4 张全标定未做（约 45 分钟）。
4. **PDF 只验结构**（页数/纸张/可解析），未人工核对内容与实物复拼。
5. **期望锚是仓内文件**，不防同仓有意篡改（见 §6）。
6. `applied` 的换版失效只体现在派生字段与页面/门禁，**不改写** `resolution` 历史；若某下游只读 `state` 会看到 `applied`。`superseded` 是追加行，不等于改写原 `applied`。
7. **连续 applied 的继承判定只看 sha 链**：链尾 sha 等于当前模型才算「被继承」。如果有人从旧版本另开分支（链断），前一条会判 `stale`，即使实际上修改还在——这是刻意的保守：宁可要求一次「确认仍在」，也不把「无法证明」写成「已解决」。
8. **`/api/status` 的降级是视图层叠加**（`applyCorrectionDowngrade`，纯函数）：`status.json` 文件本身仍可能是旧的 `completed`，只有经 HTTP/页面读取时才降级。直接读文件的脚本会看到旧值。
9. `check-photos` 的 `skipped` 白名单目前只有 `bottom`；放宽必须先改 `docs/拍摄规范.md` 与 `SKIPPABLE_SLOTS`。
10. 人工清单无 `sha256` 时按「文件存在 + 内容现算」处理，不做漂移比对（会留 note）。
11. `dist/viewer.html` 是构建产物，本轮因验收重新生成并作为 `code.viewerHtml` 重新登记；未 `git add`。
12. **`bench/` 与锚都未被 git 跟踪**（`git ls-files bench` = 0）：新克隆没有 manifest/anchor，连仓内一致性保护都不存在。需要先提交 `bench/`（含 manifest + anchor）才有这层保护。
13. **`check.json` 的 `_binding` 现在含 `mechanismsDigest`**：没有该字段的历史 check 一律判 `stale`（机关要求不可证明），必须重跑 `inspect`。
14. **本轮未重跑完整 9 步 / 4 张校准 / 完整浏览器套件**（按任务口径留给主脚本）。
