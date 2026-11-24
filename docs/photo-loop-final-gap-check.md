# 照片闭环最终缺口核对（photo-loop-final-gap-check）

- 日期：2026-11-09；分支 `fix/catalog-verify-hard-errors`（只读核对切片，本文是本次唯一新增文件，未 `git add`）。
- 性质：**缺口清单 + 精确命令**。不修改任何阈值、不实现任何新门禁；所有结论都来自本次实读代码（`file:line`）或本次实跑命令（命令与结果原文引用）。
- 上位文档：`docs/photo-loop-acceptance-implementation.md`（§5 已自报 12 条剩余限制，本文逐条复核并补充它没有覆盖的项）。

---

## 1. 两条待确认链路的实测结论

### 1.1 `--calibrate` 写回 roll —— 链路存在，但只有 CLI 一侧有真实实现

代码链路（实读）：

1. CLI 解析：`tools/photo-loop.mjs:1941`（`calibrate: has('calibrate')`）、USAGE `tools/photo-loop.mjs:1872`。
2. CLI 注入真实标定：`tools/photo-loop.mjs:2036-2044` —— `isMain` 里动态 import `calibratePhoto`（`src/core/diff.js`）与 `loadCatalog`（`tools/photo-loop-executors.mjs`），**读 `work/<sessionId>/model.brick.json` 作为标定基准模型**。
3. 写回：`tools/photo-loop.mjs:769-806` —— 对「非 manual、非 measured、az/el 有限」的照片逐张调 `ctx.calibrate`，把 `best.az/el/roll` 写回清单并置 `poseSource:'calibrated'`，同时记录 `calibration.{iou,azDelta,previous}`；未拿到 `best.roll` 时保持 `assumed` 并写 note（`:785`）。
4. 标定本体：`src/core/diff.js:2870-2893` —— `calibratePhoto` 返回 `{ best:{az,el,roll,iou}, top:[…] }`（az 0..345 步 15 × el [-10,0,15,30,45] × roll 0/90/180/270，320px 正交渲染扫 IoU）。`roll` 确实在返回值里。
5. 「有 roll 才算标定」的口径：`tools/photo-loop.mjs:76-79`（`photo-init` 从不写 roll）、`:289-293`（无 roll → `assumed`）、`:316-337`（`evaluatePose` 只有 exterior/bottom 全 `measured` 才 `passed`）、`:417-421`（`deriveLoopState` 机位不过 → `pose-unknown`）。

**缺口 G1（服务端路径没有真实标定实现）**：`tools/photo-loop-executors.mjs:137-147` 的 `createPhotoLoopExecutors()` 只给 `revision` 提供默认实现；`calibrate` 不在其中。`runStageTask`（`:153-157`）只在外部注入了函数才挂 `loop.calibrate`。因此 `POST /api/tasks {kind:'photo-inspect', params:{calibrate:true}}`（参数在 `loopContextFromTask` `:89` 被接受）会走进 `tools/photo-loop.mjs:777-779` 的「未提供 calibrate 实现：跳过真实标定」note，**静默保持 assumed**（不是绕过——pose 门禁会挡导出——但调用方以为标定了）。`src/core/session-server.js` / `session-tasks.js` / `session-store.js` 全文 grep `calibrate` 为 0 命中；`docs/photo-session-api.md` 也未登记 `params.calibrate`。

**缺口 G2（真机标定从未端到端实跑过）**：`docs/photo-loop-implementation.md:320` 自报「没有任何一次真实 calibratePhoto → roll 写回的实跑证据；单张超 5min 未返回已中止」。本次切片**未跑**（属慢验收），维持未验证状态。

精确命令（修复/补验时用，本次未执行）：

```bash
# CLI 真实标定（前提：work/<会话id>/model.brick.json 已由 Harness 写入；
# 模型缺失时 runStage 会把它捕成 failed(stage-exception)，tools/photo-loop.mjs:1463-1467）
node tools/photo-loop.mjs <会话id> inspect --calibrate --max-calibrations 8 --json
# 期望：loop/photos.json 里目标照片出现 roll + poseSource:'calibrated' + calibration.iou

# 服务端等价路径（当前会静默跳过真实标定，见缺口 G1，跑之前先修执行器注入）
# POST /api/tasks {"kind":"photo-inspect","params":{"calibrate":true}}
```

### 1.2 `--with-booklet` 真实导出 —— 命令与环境都成立，但统一验收不跑它

代码链路（实读）：

1. acceptance 分支：`tools/photo-loop-acceptance.mjs:498`（`withBooklet ? ['viewer','ldraw','booklet'] : ['viewer','ldraw']`）、USAGE `:640`（「需要系统 Chrome/Edge / CHROMIUM_PATH，约 +20s」）、解析 `:654`。
2. 会话导出命令表：`tools/photo-loop.mjs:165`（`booklet → node cli/brickkit.mjs booklet <model> -o <out>`）、`:1293`（**CLI export 默认 kinds 就含 booklet**）、`:1304-1333`（任一 kind 失败 → 整单 `export-command-failed` 并清空 `exports/`）。
3. booklet 本体：`cli/brickkit.mjs:610-616`（`--geom ldraw|param`）→ `:1427-1441`（Playwright 打开 `#view=book`，等 `window.__bookReady`，`page.pdf` 出 A4 横版）→ `:1407`（**`embed()` 读 `dist/viewer.html`**）→ `:1412-1421`（`launchBrowser` 只认 `CHROMIUM_PATH` 与 4 个固定 Windows 路径 + 2 个 Linux 路径，**没有** `src/core/diff.js:196-199` 那个「playwright 自带 chromium」兜底）。

环境实测（本次实跑）：

```
ls -la dist/viewer.html       → 3906376 B（存在；dist/ 在 .gitignore 第 2 行 → 新克隆必须先 node build.mjs）
node -e …existsSync…          → chrome: true / edge: false / CHROMIUM_PATH: (未设)
                                 （src/core/diff.js:185-201 与 cli/brickkit.mjs:1414-1416 都能命中 chrome.exe）
node tools/photo-loop-acceptance.mjs -h → 打印 USAGE，--with-booklet 说明在列（exit 0）
```

**缺口 G3（统一验收从不跑 booklet）**：`tools/photo-loop-final-verify.mjs:686` 步骤 06 只调 `['tools/photo-loop-acceptance.mjs']`，**不带** `--with-booklet`；`docs/photo-loop-acceptance-implementation.md` §5.3 也自报「booklet 导出未在本轮验收跑」。booklet 的两个环境前置（`dist/viewer.html` 存在、Chrome 可达）没有任何入口校验——独立跑 acceptance/export 时会以 ENOENT 或浏览器启动失败的形式才暴露。

精确命令（本次未执行慢导出，环境已实测）：

```bash
node build.mjs                                                  # 前置：dist/viewer.html（gitignored）
node tools/photo-loop-acceptance.mjs --with-booklet             # 真实 HTTP 验收含 booklet（约 +20s）
node tools/photo-loop.mjs <会话id> export --export-kinds viewer,booklet,ldraw   # 会话导出（默认 kinds 即三项）
node cli/brickkit.mjs booklet examples/lantern.reconstructed.v10.brick.json -o out/lantern.booklet.pdf
```

---

## 2. 统一脚本（`node tools/photo-loop-final-verify.mjs` 八步）覆盖矩阵

步骤定义 `tools/photo-loop-final-verify.mjs:83-92`；基准测量阶段 `bench/run-photo-benchmark.mjs:305-314`（9 个测量阶段 + 4 条负样本）。实测 GT 基准身份：`bench/manifests/lantern-gt.v1.json` → `expectationDigest 088f3ae5261fcee1…`、`photos.files 4 张`、`negatives 4 条`。

| AGENTS/文档要求 | 统一脚本覆盖情况 | 证据 |
|---|---|---|
| validate 0 error + 6 结构码全 0 | ✅ bench `validate.positive` + 负样本 + acceptance 断言 | `bench/...:305-314`、`photo-loop-acceptance.mjs:443-452` |
| diff 双门槛 0.6 + structuralGate（含顶/底 `|el|≥70` 视角） | ✅ bench `diff.positive` + acceptance「双门槛通过」断言 | `photo-loop-acceptance.mjs:473-486` |
| convert-diagnose（渲染/无渲染口径） | ✅ bench `diagnose.norender/render` | `bench/...:305-314` |
| 真实 viewer / export-ldraw 导出 + 版本绑定 stale 拒绝 | ✅ acceptance 导出与 409 断言 | `photo-loop-acceptance.mjs:497-560` |
| **booklet 导出** | ❌ 无任何步骤跑 | 缺口 G3 |
| **`--calibrate` 真实链路** | ❌ 八步与 9 个测量阶段均无；服务端执行器无真实实现 | 缺口 G1/G2 |
| **拍摄清单 `complete:true`（AGENTS 简单/完整路径第 1 步前置）** | ❌ 无门禁（见 §3 主缺口） | 缺口 G4 |
| 换员防锚定四命令中的 **check-observations** | ❌ 不在八步、不在 bench、不在 acceptance | 缺口 G5 |
| 机位 roll 门禁（photo-init 不写 roll） | ✅ pose 门禁已在会话侧生效 | `photo-loop.mjs:76-79,289-293,417-421` |
| B4 照片证据完整（清单登记 vs 磁盘/diff 有效集） | ✅ `evaluateExportGate` 前置 | `photo-loop.mjs:1203-1227` |
| 基准判定标准防篡改（外部锚） | ✅ 步骤 03/04 交叉核验 | `final-verify.mjs:613-679` |

---

## 3. 主缺口 G4：`complete:true` 没有被任何交付门禁引用

任务口径：**AGENTS 拍摄清单 `check-photos` 返回 `complete:true` 是普通照片重建交付的前置；GT4 只是明确的回归基准，不能据此取消完整性门禁。**

实测（本次实跑）：

```
node cli/brickkit.mjs check-photos examples/lantern.photos.gt.json --dir examples/lantern-photos-gt
→ {"complete":false,"total":4,"have":[top,bottom],"missing":[orbit-0…flat-270 共 12 槽],"missingFiles":[]}
```

即 GT4 基准在 14 个标准机位（`src/core/core.js:4317-4322` `PHOTO_SLOTS`：8 orbit + 4 flat + top + bottom）下 `complete:false` 是**事实**，这正是 `evaluateExportGate` 刻意不把它当门槛的原因（`tools/photo-loop.mjs:1205-1206` 注释原文：「**不**把 check-photos 的 complete 当作硬门槛……GT 基准本身就是 4 张子集，用它会误挡合法导出」）。

但现状是**门禁被整体取消**而不是「对基准豁免」：

1. `evidence.complete` / `evidence.coverage.complete` 只写进 `status.json`（`tools/photo-loop.mjs:1568,1590-1596`），全仓检索 `session-server.js` / `session-tasks.js` / 三个 tools 脚本均无消费方；导出前置 `evaluateExportGate`（`:1195-1240`）只看文件存在性、哈希漂移、`photoCountExpected/Present` 与 diff 有效集。
2. 同一函数的**头注释与函数体自相矛盾**：`:1193` 写「`check-photos` 明确 `complete:false`（缺机位槽位）→ 拒，并点名缺的槽位」，`:1205-1206` 却写不把它当门槛，实际代码两者都不做。这是文档级缺陷，会误导下一位接手者。
3. 结果：一台「只拍了 4 个角度」的真实用户会话，只要这 4 张都在清单里、都打了分，就能走到 `completed` 并导出三件套——AGENTS 的第 1 步前置（14 机位拍齐或在 `skipped` 里说明）在交付环节没有任何脚本强制。

**不新增绕过的区分方式（结论，不改阈值、本次不实现）**：三种交付形态的边界应该挂在**会话照片集合的身份**上，而不是新加旗标：

| 形态 | 判据（无需新开关） | 现有机制 |
|---|---|---|
| 基准验证 | 会话照片哈希 == `bench/manifests/lantern-gt.v1.json` 冻结绑定的那 4 张（`node bench/run-photo-benchmark.mjs --manifest bench/manifests/lantern-gt.v1.json --only hash` 证明身份） | 判定标准由外部锚锁死；final-verify 八步 |
| 草稿预览 | `loopState ∈ {pose-unknown, evidence-missing, validation-failed, pending-confirmation}` | 导出被 `export-gated` 拦、旧产物被清（`photo-loop.mjs:1283-1291`）；页面不显示「可导出」 |
| 正式交付 | `loopState=completed` 且 `exportGate.passed=true`；**非基准哈希**的会话在此**额外**要求 `evidence.coverage.complete===true`（`skipped` 有理由的槽位按 `checkPhotos` 现有口径算已覆盖） | 把 AGENTS 前置补进 `evaluateExportGate`，豁免面固定为基准哈希这一个值，运行时不可扩张 |

这样豁免是**按身份判定**（照片内容寻址哈希），不是按调用方声称的「这是基准」判定——没有新增任何能关掉完整性门禁的旗标，GT4 的豁免也不可被别的照片集合冒用。`complete` 是布尔，不涉及分数阈值，与「不改阈值」不冲突。

---

## 4. 其余缺口（G5–G7）

**G5 `check-observations` 不在统一脚本里**：AGENTS 换员防锚定第 2 条（`check-observations … --diff-report`）在 final-verify 八步、bench 9 阶段、acceptance 22 断言中均无（`bench/run-photo-benchmark.mjs:305-314`、`final-verify.mjs:83-92` 实读确认）。基准模型上至少该有一条「obs 与 diff 交叉核对」的步骤，否则防锚定链路只靠人工。

**G6 final-verify 的 `-h` 旗标失效（本次实测踩中的新发现）**：帮助文本宣称 `-h, --help`（`tools/photo-loop-final-verify.mjs:69`），但判定只匹配 `--help`/`--h`（`:62` `argv.includes('--help') || argv.includes('--h')`）。实跑 `node tools/photo-loop-final-verify.mjs -h` **没有打印帮助，而是直接启动了全量验收**：跑了 01 build、02 hash:pre-freeze、03 freeze、04 hash（全 OK），在 05 bench:full 被 `timeout 30` 杀掉（日志 `out/photo-loop-final-validation/20261108T190812Z/logs/`，`out/` 已 gitignore）。后果核实：`03-freeze-bindings.log` 内容为 `"ok": true, … "note": "绑定与上次冻结一致（无漂移）"`、`changes: 0`，`expectationDigest 088f3ae5261fcee1…` 冻结前后一致、外部锚未变——**manifest 未被改动，无阈值漂移**；仅留下日志目录与一次字节等价的重建（02 步 `hash ok：27 个绑定全部匹配` 证明重建产物与冻结绑定一致）。对照：`--help` 双短横实测 exit 0 正常；`photo-loop.mjs:1891` 与 `photo-loop-acceptance.mjs:649` 的 `-h` 均正常。修复只需让 `hasFlag` 同时认单短横。

**G7 独立 acceptance/export 缺 `dist/viewer.html` 前置校验**：viewer 与 booklet 导出都经 `embed()` 读 `dist/viewer.html`（`cli/brickkit.mjs:1407`），而 `dist/` 被 gitignore。final-verify 里步骤 01 保证构建先于 06/07；但单独跑 `node tools/photo-loop-acceptance.mjs`（不先 build）会在导出阶段才以文件缺失失败。建议入口处一条 `existsFile` 检查并中文报「先 node build.mjs」。

---

## 5. 精确命令汇总（本次实跑过标 ✅，未跑标 ❌）

```bash
# ✅ 帮助/参数面
node tools/photo-loop.mjs -h                                  # --calibrate / --export-kinds 在列
node tools/photo-loop-acceptance.mjs -h                       # --with-booklet 在列
node tools/photo-loop-final-verify.mjs --help                 # 必须双短横（-h 会误启动全量，见 G6）

# ✅ GT 基准完整性事实（complete:false，14 槽缺 12）
node cli/brickkit.mjs check-photos examples/lantern.photos.gt.json --dir examples/lantern-photos-gt

# ✅ 环境
ls dist/viewer.html        # 存在 3.9MB；dist/ gitignored，新克隆先 node build.mjs
node -e "console.log(require('fs').existsSync('C:/Program Files/Google/Chrome/Application/chrome.exe'))"   # true

# ❌ 未跑（慢，留主脚本/修复后）
node tools/photo-loop-final-verify.mjs                       # 全量验收（唯一算验收的调用）
node tools/photo-loop-acceptance.mjs --with-booklet          # 含 booklet 的真实导出验收
node tools/photo-loop.mjs <会话id> inspect --calibrate --json # 真实标定写回 roll（前提：会话模型已写入）
node bench/run-photo-benchmark.mjs --manifest bench/manifests/lantern-gt.v1.json   # 完整基准（约 4–6 分钟）
```

## 6. 本次会话行为披露

- 本切片为只读核对，除本文外未改任何仓库文件；未执行 `git add`。
- 因 G6 缺陷，一条 `… final-verify.mjs -h` 命令意外启动了全量验收并在 30 秒后由我主动超时终止；产生的 `out/photo-loop-final-validation/20261108T190812Z/`（仅 logs/ 与空的 bench-runs/，gitignored）保留作证据。manifest 冻结 changes=0、digest 与锚未变，无任何基准或阈值被改动。
