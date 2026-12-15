# 照片基准实现说明（photo-benchmark-implementation）

- 日期：2026-11-08；分支 `fix/catalog-verify-hard-errors`；Node v22.22.2 / win32。
- 性质：**实现说明 + 未验证项登记**。本文只描述 `bench/` 里的基准怎么工作、哪些断言挡住什么坑、以及本轮**实际跑过什么**。
- 关联：`docs/development-photo-loop-plan.md` §3（方案）、`docs/photo-loop-acceptance-matrix.md` §B5（验收位置）、`docs/development-photo-benchmark-inventory.md`（资产盘点）。
- 不修改任何模型、目录、照片。本轮未 `git add` / 未提交。

---

## 0. 一句话

`bench/run-photo-benchmark.mjs --manifest bench/manifests/lantern-gt.v1.json` 把「灯笼 v10 × 4 张 GT 实拍」从**人工记录的分数**变成**一条带绑定、带防真空、带负样本的可复跑门禁**；
任何一个输入/代码/配置字节变化都会飘成 `exit 2`，必须有人显式 `--freeze --reason` 承接，**判定标准永远不能顺带被刷新**。

**三层结论不许互相冒充**（详见 [holdout-run-protocol.md](holdout-run-protocol.md) §1）：

> `bench-passed` 只证明冻结基准未退化；`scale-passed` 证明产物尺寸与真值锚一致；`blind-test-passed` 只由一次性 holdout 评估产生。

同一轮里三者可以各不相同。`diff` 打分会按掩膜面积比缩放渲染掩膜，**均匀偏小的模型照样过 0.6**，
所以「基准分数高」既不等于尺寸对，也不等于在没见过的实物上还原正确。当前仓库的 holdout 尚未采集，
`node tools/eval-holdout.mjs` 只能 exit 4（`holdout-not-collected`），**不存在**任何 `blind-test-passed` 结论。

---

## 1. 文件与职责

| 路径 | 职责 |
|---|---|
| `bench/manifests/lantern-gt.v1.json` | 基准定义：43 个 `{path, blob}` 绑定（27 条 `code.*`，含本轮 8 个评分子模块）、`config.jointW`/`gateProbes`、`expectation`、4 条负样本与其 `flags`、`expectationDigest`、`frozen` |
| `bench/run-photo-benchmark.mjs` | 唯一入口。verify / freeze / record 三模式 + 阶段编排 + 判定 + 报告落盘 |
| `bench/lib/blob-hash.mjs` | 跨平台一致的 blob 指纹（`sha1-git-blob-lf-v1`）。manifest 的 `hashAlgorithm` 指向它 |
| `test/photo-benchmark.test.mjs` | 纯函数与机制回归（哈希口径、绑定收集/篡改检出、freeze 不改期望、防真空、阈值探针、真实 manifest 自检）。**不跑慢 diff** |
| `test/astra-benchmark-bindings.test.mjs` | 评分子模块指纹回归：8 条独立绑定表的路径/blob 逐份核对三份真实基准，并覆盖整组删除、整组破损、单条删除、路径替换、内容漂移五种反例 |
| `out/bench-runs/<runId>/` | 运行产物（`out/` 已 gitignore）：`summary.json`、逐阶段 JSON、`diff/report.json`、可选 `recorded.json` |

为什么运行产物落 `out/bench-runs/` 而不是方案里写的 `bench/runs/`：`.gitignore` 已有 `out/`，本切片不允许改 `.gitignore`（获派范围只有 `bench/**`、`src/core/diff.js` 可选参数、本测试与本文件）。`--runs-dir` 可覆盖；若后续要给 `bench/runs/` 加 ignore 条目，改默认值即可，不影响任何判定。

---

## 2. 判定"通过"是什么（以及不是什么）

`exit 0` 需同时满足：

1. **绑定全匹配**：43 个 blob（lantern-gt；cottage / mecha 各 37 个）全部等于 manifest 登记值，`expectationDigest` 与 manifest 记录一致，`config.jointW` 逐字段等于 `src/core/diff/metrics.js` 的 `JOINT_W`（由 `src/core/diff.js` 再导出），Node 版本 ≥ `config.nodeMin`；`bindings.scoringComplete` 另核对 8 条评分子模块绑定是否齐全且路径未被替换。
2. **阈值探针全符**：`config.gateProbes` 每条 `below → passed:false`、`above → passed:true`。
3. **preflight**：合并目录 4,609 件、`3001` 的精选规范名 `Brick 2 x 4`（双空格陷阱）、LDraw roots 存在且不含 `ldraw-full`、照片目录存在；烘焙结果 `parts=18 / noDat=0 / triangles=9320`，且**再用 `buildModelGeometries` 直接烘焙一次比对几何摘要**（证明吃的是声明 roots，不是缓存里别的口径）。
4. **正样本**：validate 0E/0W（88 件）；diagnose no-render 与渲染口径断言；diff `score ≥ 0.90`、`gate.passed === true`、`failedViews` 为空、`minPhotoScore ≥ 0.85`、**非降级照片 ≥ 4 且 degraded ≤ 0**、每条打分行都有 `positionSim`。
5. **4 条负样本**按各自 `flags` 命中期盼的错误码多重集、隔离矩阵、以及 v9 的「渲染口径负号层厚 / no-render 全正号」方向。
6. 模型文件在整轮前后字节一致（几何缓存按对象身份，原地改模型会静默拿到旧几何）。

**`exit 0` 不等于"模型实物准确"**：它只证明「这份绑定下的模型在 4 张 GT 实拍上的数值对账 + 结构门禁 + 负样本约束成立」。GT 4 张与 v9→v10 迭代同批拍摄（盘点 §9-1），**不是盲测**。

---

## 3. 哈希口径（`sha1-git-blob-lf-v1`）

`bench/lib/blob-hash.mjs` 的算法：文本扩展名先 CRLF→LF，再算 `sha1("blob <byteLen>\0" + bytes)`；`.dat` / `.jpg` 按原始字节。

选它而不是 `sha256sum` 的理由（实测，本机 `core.autocrlf=true`）：

```
git hash-object src/core/core.js                       → 339f309d21aa27842f5d1009b137bb6d2e1d870b
git -c core.autocrlf=false hash-object src/core/core.js → f858e58e…   ← 不同！
bench/lib/blob-hash.mjs hashFile('.', 'src/core/core.js') → 339f309d21aa27842f5d1009b137bb6d2e1d870b  ← 与裸命令同口径
sha256sum 同一文件                                        → 随行尾变化（盘点 §2.4d 已实测）
```

即：**本模块与裸 `git hash-object` 同口径**；不要用 `-c core.autocrlf=false` 或裸 sha256 作为可移植判据。
同一份源码的 CRLF 与 LF 两个副本都得到同一 blob（`src/core/diff.js` = `c154ecb9…`，本工作树 2,872 行全 CRLF），jpg 原始字节 blob 与索引 blob 一致（`lantern_gt_top_ortho.jpg` = `5b69a540…`）。

已知向量（`test/photo-benchmark.test.mjs` 里固化为断言）：

| 输入 | blob |
|---|---|
| 空 buffer | `e69de29bb2d1d6434b8b29ae775ad8c2e48c5391` |
| `"hello\n"`（文本扩展名） | `ce013625030ba8dba906f756967f9e9ca394464a` |
| `"hello\r\n"`（文本扩展名） | `ce013625030ba8dba906f756967f9e9ca394464a`（同上：CRLF 被规范化） |

`catalog/ldraw/manifest.json` 工作树版是 `a0ce5a4d…`（≠ 索引 `d9250357…`，文件为 M 状态）。基准绑的是**工作树**字节，任何后续编辑都必须重新 freeze —— 这正是 `--freeze` 存在的意义。

### 3.1 LDraw 子集自洽性（本会话实跑）

```
node -e "逐条比对 catalog/ldraw/manifest.json 的 files[*].sha256 与磁盘"
→ files 737, bad 0, bytes 1564048, 132ms
```

`manifest.json` 登记 222 个主零件 + 737 个闭包文件，全部与磁盘一致；`catalog/ldraw` 共 3.3MB（`ldraw-full` 602MB 是本机未跟踪镜像，基准禁止引用）。

---

## 4. freeze / verify / record 三者分离

方案原稿把它们混在一条 `--record` 里（"达标后回写 recorded"），本轮按评审要求拆开：

| 模式 | 命令 | 能改 manifest 吗 | 能改判定标准吗 | 失败时 |
|---|---|---|---|---|
| verify（默认） | `--manifest M` | **不能**（只读） | — | 断言失败 exit 1；绑定/配置/期望漂移 exit 2 |
| freeze | `--manifest M --freeze --reason "…"` | **只改** `{path,blob,bytes}` 绑定 + `frozen{at,reason}` | **不能**（结构上做不到，见下） | 缺 `--reason` / 文件不存在 / 期望被手改 / **曾冻结过却缺 `expectationDigest`** / **绑定槽位缺失** / **评分子模块条目破损或路径被替换** → exit 2，**不写盘** |
| record | `--manifest M --record` | **不能**（前后各算一次 manifest blob 并断言相等） | **不能**（record 不参与判定） | 任何断言失败 → 拒绝执行并 exit 1 |

**freeze 为什么不可能顺手降门槛**：`collectBindings()` 只认 `{path: string, blob: string}` 形状的对象，而 `expectation`、`config.gateProbes`、`negatives[].expect`、`config.jointW` 里没有任何这种形状 —— freeze 的回写范围由结构决定，不是靠代码自觉。额外的第二道锁：freeze 先算 `expectationDigest`，若与 manifest 里已有值不同，**默认拒绝**，必须显式 `--accept-expectation-change`；这条是为了防"用 refresh 绑定顺手改阈值"。

第三道锁（2026-11-09 补，修审查 F4/F5）：

- **缺 `expectationDigest` 不再等于「未冻结」**。manifest 只要有 `frozen{at}` 记录却缺 digest，`--freeze` 默认拒绝（删字段 + 改门槛的绕过路径被堵住）；`--only hash` 的 `expectationDigest` 断言同样要求字段非空且与复算值一致，`--only hash` 会 exit 2。
- **绑定槽位必须齐全**。`checkBindingSlots()` 核对 31 个固定槽位（`REQUIRED_BINDING_TRAILS.fixed` 22 条 + 条件槽位 `code.scaleGate` + 本轮 8 条评分子模块）+ `photos.files[]` + `negatives[].model`（lantern-gt 应有 39 个槽位 / 实际 43 个绑定；cottage 与 mecha 各 37 / 37）：整条删掉 `code.diff` 会让 `bindings.slotsComplete=false` 并 exit 2，freeze 也直接拒绝而不是报「无漂移」。`photos.files` / `negatives` 被整体清空时用 `expectation.diff.requiredPhotoIds.length`（下限 1）兜住「0 == 0」漏检。
- **评分子模块走独立绑定表（本轮新增）**。`SCORING_BINDING_PATHS` 把 8 个 `code.*` 槽位（`diffPhotoScope` / `diffRollEvidence` / `diffMaskEvidence` / `diffPoseRecord` / `diffCalibrate` / `diffReport` / `diffExt` / `mechanismPose`）钉到唯一源码路径；manifest 只要声明了任意一条（包括只剩 `path`、`blob` 字段被抽掉的残件），**或本身就是仓库正式基准**，8 条就全部必填。正式基准判别（`officialBenchmarkSignals()`）不看 manifest id / 模型名，只看两类可审计事实：① `code.runner` / `code.test` / `code.implementationDoc` 指向仓库真实文件；② `expectation.scale` + `requiredPhotoIds ≥ 4` 的正式配置特征（受 `expectationDigest` + 外部锚保护，不能静默摘掉）。两条信号互相冗余：把 8 条整组删除、或抽掉它们的 `blob` 字段，都不能把正式清单降级成「未启用评分模块表」的历史夹具形态。条目破损（`path` / `blob` 字段被删或类型错误）报 `corrupt-entry`，路径被替换报 `path-mismatch`，二者都会让 `bindings.slotsComplete` / `bindings.scoringComplete` 失败并让 freeze 拒绝写盘；内容漂移仍由 `verifyBindings` 的 blob 比对逐条点名。历史合成夹具（指向 `bench/runner.mjs` / `m.json` 等占位文件、无 `expectation.scale`）不受影响。

第四道锁（2026-11-09 补，修独立复核 B8：**自洽篡改**）：

上一版把「缺 digest → 拒绝」写成已封死，实测仍有三条绕过：
1. 改 `minScore` 0.9→0.5 并**同时**把 `expectationDigest` 改成对篡改后内容自算的值 → manifest 内部完全自洽，freeze/verify 都放过；
2. 把 `frozen` 记录整个删掉 + 删 digest + 降门槛 → 走「首次冻结」分支直接通过；
3. `runFreeze` 先无条件回写**全部**绑定（含 `model`）再让上层判「输入类变化」→ 失败前已污染基线，重跑一次就静默放行。

对应修复：

- **仓内一致性锚（**不是**独立外部锚：与 manifest 同目录、可写；能挡住「手改期望忘同步 digest」，挡不住「同步重算 digest + 重写锚」这类同仓有意篡改）** `bench/manifests/lantern-gt.v1.expectation.sha256`（`expectationAnchorPath()` / `readExpectationAnchor()` / `writeExpectationAnchor()`，`bench/run-photo-benchmark.mjs:587-610`）。锚存在时，`manifest.expectationDigest`、复算值、锚三者必须全相等；任何一侧不符都 exit 2 / freeze 拒绝。`manifest 曾冻结过但缺 digest` 也拒绝（锚不能替代 manifest 里的记录）。`--only hash` 新增 `expectationAnchor` 断言。唯一改写锚的入口是 `--freeze --accept-expectation-change`（同时要 `--reason`）。
- **先算后写**：`runFreeze` 先在内存算完全部 `changes`，命中输入类（trail 或路径落在 `examples/ catalog/ work/ assets/ out/`）就**在写盘前抛错**；输入类绑定永不回写。`isInputBinding()`（`:731`）是这条判据的唯一实现。
- 空 blob（首次冻结 / 新 manifest）仍允许引导式登记，不算「输入漂移」。

```
# 现状（本轮冻结后）任何代码/输入变化 →
node bench/run-photo-benchmark.mjs --manifest bench/manifests/lantern-gt.v1.json
→ exit 2, code=bench-input-drift, summary.json 里逐条 listing {trail, path, expected, actual, reason}
```

`--record` 的产物是 `<runDir>/recorded.json`（`kind: brickkit-photo-benchmark-record`），只含本次实测量与阶段耗时；manifest 里的 `expectation` 永远只由人改。**"这次跑出 0.87"不会让门槛从 0.90 变成 0.87。**

---

## 5. 阶段与报告

阶段顺序固定（`--only` 只做减法，不能插队）：

```
hash → probes → preflight → preflight.bake
  → validate.positive
  → diagnose.norender → diagnose.render
  → diff.positive
  → negative.validate.<id>（4 条） → negative.flagisolation.<id>（4 条）
  → negative.norender.<id> / negative.diff.<id> / negative.render.<id>
  → model.immutable
  → record（仅 --record）
```

`summary.json` 结构（每轮都落盘，失败也落）：

```jsonc
{
  "kind": "brickkit-photo-benchmark-run", "runId": "lantern-gt.v1-20261108T120218Z",
  "manifest": { "path", "blob", "id", "expectationDigest" },
  "runtime":  { "node", "platform", "cwd", "startedAt", "finishedAt" },
  "requested":{ "only", "fast", "record", "stages" },
  "stages": [ { "name", "kind", "status", "elapsedSec",
                "assertions": [{ "name", "ok", "expected", "actual", "…" }],
                "metrics": {}, "errors": [] } ],
  "observed": { "diff": { "score", "gatePassed", "minPhotoScore", "yawDelta", "rollDelta" },
                "diff.<负样本id>": { … } },
  "verdict":  { "ok", "exitCode", "code", "failures": ["<stage>: <assertion>（expected=… actual=…）"] }
}
```

退出码：`0` 通过 / `1` 断言失败 / `2` 输入·配置·期望漂移或参数不合规 / `3` 缺浏览器（**本次不判通过**，不是失败也不是通过）。

耗时只记录：`expectation.diff.maxMinutes` 超过时只写 `metrics.timedOutOutlier: true`，不判失败（机器慢不是基准回退）。

---

## 6. 防真空通过（本轮重点）

`evaluateStructuralGate`（`src/core/diff.js:2613` 起）的设计前提是「有人喂它打分过的行」，它对**空输入**和**全 degraded 输入**都返回 `passed: true, minPhotoScore: null`（`src/core/diff.js:2616`）。实测：

```
evaluateStructuralGate([])                                  → {"passed":true,"minPhotoScore":null,"failedViews":[]}
evaluateStructuralGate([{...healthy, degraded:true}])       → {"passed":true,"minPhotoScore":null,"failedViews":[]}
evaluateStructuralGate([{...healthy, score:null}])          → {"passed":true,"minPhotoScore":null,"failedViews":[]}
evaluateStructuralGate([{...healthy, positionSim:undefined, silhouetteIoU:0.1}]) → {"passed":true,"minPhotoScore":0.9}  ← IoU 检查被整段跳过
```

所以基准另加四道防线，全部在 runner 里、每轮都跑：

| 断言 | 挡住什么 |
|---|---|
| `非降级打分照片数 >= expectation.diff.minValidPhotos`（=4） | 照片全缺 / 全被跳过 / 全 degraded 时"0 张照片也算通过" |
| `degradedPhotos <= maxDegraded`（=0） | 椭圆保底掩膜把真实照片换成假轮廓。注意 `overall.degradedPhotos` **只在非空时存在**（`src/core/diff.js:2857`），缺失必须按 `[]` 读——runner 里就是这样处理的 |
| `requiredPhotoIds` 每张都必须在有效集合里 | 只对账到 2 张就"均值达标" |
| 每条打分行 `positionSim` 必须存在 | 缺 `positionSim` 时 `silhouetteIoU` / `peripheralIoU` / `chiralMismatch` 三项检查整段跳过（`hasPos` 分支，`src/core/diff.js:2620-2623`） |

`config.gateProbes` 里还专门留了一条**特征化探针** `positionSim-absent-vacuum`：它断言"缺 positionSim + 极低 IoU 仍判 passed"这个当前行为。这不是认可它，而是把 diff.js 的这条分支钉住——分支一改，探针就红，逼人复核后显式改探针（改探针 = 改 `expectationDigest` = 需要 `--accept-expectation-change`）。

阈值探针实测（本会话逐条跑 `evaluateStructuralGate`）：

| 探针 | below → | above → |
|---|---|---|
| `score` | 0.4799 → `passed:false` | 0.4801 → `true` |
| `silhouetteIoU` | 0.5399 → `false` | 0.5400 → `true` |
| `peripheralIoU` | 0.4199 → `false` | 0.4200 → `true` |
| `structureAndColor` | 0.21/0.20 → `false` | 0.23/0.20 → `true`；0.21/0.26 → `true` |
| `chiralMismatch` | `true` → `false` | `false` → `true` |

---

## 7. 负样本与审计旗标（不登记 flags 就产生假失败）

4 条负样本各自显式登记 `flags`，并对每个模型额外跑**隔离矩阵**（用另一组旗标重跑，断任由该旗标负责的码必须消失）。本会话实测（`validate(model, cat, {seamAudit, motionAudit, doorReport})`，`doorReport` 与 CLI 同源）：

| 模型 | both（seam+motion） | 仅 seam | 仅 motion | 无旗标 |
|---|---|---|---|---|
| `lantern.reconstructed.v9`（67 件） | 0E/0W | 0E/0W | 0E/0W | 0E/0W |
| `fixtures/lantern.v10.seam-defects`（81 件） | 0E / 8+4+32 | 0E / 8+4+32 | 0E/0W | 0E/0W |
| `fixtures/cottage.pin-incomplete`（75 件） | 0E / `collision-incomplete 1` + `vertical-through-seam 1` | 0E / 1+1 | 0E / `collision-incomplete 1` | 0E / `collision-incomplete 1` |
| `fixtures/mecha.motion-defect`（88 件） | **1E** `mech-collision` / 1+1 | 0E / 1+1 | **1E** `mech-collision` / 0W | 0E/0W |

（数字为 `seam-disconnected` / `vertical-through-seam` / `cantilever-single-stud` 的计数；`cottage` 的 `collision-incomplete` **不受旗标控制**，默认就报。）

三条结论直接写进 manifest：
- `mecha` 的 `mech-collision` 只有 `--motion-audit` 出；只开 `--seam-audit` 是 0E。
- `cottage` 的 `vertical-through-seam` 只有 `--seam-audit` 出；只开 `--motion-audit` 只剩 `collision-incomplete`。
- v9 的层厚污染 **diff 与 validate 都抓不到**（diff 实测 0.7939 > 0.6，validate 0E/0W）——必须靠渲染口径 `diagnose` 的负号 `thicknessMismatch`；`noRender` 时 `modelMeanRelWidth` 恒 0，只会出正号，所以 v9 同时登记了 `noRender.positiveThicknessOnly` 与 `rendered.minNegativeThickness: 3` 两个方向。

---

## 8. LDraw roots 与 cwd 无关解析（`src/core/diff.js` 的唯一改动面）

问题链：
- `src/ldraw/loader.mjs:27` 的默认顺序是 `[catalog/ldraw-full, catalog/ldraw]`，**full 优先**；本机那份 602MB 镜像未入跟踪。
- 相对路径若按 cwd 解析，`process.chdir()` 后 `['catalog/ldraw']` 会烘焙出 `parts:0, noDat:18`，随后在 `runDiff` 抛"找不到任何零件 .dat"。

本轮在 `src/core/diff.js` 加的 `normalizeLdrawRoots()`（纯函数，仅供 `getModelGeometries` 与 `runDiff` 共用）：

- 未传 / `null` → `null`：**旧行为完全不变**（默认全量优先顺序）。
- **`[]` 显式抛错**：`opts.ldrawRoots` 不能是空数组。之前 `[]` 被当成"未指定"而回退全量镜像，是最隐蔽的一处口径漂移。
- 相对路径统一 `path.resolve(ROOT, r)`（`ROOT` = 仓库根，`src/core/diff.js:23`），与 cwd 无关。
- 非数组 / 空字符串项也抛中文错误。

`runDiff` 侧：`opts.baked`（调用方烘焙）与 `opts.ldrawRoots` 都会经过同一个规范化；二者同时传入以 `baked` 为准，并由 runner 的 `baked.fromDeclaredRoots` 断言兜住"baked 确实来自声明 roots"。

烘焙实测（本会话）：

```
getModelGeometries(v10, cat, {ldrawRoots:['catalog/ldraw']})              → parts=18, noDat=[], triangles=9320, 83ms
getModelGeometries(v9,  …)                                                → parts=9,  noDat=[], triangles=7436
getModelGeometries(seam-defects, …)                                        → parts=13, noDat=[], triangles=5868
```

---

## 9. 本轮实际跑过 / 未跑（如实登记）

**跑过（本会话，命令与输出见 summary/会话记录）：**

| 检查 | 命令 | 结果 |
|---|---|---|
| 语法 | `node --check bench/run-photo-benchmark.mjs`、`node --check src/core/diff.js`、`node --check test/photo-benchmark.test.mjs` | OK |
| 哈希口径对账 | `hashFile` vs 裸 `git hash-object`（diff.js/core.js/README.md/package.json/catalog/parts.json） | 5/5 相等 |
| 已知向量 | `printf 'hello\n' \| git hash-object --stdin` vs `hashBuffer` | 一致（含 CRLF 归一） |
| LDraw 子集自洽 | Node 逐条 sha256 比对 737 个 `.dat` | bad 0 |
| 烘焙（roots 锁定） | `getModelGeometries(..., {ldrawRoots:['catalog/ldraw']})` ×3 模型 | 18/9/13 件，noDat 全空，9320/7436/5868 三角形 |
| roots 拒绝路径 | `[]` / `'str'` / `['']` / `[123]` | 4/4 抛中文错误；`process.chdir('D:/')` 后仍 18 件/9320 三角形（cwd 无关） |
| 合并目录 | `mergeCatalogParts(ext, curated)` | 4,609 件；`3001` 名为 `Brick 2 x 4`（精选），`parts-ldraw` 里是双空格版 |
| 负样本旗标矩阵 | `validate` ×4 模型 ×4 旗标组合 | 见 §7 表 |
| 阈值探针 | `evaluateStructuralGate` 逐条 | 见 §6 表（12 条边界，全符） |
| 基准前置阶段 | `--only hash` | 未冻结时 exit 2（27 条 unbound）；冻结后 exit 0（0.3s） |
| 漂移检出 | 手改一条 blob / 手改 `expectation.diff.minScore` 后 `--only hash` | 两者都 exit 2，`bench-input-drift`，给出 trail+expected+actual |
| 负样本 validate + 隔离 | `--only negatives-validate` | 7 个阶段全 pass（1.0s） |
| 正样本 validate | `--only validate` | pass（0.08s），88 件 0E/0W |
| 正样本 no-render 诊断 | `--only diagnose-norender` | pass（0.74s），5 条处方、modelMeanRelWidth 全 0 |
| **正样本渲染诊断** | `--only diagnose-render` | **pass（28.2s）**：4 条处方全负（min −0.267）、poseCalibration 4、symmetry/seam 双 false、orthoHole.center.present false |
| **正样本 diff（4 张 × 640px × joint）** | `--only diff` | **pass（93.4s）**：`score=0.9262881600924492`、gate true、`minPhotoScore=0.9144`、yaw 0 / roll 270、4/4 非降级、每张 `positionSim` 0.951~0.970 |
| **v9 负样本 diff** | `--only negative-diff` | **pass（117.7s）**：`0.7939240582150254`（落在 0.70–0.88 期望带）、gate true、`minPhotoScore 0.7455`、yaw 30 |
| **v9 负样本渲染诊断** | `--only negative-render` | **pass（25.7s）**：4 条处方全负（min −0.26），modelMeanRelWidth 全 > 0 |
| record 拒绝 | 故意把 seam-defects 期望改成 99 后 `--only negatives-validate --record` | exit 1，`recorded.json` **未生成** |
| record 正常 | 通过后 `--only negatives-validate --record` | exit 0，`recorded.json` 写入；manifest blob 前后一致 |
| 单测 | `node --test test/photo-benchmark.test.mjs` | **34/34 pass**（约 3.7s） |
| **完整一轮（9 个测量阶段同进程连跑）** | `node bench/run-photo-benchmark.mjs --manifest bench/manifests/lantern-gt.v1.json` | **PASS, exit 0, 260.2s**：hash/probes/preflight/bake 全过，validate 0.08s，diagnose-norender 0.68s，diagnose-render 26.3s，diff 92.8s（`score=0.9262881600924492`），4 条负样本 validate + 4 条隔离 + v9 norender/diff 116.5s/render 22.6s 全 pass |
| **完整一轮 + `--record`** | 同上加 `--record` | **PASS, exit 0, 244.9s**，`recorded.json` 写入（`diff.score=0.9262881600924492`、`diff.gatePassed=true`、`diff.minPhotoScore=0.9144`、`yawDelta=0`、`rollDelta=270`；`negatives["diff.lantern-v9"]={score 0.7939240582150254, gatePassed true, yawDelta 30, minPhotoScore 0.7455}`），`record` 阶段两条断言（`manifest.unchanged` / `noFailedAssertions`）全 true |

**关键结论**：`score=0.9262881600924492` 与交接记录的既往 diff 逐位一致（`0.9262881600924492`），说明
`opts.baked` + 显式 `catalog/ldraw` roots 的组合**端到端没有改变任何数值**——这也补上了交接里"未验证 runDiff 端到端数值不变"的缺口。

**未跑（明确的缺口，不要当已通过）：**

1. `npm test` 全量未跑（按任务口径由脚本统一执行）。本切片只跑了 `test/photo-benchmark.test.mjs`（34/34）与 `test/diff.test.mjs` 的三条相关用例（`getModelGeometries` 1/1、`evaluateStructuralGate`/`computePositionMetrics` 2/2）。
2. **缺浏览器 exit 3 分支未被真实触发**：本机装有 Chrome/Edge，把 `PLAYWRIGHT_BROWSERS_PATH` / `CHROMIUM_PATH` 改指不存在的路径也没有让 `detectChromium()` 判空（playwright 仍解析到自带 chromium），所以该分支只有 `shouldSkipForBrowser()` 的纯函数单测覆盖（4 条断言），没有端到端证据。
3. `--fast` 通道未单独跑（`selectStages` 的纯函数断言覆盖了它只跳负样本慢阶段）。

---

## 10. 常见操作

```bash
# 只验指纹/期望/阈值（<1s，不渲染）
node bench/run-photo-benchmark.mjs --manifest bench/manifests/lantern-gt.v1.json --only hash

# 只验 4 条负样本的 validate + 旗标隔离（<2s）
node bench/run-photo-benchmark.mjs --manifest bench/manifests/lantern-gt.v1.json --only negatives-validate

# 只验正样本 no-render 诊断（约 1s，不需要浏览器）
node bench/run-photo-benchmark.mjs --manifest bench/manifests/lantern-gt.v1.json --only diagnose-norender

# 完整基准（约 4 分钟；需要 Chrome/Edge 与 dist/viewer.html）
node bench/run-photo-benchmark.mjs --manifest bench/manifests/lantern-gt.v1.json

# 快通道（跳过 v9 的 diff 与渲染诊断，约 2 分钟）
node bench/run-photo-benchmark.mjs --manifest bench/manifests/lantern-gt.v1.json --fast

# 证明确实换了输入时：显式重冻（必须写原因；不会顺手改门槛）
node bench/run-photo-benchmark.mjs --manifest bench/manifests/lantern-gt.v1.json \
  --freeze --reason "catalog/parts.json 扩充后重新锁定输入"

# 达标后留存实测量（不改 manifest；有失败断言时拒绝）
node bench/run-photo-benchmark.mjs --manifest bench/manifests/lantern-gt.v1.json --record

# 单元回归（不含慢 diff）
node --test test/photo-benchmark.test.mjs
```

---

## 11. 剩余风险与已知边界

1. **`test/photo-benchmark.test.mjs` 里有一条"真实 manifest 零漂移"断言**：一旦有人改了任何一个被绑定的文件（包括正在迭代的 `src/core/diff.js`、`src/core/diff/render-session.js`、`catalog/*.json`），该测试会红，除非显式 `--freeze --reason`。这是刻意的（仓库已有 `test/known-defects.mjs` / `test/defect-gates.test.mjs` 的冻结门禁先例），但意味着**跨切片的并发改动需要有人负责重冻**。失败信息会直接给 `--freeze` 命令。
2. **`catalog/ldraw/manifest.json` 在工作树是 M 状态**，与索引 blob 不同；基准绑工作树。若有人 `git checkout -- catalog/ldraw/manifest.json`，基准会 exit 2（这正是想要的行为）。
3. **无头渲染契约源码 `src/core/diff/render-session.js` 是绑定项**：C-13 之后 `code.viewerHtml` 不再直接钉 `dist/viewer.html`，改 headless 注入/会话契约必须重冻，纯界面 CSS/模板/样例改动不触发基准失败。方案原稿当时写的是 `dist/viewer.html`（"任何一项变化（含 node build.mjs）都必须重新记录"）；该绑定已按 C-13 解耦到渲染会话源码。
4. **`out/` 是 gitignore 的**，所以 `bench/run-photo-benchmark.mjs` 的运行报告不入库；需要长期留档时把 `--runs-dir` 指到别处（但请确认那不在跟踪范围内）。
5. **GT 4 张不是盲测**（同批拍摄参与过 v9→v10 迭代），本基准只能证明"不退化"，不能证明"泛化"。
6. **`evaluateStructuralGate` 的 `hasPos` 分支本身仍是隐患**：只要调用方漏传 `positionSim`，三道检查就静默消失。基准用断言挡住自己，但 `cli/brickkit.mjs diff` 的调用链目前靠 `runDiff` 自己写入 `positionSim` 才成立；这是 diff.js 层的既有设计，不在本切片改动范围内。
7. **`bench/lib/blob-hash.mjs` 头注释**（第 2~13 行）曾把"裸 `git hash-object` 不可用"写反；本轮按实测改为"与裸 `git hash-object` 同口径，不要用 `-c core.autocrlf=false` 或裸 sha256"，并补了指向本文 §3 的引用。
8. **`--fast` 只跳负样本的慢阶段**（v9 的 diff 与渲染诊断），正样本 diff 照跑——否则"快通道"会把核心测量一起砍掉。
9. **实测耗时**（本机 win32，分批跑）：hash 0.03s / probes 0.001s / preflight 0.08s / bake 0.2s / validate 0.08s / diagnose-norender 0.74s / diagnose-render 28.2s / diff 93.4s / negatives-validate 1.0s / v9 diff 117.7s / v9 render 25.7s。全量一轮约 **267s**（方案估 250s），`--fast` 约 **123s**。`maxMinutes: 6` 的余量充足。
10. **manifest 也绑定 runner / 本测试 / 本文档自身**（`code.runner` / `code.test` / `code.implementationDoc`）。这是刻意的（"代码版本"必须包含跑基准的那份代码），但操作顺序因此是：**先改完所有绑定文件 → 最后 `--freeze` → 再跑单测**。反过来做会让 `test/photo-benchmark.test.mjs` 的零漂移断言立刻变红（失败信息里会列出 trail / expected / actual 和 `--freeze` 命令）。manifest 自身不入绑定（否则自指无法收敛），它的字节由每轮 `report.manifest.blob` 与 `--record` 的 `manifest.unchanged` 断言记录。

---

## 12. 本轮证据索引（`out/bench-runs/`，gitignored）

| runId | 内容 | 结果 |
|---|---|---|
| `lantern-gt.v1-20261108T121511Z` | **完整一轮**（9 个测量阶段同进程） | exit 0，260.2s，`diff.score=0.9262881600924492` |
| `lantern-gt.v1-20261108T121938Z` | 完整一轮 + `--record` | exit 0，244.9s，`recorded.json` 已写，manifest 未变 |
| `lantern-gt.v1-20261108T120218Z` | 未冻结 manifest 的 `--only hash` | exit 2，`bench-input-drift`，27 条 unbound |
| `lantern-gt.v1-20261108T120554Z` | 手改 blob / 手改 `expectation.diff.minScore` 的 `--only hash` | exit 2，`bench-input-drift`（分别给 trail 与 expectationDigest） |
| `lantern-gt.v1-20261108T120647Z` | 故意把 seam-defects 期望改成 99 后 `--only negatives-validate --record` | exit 1，`recorded.json` **未生成**（record 拒绝） |
| `lantern-gt.v1-20261108T120719Z` | 早期 runner blob 与 manifest 不同步时的 `--only diff` | exit 2，`bench-input-drift`（漂移检测按预期先于测量拦下） |

其余调试轮（分批跑的 diagnose/diff/negatives）已在收尾时清理，只保留上表这几轮作为证据。

```bash
# 复核本轮结论
node bench/run-photo-benchmark.mjs --manifest bench/manifests/lantern-gt.v1.json
node --test test/photo-benchmark.test.mjs
```
