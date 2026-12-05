# 照片重建闭环：可交付增量与执行方案（development-photo-loop-plan）

- 日期：2026-11-08（v2，按代码评审意见修正）；分支 `fix/catalog-verify-hard-errors`，HEAD `1fa64d60`；Node v22.22.2。
- 依据：`docs/development-photo-benchmark-inventory.md`、`docs/development-session-inventory.md`、代码评审反馈，以及本会话（含修正轮）实读的源码与实跑命令（§12 列命令与输出）。
- 性质：**方案文档**。只新增/修改本文件；未改核心、未改既有文档、未提交。所有"当前值"都是本会话实测值，未跑的一律标「未运行」。

> 三条边界：
> 1. **没有 CI**：`ls -d .github` → No such file。事实门禁是 `npm test`，而它依赖的测试文件在本工作树里有 19 个未跟踪（§2.4e）。本方案不新建 CI。
> 2. **没有盲测**：GT 4 张与 symmetric 10 张同批拍摄且参与过 v10 迭代（盘点 §9 第 1 条）。
>    2026-12-03 补充：留出盲测的**协议与工具已落地**（`docs/holdout-run-protocol.md`，入口 `tools/eval-holdout.mjs`），
>    但**留出数据尚未采集**，所以机器结论固定是 `holdout-not-collected`（exit 4）——机制不等于结论。
> 3. **没有实物复拼**：`docs/实物机甲验收目标.md` 的最终门槛从未完成，列为依赖用户。

---

## 0. 评审修正记录（本轮改了什么）

评审给出 `ready: false`。逐条核对后**全部采纳**，改动与复验证据如下：

| # | 原方案的问题 | 本轮修正 | 复验证据 |
|---|---|---|---|
| 1 | 称 `dist/` 被 gitignore | `dist/viewer.html` **已跟踪**且工作树 ≠ HEAD | `git ls-files -s` → `100644 …`；`git status` → ` M`；HEAD sha256 `d0a81cd4…` vs 工作树 `d7601809…`；HEAD `grep -c sb-stage`=0，工作树=3 |
| 2 | 说 gate 阈值可"逐字段比对" | 阈值是函数内字面量，改为**边界探针**（不改值） | `diff.js:2551-2555`；实测 0.4799→false/0.4801→true、0.5399→false/0.5400→true、0.4199→false/0.4200→true |
| 3 | 未防 gate 真空通过 | 增 `minValidPhotos`/`maxDegraded` 断言 | `evaluateStructuralGate([])` 与全 degraded → `passed:true,minPhotoScore:null`（`diff.js:2546-2547`） |
| 4 | v9 的 diagnose 口径未定 | 改为**必须渲染口径**，23.7s 计入 V1 | v9 `--no-render` → 全正 `[0.876,0.838,0.758,0.733,0.732]`；渲染 → `-0.267/-0.265/-0.236/-0.028` |
| 5 | 把 `--render` 当 convert-diagnose 旗标 | 删除该写法；`--render` 只属 photo-loop | 传 `--render` 被静默忽略（exit 0，仍渲染 23.7s，poseCalibration 4） |
| 6 | "6 个审计开关" | 改为 **4 个** CLI 旗标 | `strict-assembly:150`、`seam-audit:156`、`motion-audit:157`、`assembly-audit:159` |
| 7 | 负样本未登记旗标 | manifest 增 `flags` | mecha 只加 `--seam-audit` → **0E**（mech-collision 消失）；cottage 只加 `--motion-audit` → 只剩 collision-incomplete |
| 8 | R4 字段不存在 | 改为 `orthoHole.center.present` | `orthoHole` 键为 `top/bottom/center`，顶层 `present` = undefined，`center.present` = false |
| 9 | R1 会毁模型 | 只接受渲染口径 + `modelMeanRelWidth>0`；同足印排除变体；逐条 post-validate | 见 §7.2（14 对严格同形；`p070 3010→3710` → 1E floating + 12W） |
| 10 | `stateHash` 防漂移是自证 | 明确"必须用同一份 inventory 重算并同写 ctx/request" | `deadbeef`+`deadbeef`+`state:null`+空 inventory → **passed:true committed:true**；`911b2f20…` ≠ 提交后 `3fca9b2c…` |
| 11 | `createSessionServer` 只说"抽 listen" | 扩到参数解析/校验/目录/定时器/listen 全搬 | `node -e "import('./tools/session-serve.mjs')"` → **exit 2** |
| 12 | 闭环默认路径过不了门禁 | `inspect` 增机位/roll 校验 | `photo-init` 不写 roll、az 全 0；用它跑 4 张 → **0.5041 / gate false**；带 `--reference` 单张仍 **0.2229 / gate false** |
| 13 | 漏两个未跟踪模块 | W0 补齐 | `photo-workbench.js`（`main.js:11`）、`assets-v1/fixtures.js`（`index.js:18`）均 `??` |
| 14 | 未处理 CRLF | manifest 改用 `git hash-object` blob | `core.autocrlf=true`；同内容 sha256 `98e0a4fe…`(CRLF) vs `6d393d8b…`(LF)，但 git blob 同为 `e487ad91…` |
| 15 | W4 清单前后不一致 | 统一 6 处；`照片还原链路.md` 另列待裁决 | 逐行确认（§2.2） |

评审未运行、本方案也**不声称**运行过的：`bench/run-photo-benchmark.mjs`、`tools/photo-loop.mjs`、3 个新测试、`npm test` 全量、`node build.mjs`、真浏览器端到端。

---

## 1. 目的与范围

| # | 目标 | 章节 |
|---|---|---|
| A | 可信、可复跑的端到端基准 | §3 + §10 |
| B | 简单无机关模型的「本地上传 → 纠正 → 执行 → 恢复 → 导出」闭环 | §4 + §5 + §6 |
| C | 诊断驱动的有限可回退修订（**只做层厚换件 R1 与挖孔 R4**） | §7 |

**明确不做**：

- 不训练模型、不引入识别；零件号仍从目录查（`brickkit catalog`）。
- 不扩充 `catalog/parts.json` / `parts-ldraw.json`。
- 不改 `JOINT_W`、不改 gate 阈值数值、不放宽 `0.6` 双门槛。
- 不做 SNOT / 机关模型的自动修订。
- **不做 R2 尺寸增件**：新增件的位置不在模型里，只能由相邻件 `at ± 尺寸` 推算——正是 AGENTS.md 禁止的手算坐标（评审 §4.8，采纳）。若将来要做，只允许"只删不增"，且不进本轮。
- 不把 `out/`、`work/` 产物入库；不 `git add` / commit / push。

---

## 2. 现状基线（本会话实测）

### 2.1 现有链路是"文件系统 + 人工终端"，没有任务实体

| 事实 | 证据 |
|---|---|
| 会话服务只有 8 条路由，无任何触发 validate/scaffold/diff/diagnose 的接口 | `tools/session-serve.mjs:112-174` |
| `version` 是进程内计数，重启归 1 | `tools/session-serve.mjs:64`；`work/lantern-bench/corrections.ndjson` 的 `modelVersion` 实测 `[1, 3, 1]` |
| 纠正只 append，无状态字段、SSE 无消费者 | `tools/session-serve.mjs:135-141`；`src/viewer/session.js:175-189` |
| 工作台上传只在内存，`main.js` 全文无 `fetch(` | `src/viewer/main.js:1186-1209`；`grep -n "fetch(" src/viewer/main.js` → 无输出 |
| 页面导出取内存 `S.model`，与会话版本无绑定 | `src/viewer/main.js:1310-1311`、`:1360-1363` |
| 「复制 CLI 命令」给 `examples/...` 示例路径 | `src/viewer/main.js:1364-1372` |
| 页面"校验"跑默认 `validate`（无 seam/motion 审计） | `src/viewer/session.js:14-28` |
| 页面把 diff 标"仅作趋势参考" | `src/viewer/session.js:76` |
| 会话服务与纠正回路零测试覆盖 | `grep -rln "session-serve\|initSession\|corrections.ndjson\|/api/corrections" test/` → 无输出 |
| `/api/info` 的 `photos` 与 `snapshot()` 语义分裂 | `snapshot()` 返回**数字**（`:76`）；`/api/info` 覆盖为**数组**（`:123`）；SSE `update` 用 `{...snapshot()}` 即数字；且数组只有文件名、无 sha256 |

### 2.2 文档阈值口径互相打架（只记录，不裁决）

实现真值：`JOINT_W={iou:0.45,aspect:0.10,color:0.05,structure:0.22,rawIou:0.18}`（`src/core/diff.js:1595`）+ 双门槛（`cli/brickkit.mjs:583-586`）。

仍写旧权重/单门槛且本轮逐行确认的 **6 处**：`README.md:94`、`cli/brickkit.mjs:88`、`docs/数据格式.md:357`、`SKILL.md:54`、`CLAUDE.md:59`、`src/viewer/photo-workbench.js:552`（`0.35*iou+0.15*aspect+0.20*color+0.20*structure+0.10*rawIoU`）。

**另列待裁决（不计入 6 处）**：`docs/照片还原链路.md:152,185,224` 写"`overall.score ≥ 0.6` 不是通过条件，只作趋势信号"，与 `AGENTS.md:29` 的双门槛是两条不同流程的口径，需文档 owner 决定是否合并。本方案不擅自改。

### 2.3 基准现状（数值按 §3.2 的五元组绑定读取）

| 项 | 本会话实测 | 命令 |
|---|---|---|
| v10 × GT4 diff | `score=0.9262881600924492`，gate true，`minPhotoScore=0.9144`，`yawDelta=0`，4/4 `degraded=false`/`subject-flood`，**114.9s** | §12 |
| 同单张 | `0.914410648866023`，**26.2–27.6s**（两次实测，机器负载差） | 同上加 `--photo lantern_gt_side_flat_1` |
| 单张连跑两次 | score 差 0，逐字段全等 | `out/plan-probe/det1` 与 `det2` |
| v10 全审计 | `ok:true`，0E/0W，88 件，**0.57s** | `--seam-audit --motion-audit` |
| v10 + `--assembly-audit` | 1W `insertion-blocked`（第 16 步 `p041` 被 `p040`/`p075` 夹死） | 同上加旗标 |
| v9 diff（层厚污染样本） | `0.7939240582150254`，gate **true**，`minPhotoScore=0.7455`，`yawDelta=30`，**107.8s** | `out/plan-probe/diff-v9-clean` |
| v9 validate | 0E/0W，67 件 | — |
| `fixtures/lantern.v10.seam-defects` | 81 件，0E/44W：`seam-disconnected 8` / `vertical-through-seam 4` / `cantilever-single-stud 32` | `--seam-audit --motion-audit` |
| `fixtures/cottage.pin-incomplete` | 75 件，0E/2W：`collision-incomplete 1` / `vertical-through-seam 1` | 同上 |
| `fixtures/mecha.motion-defect` | 88 件，**1E**/2W：`mech-collision 1` + `seam-disconnected 1`/`vertical-through-seam 1` | 同上 |
| `convert-diagnose --no-render` | **1.06–1.4s**，**5 条 high，`thicknessMismatch` 全正** `+0.732/+0.758/+0.838/+0.876/+0.733`，`modelMeanRelWidth` 全 0 | §12 |
| `convert-diagnose`（默认渲染） | **23.7–26.8s**，4 条 `-0.267/-0.265/-0.236/-0.028`（`deltaStuds` 2.58/2.37/0.81/0.36），`symmetry false`，`seam` 双 false，`poseCalibration` 4 条 | §12 |
| `scaffold -m v10` | **1.5–1.9s**，`9x12x36`（raw `9.36x11.61`），`symmetry.mode=none`，5 处方；gen 运行 0.35s → 188 件/12 步 → validate **0E/0W** | §12 |
| 纯照片 `scaffold --dims 10x10x36` | 1.66s → 148 件/12 步 → validate **0E/0W**；运行期打印 `[scaffold] 当前 builder 没有 interlockedCross…`（**归因错误**，见 §5.5） | §12 |
| `check-photos`（GT4） | `complete:false`，`have 2/14`，`missing 12`，**warnings 5**（4 `resolution` + 1 `detail`），0.53s | §12 |
| `check-observations` + `--diff-report` | `ok:true`，18/18，`poisoned 0` | §12 |
| `test/anti-anchor-benchmark.test.mjs` | **6/6 pass**，20.03s（A1 19.51s 渲染口径，A4 0.20s） | 已运行 |
| 导出三件套 | viewer 0.50–0.55s（4.50MB）；booklet 16.3–18.2s（18 页，3.69MB）；mpd 0.41–0.53s | §12 |

### 2.4 基准资产的**真实**可分发性（本轮重查，纠正原方案）

**(a) `dist/viewer.html` 已跟踪，且工作树与 HEAD 语义不同**

```
git ls-files -s dist/viewer.html            → 100644 8c683028… 0  dist/viewer.html
git status --porcelain -- dist/viewer.html  →  M dist/viewer.html
git show HEAD:dist/viewer.html | sha256sum   → d0a81cd4f57f26d085296f4814329078317e870453ae93c894179037d5bab047
sha256sum dist/viewer.html                   → d7601809f5bebba7bfe9e723e8b718172b0c9b60a31a3238ca15fd5e2c0184f4
git show HEAD:dist/viewer.html | grep -c sb-stage → 0     （HEAD 版早于会话条）
grep -c sb-stage dist/viewer.html                 → 3     （工作树版含会话条）
```

`.gitignore:2` 有 `dist/`，但**已跟踪文件不受 ignore 影响**。`src/core/diff.js:140` 读的是**工作树**版；若有人 `git checkout -- dist`，diff 仍能跑但页面没有会话条——两者不是同一产物。

**(b) 未跟踪但被已跟踪文件 import 的模块（干净 clone 会直接崩）**

| 文件 | 被谁 import | 状态 |
|---|---|---|
| `src/viewer/photo-workbench.js` | `src/viewer/main.js:11` | **未跟踪 `??`** |
| `src/core/assets-v1/fixtures.js` | `src/core/assets-v1/index.js:18`（`index.js` 又被 `cli/brickkit.mjs` import） | **未跟踪 `??`** |

**(c) 已跟踪但大改、且 HEAD 版缺全部新功能**

`git diff --numstat` 本轮实测：`builder 1876/27`、`diff 1629/88`、`core 1396/127`、`main 1122/21`、`cli/brickkit.mjs 444/21`（评审记录 341/15，期间被他人改过）、`assets-v1/index 255/20`、`ldraw 50/8`。

`git show HEAD:` 验证（本轮实跑）：

| 文件 | 检索 | 结果 |
|---|---|---|
| `src/core/diff.js` | `grep -c evaluateStructuralGate` | **0** —— HEAD 无 `structuralGate`/`peripheralIoU` |
| `src/core/builder.js` | `grep -c "interlockedCross\|diagonalQuad"` | **0** |
| `cli/brickkit.mjs` | `grep -c "scaffold\|convert-diagnose\|seam-audit"` | **0** |

即：**HEAD 不可运行本方案的任何一条基准**。W0 的范围因此不是"少数几个未跟踪文件"，而是 **14 个未跟踪 + 7 个已跟踪大改文件 + `dist/viewer.html` + 2 份盘点文档**。14 个未跟踪逐个点名（本轮 `git ls-files --error-unmatch` 全部返回 UNTRACKED）：

- 基准资产 7 个：`examples/lantern.reconstructed.v10.brick.json`、`scripts/gen-lantern-v10.mjs`、`test/anti-anchor-benchmark.test.mjs`、`examples/lantern.observations.v10.json`、`examples/fixtures/{lantern.v10.seam-defects,cottage.pin-incomplete,mecha.motion-defect}.brick.json`
- 实现/文档 5 个：`tools/session-serve.mjs`、`src/viewer/session.js`、`src/core/photo-convert.js`、`docs/照片还原链路.md`、`test/photo-convert.test.mjs`
- 被已跟踪文件 import 的模块 2 个：`src/viewer/photo-workbench.js`、`src/core/assets-v1/fixtures.js`

**(d) CRLF 会让 sha256 在跨平台时全部失配**

```
git config --get core.autocrlf   → true
.gitattributes                   → 只有 catalog/ldraw/**/*.dat -text
src/core/diff.js                 → 2849/2849 行 CRLF
同一内容 CRLF 版 vs LF 版：
  git hash-object → e487ad91db9edb8c（两者相同，blob 已规范化）
  sha256sum       → 98e0a4fe… vs 6d393d8b…（不同）
```

结论：manifest 必须绑 **`git hash-object` 的 blob sha**（跨平台稳定），或把 `.gitattributes` 扩到 `src/**`、`catalog/*.json`、`examples/*.json`。**不能**用 `sha256sum` 做"换机器可复跑"的判据。

**(e) 测试资产**

本轮精确计数（`git ls-files` + `git ls-files --deleted` + `glob('test/*.test.mjs')` 三者求差）：磁盘 **67** 个；索引 **51** 个；其中已从磁盘删除 **3** 个（`brickvlm.test.mjs`、`brickvlm-contracts.test.mjs`、`real-assembly-curriculum.test.mjs`）→ 存在且已跟踪 **48** 个 → **磁盘上未跟踪 19 个**。19 个里含 `photo-convert.test.mjs`、`physics-audit.test.mjs`、`viewer-photo-workbench.test.mjs`、`p16*/p17*/p18-60239*` 等。manifest 若只绑 3 个源文件，无法表达"`npm test` 的门禁由哪些未提交测试构成"。

**结论**：本方案不把"换机器可复跑"当已完成事实。要成立必须先做 W0 决策（§8）。

---

## 3. 增量一：灯笼 v10 基准的「五元组绑定 + 单条命令」

### 3.1 为什么必须绑定

`out/base-diff-v10/report.json`（2026-11-05）的 `score=0.9225` 与本轮重跑的 `0.9263` 已不同；差异来自 `src/core/diff.js` 的 +1629/-88 行未提交改动。不绑代码版本，门槛会随工作树静默漂移。

### 3.2 manifest 结构（`bench/manifests/lantern-gt.v1.json`）

```jsonc
{
  "kind": "brickkit-photo-benchmark", "schemaVersion": "1.1", "id": "lantern-gt.v1",
  "hashAlgorithm": "git-blob-sha1",          // 跨平台稳定，见 §2.4(d)
  "model":    { "path": "examples/lantern.reconstructed.v10.brick.json", "blob": "…" },
  "generator":{ "path": "scripts/gen-lantern-v10.mjs", "blob": "…" },
  "photos":   { "manifest": "examples/lantern.photos.gt.json", "manifestBlob": "…",
                "dir": "examples/lantern-photos-gt",
                "files": [{ "name": "lantern_gt_base_ortho.jpg", "blob": "…" }, …4 条] },
  "catalog":  { "parts": {...}, "partsLdraw": {...}, "colors": {...},
                "ldrawManifest": { "path": "catalog/ldraw/manifest.json", "blob": "…" },
                "ldrawRoots": ["catalog/ldraw"] },     // 显式只用已跟踪子集，见 §3.3-6
  "code":     { "diff": {...}, "photoConvert": {...}, "builder": {...},
                "viewerHtml": { "path": "dist/viewer.html", "blob": "…",
                                "note": "已跟踪；工作树版 ≠ HEAD 版（工作树含会话条）" } },
  "config":   { "diffMode": "joint", "w": 640, "threshold": 0.6,
                "jointW": { "iou": 0.45, "aspect": 0.10, "color": 0.05, "structure": 0.22, "rawIou": 0.18 },
                // gate 阈值不是导出常量，只能按边界探针声明期望（§3.3-2）
                "gateProbes": [
                  { "field": "score",         "below": 0.4799, "above": 0.4801 },
                  { "field": "silhouetteIoU", "below": 0.5399, "above": 0.5400 },
                  { "field": "peripheralIoU", "below": 0.4199, "above": 0.4200 } ],
                "cliThresholdLiteral": 0.6 },
  "expectation": { "minScore": 0.90, "requireGate": true,
                   "minValidPhotos": 4, "maxDegraded": 0,     // 防 gate 真空通过
                   "maxMinutes": 6 },
  "recorded": { "at": "2026-11-08T…", "score": 0.9262881600924492, "gatePassed": true,
                "minPhotoScore": 0.9144, "elapsedSec": 114.9, "node": "v22.22.2",
                "host": "win32 10.0.26200（本机实测，不作为可移植性证据）" },
  "negatives": [
    { "id": "lantern-v9", "model": "examples/lantern.reconstructed.v9.brick.json",
      "expect": { "validate": { "flags": ["seam-audit","motion-audit"], "errors": 0, "warnings": 0 },
                  "diff": { "minScore": 0.70, "maxScore": 0.88, "gatePassed": true, "yawDelta": 30 },
                  // 层厚污染只有渲染口径抓得到：no-render 全为正号
                  "diagnose": { "noRender": false, "minThicknessPrescriptions": 1, "thicknessSign": "negative" } } },
    { "id": "lantern-v10-seam-defects", "model": "examples/fixtures/lantern.v10.seam-defects.brick.json",
      "expect": { "validate": { "flags": ["seam-audit","motion-audit"],
                  "warnings": { "seam-disconnected": 8, "vertical-through-seam": 4, "cantilever-single-stud": 32 } } } },
    { "id": "cottage-pin-incomplete", "model": "examples/fixtures/cottage.pin-incomplete.brick.json",
      "expect": { "validate": { "flags": ["seam-audit","motion-audit"],
                  "warnings": { "collision-incomplete": 1, "vertical-through-seam": 1 } } } },
    { "id": "mecha-motion-defect", "model": "examples/fixtures/mecha.motion-defect.brick.json",
      "expect": { "validate": { "flags": ["seam-audit","motion-audit"],
                  "errors": { "mech-collision": 1 },
                  "warnings": { "seam-disconnected": 1, "vertical-through-seam": 1 } } } }
  ]
}
```

**每条负样本必须登记 `flags`**——本轮实测：

- mecha 只加 `--seam-audit` → **0E**，只剩 `seam-disconnected 1` + `vertical-through-seam 1`（`mech-collision` 是 `--motion-audit` 的产物）；
- cottage 只加 `--motion-audit` → 只剩 `collision-incomplete 1`（`vertical-through-seam` 是 `--seam-audit` 的产物）。

不登记旗标会产生假失败。

### 3.3 runner 的不可协商约束（`bench/run-photo-benchmark.mjs`）

1. **先验哈希再跑**：任一 `blob` 不匹配 → `ok:false, code:"bench-input-drift"`，退出 2，**不跑 diff**。哈希用 `git hash-object <path>`（与工作树 CRLF 无关）；照片同法。若实现方改用 sha256，必须先扩 `.gitattributes`（§2.4d）。
2. **gate 阈值只能边界探测**：`evaluateStructuralGate` 只返回 `{passed,minPhotoScore,failedViews}`，阈值是字面量（`diff.js:2551-2555`）。runner 用 manifest 的 `gateProbes` 各构造两条最小输入，断言 `below→false` / `above→true`，任一不符即 `bench-gate-drift` 退出 2。**不改阈值、不导出新常量**（导出要动 `diff.js`，边界探针已够）。
3. **防 gate 真空通过**：除 `score>=0.90 && gate.passed && failedViews.length===0`，还必须断言 `photos.filter(r=>!r.degraded).length >= minValidPhotos` 且 `degradedPhotos.length <= maxDegraded`。依据：`evaluateStructuralGate([])` 与全 degraded 都返回 `passed:true,minPhotoScore:null`（`diff.js:2546-2547`，本轮实跑）。
4. **不自己实现度量**：直接 `import { runDiff }`，与 CLI 同路径；`JOINT_W` 从模块读并与 manifest 比对（这是**唯一**可逐字段比对的量化配置）。
5. **耗时只记录不判负**：`elapsedSec` 用 `process.hrtime.bigint()`；超过 `maxMinutes` 标 `timedOutOutlier` 但**不判失败**（机器慢不是基准回退）。
6. **LDraw 根目录必须显式限定**：`runDiff` 的 `opts` 解构只有 `outDir/width/height`（`diff.js:2597`），几何固定走 `getModelGeometries(model,cat)`（`:2605`）→ `buildModelGeometries(model,cat)`（`:122`）不传 roots → `LDRAW_ROOTS=[catalog/ldraw-full, catalog/ldraw]`（`loader.mjs:27`），**full 优先**；`grep -n "opts\.baked\|opts\.ldrawRoots" src/core/diff.js` → 无命中。本机 full 是 602MB 未跟踪镜像。方案要求 runner 通过 `buildModelGeometries(model,cat,{roots:['catalog/ldraw']})` 自行烘焙后传给 `runDiff`；`runDiff` 目前未暴露 `opts.baked`，需新增（见 §3.6）。**这是本方案唯一需要改 `diff.js` 的地方**（加可选参数透传，不改任何数值逻辑）。
7. **缺浏览器明确 skip**：复用 `test/anti-anchor-benchmark.test.mjs:47-55` 的探测；无可用浏览器 → `status:"skipped", reason:"no-chromium"`，退出 **3**（本机 Chrome 与 Edge 均在）。
8. **不做外部盘基准**：`mecha`/`cottage` 照片不在仓库（盘点 §5），另立 `bench/external.*.json` 并标"需外部盘"，不进 V1。

### 3.4 耗时与先决条件（实测）

| 阶段 | 实测 | 先决条件 |
|---|---|---|
| 哈希校验 | <1s（未单独计时） | Node 22.13+、`git` 可用 |
| `diff`（GT4，640px，joint，LDraw） | **114.9s** | `dist/viewer.html` 存在（`diff.js:140`）；`catalog/ldraw/` 可解析；Chrome/Edge/playwright chromium |
| `convert-diagnose --no-render` | **1.06–1.4s** | 目录 + 照片；**不需要 dist 与浏览器**（`photo-convert.js:2125-2146` 仅在 `!noRender` 时建 render session） |
| `convert-diagnose`（默认渲染；v9 负样本需要） | **23.7s** | 同上 + 浏览器 |
| 三个缺陷件 `validate`（双审计旗标） | 各 <1s（以 v10 全审计 0.57s 为参照） | 目录 + 模型 |
| **V1 默认合计**（diff + v9 渲染诊断 + v9 diff + 3×validate） | **≈ 114.9 + 23.7 + 107.8 + 3 ≈ 250s（约 4.2 min）** | — |
| V1 `--fast`（跳过 v9 的 diff 与诊断） | ≈ 118s | — |
| `--photo` 单张 diff | 26.2–27.6s | 迭代用 |

**注意**：`0.9263` 绑定上面五元组；任何一项变化（含 `node build.mjs`）都必须重新记录。

### 3.5 验收命令

```bash
node bench/run-photo-benchmark.mjs --manifest bench/manifests/lantern-gt.v1.json
# 0 = blob 全匹配 且 gateProbes 全符 且 score>=0.90 且 gate.passed 且 failedViews=0
#     且 非降级张数>=4 且 degraded<=0 且 4 条负样本按 flags+期望码/分数/处方方向命中
# 1 = 任一断言失败（写 bench/runs/<runId>/summary.json + 逐张 report.json）
# 2 = 输入漂移（blob 不符 / JOINT_W 不符 / gateProbes 不符）
# 3 = 缺浏览器，本次未判通过
# 可选：--fast 跳过 v9 的 diff 与 diagnose；--only diff|diagnose|negatives
```

**本会话未运行这条命令**（`bench/` 不存在）。已单独跑过它的组成部分（§2.3）。不会把"组成部分跑过"写成"验收命令跑过"。

### 3.6 V1 的待办依赖（实施前必须解决）

1. `runDiff` 新增可选 `opts.baked` / `opts.ldrawRoots`（不改数值）。
2. `bench/manifests/` 目录与 `bench/runs/` 的 gitignore 条目。
3. 4 条负样本的 `flags` 与 v9 的 `diagnose.noRender:false` 按 §3.2 写死。

---

## 4. 增量二：`status.json` 与纠正回路的版本化

### 4.1 问题

| 缺陷 | 代码 | 后果 |
|---|---|---|
| `version` 进程内计数，重启归 1 | `tools/session-serve.mjs:64` | `modelVersion` 无法定位模型 |
| `status.json` 无模式、无写入者 | `:54`（解析失败静默 `{}`）、`:127` | 页面显示来源不明的内容 |
| 纠正无处理状态 | `:135-141` | 无法回答"处理了吗" |
| 纠正无模型版本强绑定 | 同上，`modelVersion` 是内存计数 | 模型覆盖后指向不明 |
| SSE `correction` 无消费者 | `src/viewer/session.js:175-189` | 提交后无回显 |
| `/api/info` 的 `photos` 语义分裂 | `snapshot()` 数字（`:76`）vs `/api/info` 数组（`:123`）vs SSE 数字 | 实施者按错语义写；数组无 sha256，"同名同 sha 跳过"需客户端自算 |

### 4.2 方案

**(a) 模型版本 = `{ n, sha }`**

- `snapshot()` 在模型 JSON 可解析后算 `sha256` 前 12 位；`n` 仅用于显示。
- **必须同改 5 处消费点**（评审指出原方案只提 1 处，本轮逐行确认）：

| 位置 | 现写法 | 风险 |
|---|---|---|
| `src/viewer/session.js:9` | `version: -1` 初值 | 类型约定 |
| `:90` | `if (S.version >= 0)` | 对象与数字比较恒 false → **版本芯片永远 hidden** |
| `:114` | `S.version = S.info.version ?? S.version` | — |
| `:124` | `` `已接收新模型 v${S.version}` `` | 渲染 `v[object Object]` |
| `:170` / `:178` | `S.version = info.version` / `data.version` | — |

改为 `v${n}·${sha.slice(0,8)}`，`:90` 用 `S.version?.n >= 0`。

- **迁移**：旧 `corrections.ndjson` 的整数 `modelVersion` 原样保留，新增 `modelSha`（旧记录 `null`）。不重写历史文件。

**(b) `status.json` 增写入者/时间/产物**

```jsonc
{ "schemaVersion": "2", "writtenBy": "bench|harness|photo-loop", "writtenAt": "…",
  "stage": "…",
  "diff": { "score": 0.9263, "gatePassed": true, "reportFile": "…", "runId": "…" },
  "validate": { "errors": 0, "warnings": 0, "audits": ["seam","motion"] },
  "mask": { "degraded": [] },
  "model": { "file": "…", "sha256": "…", "versionN": 7 },
  "photos": { "count": 4, "manifestSha256": "…" },
  "artifacts": [{ "kind": "viewer", "file": "…", "sha256": "…" }] }
```

服务端**只读不写**。页面比较 `status.model.sha256` 与当前 `/api/model` 内容 sha，不一致显示"状态来自旧模型（sha 前 8 位）"。

**(c) 纠正处理记录另起文件**

`work/<id>/corrections.resolution.ndjson`：`{ at, correctionKey, resolution: "applied"|"rejected"|"needs-photo"|"wontfix", by, modelShaBefore, modelShaAfter, diffBefore?, diffAfter?, note }`。`correctionKey = correctionAt + partId`（不依赖行号，append-only 安全）。由执行者写；服务端把 `GET /api/corrections`（`:128`）扩展为合并视图。

**够用的边界**：追踪 = 每条纠正有前后 sha + 结果；恢复 = `model.brick.json` + `status.model.sha256` 可断言"页面看的是哪版"。**不承诺回滚到任意历史版本**。

### 4.3 `createSessionServer` 的真实改动面（纠正"只抽 listen"）

实测 `node -e "import('./tools/session-serve.mjs')"` → **exit 2** 并打印用法。顶层副作用清单：

| 位置 | 副作用 |
|---|---|
| `:33-41` | `process.argv` 解析 + 校验 + `process.exit(2)` |
| `:42-46` | 5 个路径常量（依赖 `ROOT` 与 sessionId） |
| `:47` | `mkdirSync(SESSION_DIR/PHOTO_DIR)` |
| `:64-66` | `version`/`photoVersion`/`lastSig` 初始化（**读文件**） |
| `:80-90` | `setInterval(…, 1000)`（**进程不退出**） |
| `:112-180` | `http.createServer` |
| `:182-186` | `server.listen` + 启动日志 |

工厂化要求：`createSessionServer({ root, sessionId })` 返回 `{ server, close() }`；参数解析/校验只在 `isMain` 分支；`setInterval` 的 timer 必须在 `close()` 里 `clearInterval`；`mkdirSync` 移入工厂；`listen` 由调用方做（测试用 `listen(0)` 取随机端口）。**测试用临时 `root`，不碰真实 `work/`。**

### 4.4 验收（`test/session-serve.test.mjs`）

1. `POST /api/photos` 落盘、重名加后缀、扩展名拒绝、>40MB 返回 413；
2. `GET /api/info` 的 `version` 是 `{n,sha}`，模型改动后 `sha` 变；**并断言 `photos` 是数组、SSE `update` 的 `photos` 是数字**（把语义分裂钉死）；
3. `POST /api/corrections` 行内含 `modelSha`；
4. 写 `corrections.resolution.ndjson` 后 `GET /api/corrections` 返回带 `resolution` 的合并视图；
5. `status.json.model.sha256` 与 `/api/model` 内容一致/不一致两种；
6. `close()` 后无遗留 timer（再次 `listen` 同端口成功）。

### 4.5 本会话未做

未启动服务、未开浏览器、未跑 `node build.mjs`。§4 的页面侧改动**只有代码阅读依据**。

---

## 5. 增量三：`tools/photo-loop.mjs`

### 5.1 阶段表（修正 `--no-render`/`--render` 与 inspect 缺口）

```
node tools/photo-loop.mjs <sessionId> <stage> [--force] [--render] [--limit n]
```

`--render` 是 **photo-loop 自己的**旗标，决定 `diagnose` 是否渲染；它**不会**传给 `convert-diagnose`（后者只认 `--no-render`，传 `--render` 会被静默忽略——本轮实测 exit 0 且仍渲染 23.7s）。

| stage | 做什么 | 调用 | 产物 |
|---|---|---|---|
| `inspect` | 照片扫描 + **机位/roll 确认** | `initPhotoSet`（`photo-convert.js:241`）→ `checkPhotos`（`core.js:4194`）→ 机位校验 | `photos.json`、`photos.check.json`、`photos.pose.json` |
| `scaffold` | 生成脚手架 | `generateScaffoldCode`（`:3019`）/ CLI `scaffold` | `gen-<stage>.mjs`、`<stage>.brick.json` |
| `validate` | 全审计 | `validate(model,cat,{seamAudit,motionAudit,assemblyAudit})`（`core.js:2941,3471-3519`） | `validate.json` |
| `diagnose` | 诊断（默认 `--no-render`；`--render` 时渲染） | `diagnoseConversion`（`:2037`） | `diagnose.json` |
| `diff` | 数值对账 | `runDiff`（`diff.js:2596`） | `diff/report.json`、`diff/<photoId>.png` |
| `export` | 三件套 | CLI `viewer`/`booklet`/`export-ldraw` | `viewer.html`/`booklet.pdf`/`model.mpd` |

### 5.2 `inspect` 必须补的机位校验（原方案的实质缺口）

本轮实测 `photo-init`：

| 照片 | GT 清单 az/el/roll | `photo-init` | `photo-init --reference gt.json` |
|---|---|---|---|
| base_ortho | 225 / -90 / 270 | **0 / 0 / undefined** | 225 / -90 / **undefined** |
| side_flat_1 | 45 / 0 / 270 | **0 / 0 / undefined** | 45 / 0 / **undefined** |
| side_flat_2 | 225 / 0 / 270 | **0 / 0 / undefined** | 225 / 0 / **undefined** |
| top_ortho | 135 / 90 / 180 | **0 / 90 / undefined** | 135 / 90 / **undefined** |

后果（本轮实跑）：

- 用 `photo-init` 清单跑 4 张 diff → **score 0.5041，gate false，minPhoto 0.5398**，2 张触发 `silhouetteIoU` 门禁（`side_flat_1` 0.5615、`side_flat_2` 0.5398）；
- 用 `--reference` 清单跑单张 → **0.2229，gate false**，`bestRoll=0`（清单无 `roll`，单张分支无法靠全局 roll 自愈）。

**要求**：

1. `inspect` 产出的 `photos.json` 必须**每张 exterior 照片都有 `azimuth`、`elevation`、`roll`**；缺失即 `inspect` 失败（`code:"pose-incomplete"`），并给出"用 `calibrate` 逐张标定或人工填 roll"的下一步。
2. 若 `photo-init` 仍不产 `roll`，`inspect` 用 `calibratePhoto`（`diff.js:2826`）对每张做一次低分辨率标定，把 `best.roll` 写入清单——**这是一次真实标定，不是猜数**。
3. `inspect` 的验收断言从"4 条 + sha 匹配"升级为"4 条 + sha 匹配 + `roll` 齐 + `calibrate` 的 `azDelta ≤ 15°`（超差报警但不阻断）"。
4. `photo-init` 是否补 `roll` 输出列为可选改动（会动未跟踪的 3374 行 `photo-convert.js`；优先在 `photo-loop` 侧兜底）。

### 5.3 "可恢复"的定义

- `work/<id>/runs/<runId>/run.json`：`{ runId, sessionId, stage, status: "running"|"ok"|"failed"|"skipped"|"interrupted", startedAt, endedAt, inputs:[{path,blob}], outputs:[{path,bytes}], exitCode, error, nextStage }`。
- **复用判据只看 `inputs` 的 blob**（不看 outputs）：本轮实测 `scaffold` 产物含 `generatedAt`（`photo-convert.js:2926,3032`），同一输入两次生成的 `gen-1.mjs`/`gen-2.mjs` sha256 不同（`5d931af4…` vs `4003e176…`）。用 outputs 判"未变"会永远不符；`inputs` 判据天然正确。
- `status==="running"` 且进程不存在 → 标 `interrupted`，`--force` 可重跑。
- 失败只落 `failed` + 错误原文，**不自动重试**（"恢复"≠"重试"）。
- `runId = stage-<时间戳>-<输入 blob 前 6>`。

### 5.4 耗时（对既有命令实测，非 loop 自身）

inspect <1s（`photo-init` 0.54s + calibrate 未测）｜scaffold ~2s｜validate 0.57s｜diagnose 1.4s（no-render）/ 23.7s（render）｜diff 114.9s（4 张）/ 26.2s（单张）｜export ~17–19s。合计 **≈2.2 min（不渲染）/ 2.6 min（渲染）**。

### 5.5 已知日志错误（不改，但要记录）

纯照片模式生成的脚手架会打印 `[scaffold] 当前 builder 没有 interlockedCross…`，但 `builder.js` **有** `interlockedCross`（本轮确认）。真实原因：`cap.interlock` 为 `null`（`photo-convert.js:2888` 的 `pw === pd` 不成立 → 降级），而降级分支文案（`:3265-3267`）把它写成"builder 没有该方法"。**实施者不要据此去"补原语"**；若修，只改 `:3267` 文案，属可选。

### 5.6 本会话未做

`tools/photo-loop.mjs` 不存在（`ls` → No such file）。无运行证据。

---

## 6. 增量四：页面闭环

### 6.1 改动清单与冲突风险

| 文件 | 状态（本轮实测） | 改动 | 风险 |
|---|---|---|---|
| `src/viewer/main.js` | **M `+1122/-21`** | ① `window.brickkit`（`:1689`）导出 `getPhotoFiles()`；② `loadPhotos`（`:1168`）顶层记录 `lastFiles`（**不能只挂 `loadPhotosFromFiles`**，见 §6.2） | **高**：文件正被并发大改（本轮观测 `cli` 从 341 变 444） |
| `src/viewer/session.js` | **`??`** | 上传同步、版本 5 处、状态 sha 比对、只读面板 | 低 |
| `src/viewer/template.html` | **M** | 加"产物清单"只读区块 | 中 |
| `tools/session-serve.mjs` | **`??`** | 工厂化 + `{n,sha}` + corrections 合并视图 | 中（§4.3） |

### 6.2 三条导入入口都要覆盖（纠正只挂 `loadPhotosFromFiles`）

`src/viewer/main.js` 的照片导入有三条：

1. `#photo-files` → `loadPhotos`（`:1315` → `:1168`）；
2. 拖放 → `loadPhotos`（`:1378-1400`）；
3. `loadPhotosJson`（`:1227`）——清单带 dataUrl 时 `PW.photos` 有图但**没有 `File`**。

只挂 `loadPhotosFromFiles`（`:1186-1209`）的话，"拖入 `.photos.json` + 图片"这条既有路径下页面显示 N 张、服务端 0 张。**必须在 `loadPhotos` 顶层记录 `lastFiles`（含空兜底）**，并让 `session.js` 对 `loadPhotosJson` 路径明确提示"该路径无原始文件，需用 `#photo-files` 重新选择图片"。

### 6.3 上传去重（修正 `photos` 语义分裂）

- `/api/info` 返回 `photos` 是**数组**（只有文件名）；`snapshot()`/SSE 是**数字**。客户端必须用数组。
- 同名是否同内容：客户端 `crypto.subtle.digest('SHA-256')` 自算，与 `GET /photos/<name>` 回取字节的 sha 比对；相同则跳过，不同才上传（服务端自动 `-1` 后缀）。
- 上传后在 `photos.json` 写 `file`（服务端返回的 `saved`）与 `sha256`。
- `inspect` 阶段做一次 `photos.json[].sha256` vs `work/<id>/photos/<file>` 实测 sha 的对账，不一致报 `photo-drift`。

### 6.4 纠正 → 执行 → 恢复

- 提交后页面**不轮询**；等 `photo-loop` 写 `status.json`，SSE `update` 的 `reason:"status"`（`session-serve.mjs:88`）触发刷新。
- "执行"仍由人/Harness 跑 `photo-loop`。**不实现"页面点一下跑 diff"**（会引入服务端执行任意命令，违反 `session-serve.mjs:25-26` 的安全边界）。
- "恢复" = 刷新 → `initSession`（`session.js:162-190`）拉 info/status/model，并用 `status.model.sha256` 判断是否对应当前模型。

### 6.5 导出

保持三条既有路径；新增 `photo-loop export` 写 `work/<id>/exports/` 并记录 sha256。**不改** `main.js:1366` 的 `examples/` 示例命令（改了会指向不存在文件），留到 W6 之后单独处理。

### 6.6 验收（`test/photo-loop.test.mjs`，纯 Node）

1. `examples/lantern-photos-gt/` 4 张建临时会话 → `inspect` 4 条、sha 匹配、**每条有 roll**；
2. `scaffold` → `validate` 0E/0W（纯照片模式本轮已实测可行）；
3. `diagnose --no-render` 产出 `prescriptions`；
4. 重复同 stage → 第二次 `reused`；
5. 改一个输入 → 判 `stale` 重跑；
6. `getPhotoFiles()` 返回 `[]` 时的提示分支。

**不测 `diff`**（单张 26s，4 张 115s，会让 `npm test` 超时）。

---

## 7. 增量五：诊断驱动的有限自动修订

### 7.1 白名单（本轮只保留 R1 + R4）

| # | 触发字段（修正后） | 动作 | 前置条件 |
|---|---|---|---|
| R1 **层厚纠正** | `thicknessMismatch` 且 `abs(v)>=0.18` 且 `modelMeanRelWidth > 0`（**渲染口径**）；`v>0` 含【以板代砖告警】→ plate→brick；`v<0` 含【层厚过满告警】→ brick→plate | 同层同足印换件号，颜色不变 | 必须带渲染的 diagnosis；no-render 处方**一律标不可执行** |
| R4 **孔洞纠正** | `orthoHole.center.present === true`（**不是** `orthoHole.present`） | 按 `center.wFrac/hFrac` 删该区域板件 | `orthoHole.center` 存在 |

**移出本轮**：R2 尺寸纠正（新增件无 `at`，必须手算，违反 §1）、R3 对称重建（需 `detach+attach` + 候选枚举在真实模型上跑通，本轮未验证）。接缝类处方（【悬臂断连/垂直通缝】）**不自动修**，只作为报告项。

### 7.2 R1 的真实可行性（本轮实测，推翻原方案"已验证"的说法）

**(a) no-render 口径必须禁用**：v10 在 `--no-render` 下 5 条处方全为正（`+0.732…+0.876`），因为 `modelMeanRelWidth` 恒 0（`photo-convert.js:742`）。按 `v>0` 触发会把整机薄板换成砖。**R1 只接受 `modelMeanRelWidth > 0` 的处方。**

**(b) 同足印匹配必须排除变体**：`size+h+kind` 会匹配到 `2877`（带格栅）、`3065`（无中管）、`30136`（圆木纹）、`52107`（**侧凸点**，`sideStuds.length>0`）、`98283`（砖纹）。用"名字严格等于 `Brick W x D` / `Plate W x D` 且无 sideStuds/boxes/hollow"过滤后，**只剩 14 对**（原方案写 46 对，是未过滤的）：

```
6x2 2456→3795 | 4x2 3001→3020 | 3x2 3002→3021 | 2x2 3003→3022 | 2x1 3004→3023
1x1 3005→3024 | 10x2 3006→3832 | 8x2 3007→3034 | 8x1 3008→3460 | 6x1 3009→3666
4x1 3010→3710 | 3x1 3622→3623 | 10x1 6111→4477 | 12x1 6112→60479
```

**(c) v10 上 R1 几乎无安全动作**（本轮实测各层的件类型与替换后果）：

| 处方层带 | thicknessMismatch | 该层件类型 | R1 可行性 |
|---|---|---|---|
| `[14.4,21.6]` | **-0.267** | 15 件全 `round`（3941/3062b），0 板 0 砖 | **无件可换** |
| `[21.6,28.8]` | -0.265 | 15 round + 2 plate + 10 brick | `p070 3010→3710` 提交后 **1E `floating` + 12W**（4 seam-disconnected / 7 cantilever-single-stud / 1 scattered-parts） |
| `[7.2,14.4]` | -0.236 | 10 plate + 15 round，0 brick | **无砖可换** |
| `[28.8,36]` | -0.028 | 16 brick + 3 plate（含 `p086/3031` 4×4 板） | 目录**无 4×4 brick** → `3031` 不可换 |

干净可提交的只有 `p084 3001→3020`（0E/0W）；`p075 3003→3022` 产生 1W `step-order`。

**结论（必须写进实现）**：R1 的每条 `replace` **提交后必须重新 `validate`（双审计）**，`errors>0` 或**新增** warning **立即丢弃该条的 `_workingModel` 并标 `rejected-postvalidate`**；不得只看 `apply.passed`。在 v10 上按此规则，R1 的净收益接近 0——这本身是有价值的结论，不应被"已实现"掩盖。

### 7.3 `actions-v1` 的硬约束（本轮实测纠正）

1. **`stateHash` 是自证式的**：`applyActions` 只比对 `request.stateHash !== ctx.stateHash`（`apply.js:75`），**不从 model 重算**。实测 `ctx.stateHash='deadbeef'` + `request.stateHash='deadbeef'` + `state:null` + **空 inventory** → `passed:true, committed:true`。
2. **省略 inventory 会绕过库存门禁**：`apply.js:649-652` 只在"有该件号记录且全被消费"时拒绝。实测**空 inventory** 也能 committed（原方案把它归因给 CLI，实际 API 侧同样绕过）。**必须显式构造 available inventory 并作为硬约束。**
3. **`inspectFromModel` 的 hash ≠ 提交后的 hash**：hash 覆盖 inventory（`state.js:124-127` 的 `stateHashOf({nodes, connections, inventory})`）。实测 `911b2f20…` → 提交后 `3fca9b2c…`。必须用**与提交同一份 inventory** 重算，并把同一值同时写 `ctx.stateHash` 与 `request.stateHash`。
4. **`replace` 用 `target.partInstanceId`**（`apply.js:576`），**不是** `candidateId`（那是 `attach_part` 的，`apply.js:292`）。给 `replace` 传 `candidateId` 会被忽略。
5. **`committed` 后 validate 失败不回滚**：`commitToClient`（`apply.js:272-279`）已回写 `ctx.state`。事后 validate 失败必须**调用方丢弃 `_workingModel`**，不能指望 `applyActions` 回滚。
6. **`undo` 仅限本批次**：`appliedActionIds` 是批次内 Map（`apply.js:105`），跨批 `undo` → `undo-unknown`（`:207-208`；判据是 `appliedActionIds` 里没有该 id）。回退手段只能是 `before.brick.json` 快照。

### 7.4 修订执行流程（修正版）

```
diagnose.json（必须 modelMeanRelWidth>0）
  → compilePrescriptionsToActions(model, diagnosis, catalog)   // 纯函数，输出无 at/rot
  → 显式构造 available inventory（bom() 每条 qty 个 token）
  → hash = inspectFromModel(model,cat,{inventory}).stateHash   // 同一份 inventory
  → applyActions({model,cat,stateHash:hash,state:si.state,inventory}, request)
  → 若 committed：validate(_workingModel, {seamAudit:true, motionAudit:true})
      ├─ 0E 且无新增 warning → 接受，写盘，记 modelShaBefore/After
      └─ 否则 → 丢弃 _workingModel，标 rejected-postvalidate，继续下一条
  → 每条动作前把当前 model 复制成 runs/<runId>/before-<n>.brick.json（唯一回退手段）
```

### 7.5 新增纯函数

```js
// src/core/photo-revise.js（新文件，避免继续膨胀 3374 行的 photo-convert.js）
export function compilePrescriptionsToActions(model, diagnosis, catalog, opts = {}) { … }
// → { actions: [...], skipped: [{prescriptionIndex, reason}] }
```

规则：
1. 层带用 `partBoxes` 的 y 区间求交（不靠 `step`）；
2. 只处理 `abs(thicknessMismatch)>=0.18 && modelMeanRelWidth>0`；
3. 同足印查表只用 §7.2(b) 的 14 对严格形；
4. 输出动作**只有** `{ id, op:"replace", target:{partInstanceId}, color, repair:{replacePartId} }`——**不含 `at`/`rot`/`candidateId`**；
5. R4 读 `diagnosis.orthoHole?.center?.present`。

### 7.6 验收（`test/photo-revise.test.mjs`）

1. 受控 diagnosis（某层 `thicknessMismatch` 改 +0.3 且 `modelMeanRelWidth>0`）→ ≥1 条 `replace`，**所有动作无 `at`/`rot`/`candidateId`**；
2. 一条 `replace` 跑 `applyActions`（correct hash + available inventory）→ `committed:true`；`validate` 0E/0W；
3. `p001 3020→3001`（本轮实测 `collision` 与 `p008`）→ `passed:false, rolledBack:true`，模型字节不变；
4. `repairMode:false` → `repair-not-allowed`；
5. 空 inventory → **断言必须拒绝**（本轮实测当前实现会 committed——这条测试会先红；方案选择在 `photo-revise` 侧强制校验 `inventory.length>0`，**不改 `apply.js`**）；
6. `modelMeanRelWidth===0` 的处方 → `skipped`，reason `no-render-thickness`；
7. `orthoHole.present` 存在但 `center.present` 缺失 → `skipped`，reason `hole-center-missing`。

**本会话未运行**该测试（文件不存在）。第 3/4/5 条是命令行手工验证过的行为。

---

## 8. 实施顺序、文件归属、并发

### 8.1 约束

工作树 `git status --porcelain | wc -l` = **4861**（本轮复测值；本会话 v1 时为 4824，期间 `cli` 与 `assets-v1/index.js` 被他人改动）。本轮实测 numstat：`builder 1876/27`、`diff 1629/88`、`core 1396/127`、`main 1122/21`、`cli 444/21`、`assets-v1/index 255/20`、`ldraw 50/8`。

规则：
1. 不做跨文件格式化/重构；
2. 新文件优先（`bench/`、`src/core/photo-revise.js`、3 个测试）；
3. 既有文件只做表格里列出的最小改动；
4. **开工前必须 `git status --porcelain -- <目标文件>` 并记录 numstat**，与本文不符先停。

### 8.2 工作包

| # | 工作包 | 文件 | 依赖 | 本轮可落实 |
|---|---|---|---|---|
| **W0** | **可分发面决策**：14 个未跟踪文件（7 基准资产 + 5 实现/文档 + 2 被 import 模块，清单见 §2.4(c) 末段）+ 7 个已跟踪大改文件（builder/diff/core/main/cli/assets-v1-index/ldraw）+ `dist/viewer.html` + 2 份盘点文档；并决定哈希口径（`git hash-object` blob，或扩 `.gitattributes` 到 `src/**`/`catalog/*.json`/`examples/*.json`） | 决策，不改代码 | — | **不能**（`git add` 属用户） |
| **W1** | 基准 manifest + runner（含 4 条负样本 flags、gateProbes、minValidPhotos） | 新增 `bench/manifests/lantern-gt.v1.json`、`bench/run-photo-benchmark.mjs`；`.gitignore` 加 `bench/runs/`；`src/core/diff.js` 加可选 `opts.baked`/`opts.ldrawRoots`（不改数值） | W0 | **能** |
| **W2** | 会话服务工厂化 + `{n,sha}` + corrections 合并 | `tools/session-serve.mjs`（整段搬进工厂，§4.3）；`src/viewer/session.js`（5 处 version + 状态 sha） | 无 | **能** |
| **W3** | 会话服务单测 | 新增 `test/session-serve.test.mjs` | W2 | **能** |
| **W4** | 文档 6 处旧阈值（**统一清单**：`README.md:94`、`cli/brickkit.mjs:88`、`docs/数据格式.md:357`、`SKILL.md:54`、`CLAUDE.md:59`、`src/viewer/photo-workbench.js:552`）；`照片还原链路.md:152,185,224` 另列**待裁决**，不计入 | 6 个文件各 1 处 | 无 | **能**（建议单独提交） |
| **W5** | `photo-loop.mjs` 四阶段 + 机位校验 | 新增 `tools/photo-loop.mjs`、`test/photo-loop.test.mjs` | W2 | **能**（机位校验是新增工作量） |
| **W6** | 页面闭环（`loadPhotos` 顶层记录 + 产物清单 + 纠正回显） | `src/viewer/main.js`（≤10 行，`loadPhotos` 与 `window.brickkit` 两处）、`src/viewer/session.js`、`src/viewer/template.html` | W2、W5 | **能**，需真浏览器验证（未做） |
| **W7** | R1 + R4 | 新增 `src/core/photo-revise.js`、`test/photo-revise.test.mjs`；`photo-loop.mjs` 加 `revise` | W5 | **能（R4）**；**R1 限定**：v10 上净收益≈0，只作为"逐条提交 + 逐条验证"的能力，不承诺分数提升 |
| **W8**（不做本轮） | R2 / R3 | — | — | **不能** |
| **W9**（不做本轮） | 真实照片扩展 / 实物复拼 | — | 用户 | **不能** |

### 8.3 文件归属

| 文件 | owner | 规模 | 备注 |
|---|---|---|---|
| `bench/**` | W1 | 全新 | — |
| `src/core/diff.js` | W1 | +2 可选参数 | 已 M `1629/88`；只加参数解构与透传，**不动任何阈值/权重** |
| `tools/session-serve.mjs` | W2 | 大（工厂化） | `??`；风险集中在此 |
| `src/viewer/session.js` | W2+W6 | 中小 | `??` |
| `src/viewer/main.js` | W6 | ≤10 行 | 已 M `1122/21`，**最后做** |
| `src/viewer/template.html` | W6 | 小 | 已 M |
| `tools/photo-loop.mjs` | W5 | 全新 | — |
| `src/core/photo-revise.js` | W7 | 全新 | — |
| `cli/brickkit.mjs` | W4 | 1 行 | 已 M `444/21` |
| `README`/`数据格式`/`SKILL`/`CLAUDE`/`photo-workbench.js` | W4 | 各 1 处 | `photo-workbench.js` 是 `??` |

并发规则：开工前查 status + numstat；`main.js` 只允许 `loadPhotos` 与 `window.brickkit` 两处各 ≤5 行；新文件不复用 `out/`、`work/`。

---

## 9. 本轮能落实 vs 依赖用户

### 9.1 能落实（有代码路径 + 实测支撑）

1. **W1 基准 runner**：分数/耗时/哈希/gate 边界/负样本旗标全部实测可复现；`runDiff` 的 `opts.baked` 是唯一代码前置。
2. **W2/W3 会话版本化**：改动点定位到行（`session-serve.mjs:33-47,64-66,80-90,112-186`；`session.js:9,90,114,124,170,178`）；工厂化边界已实测（import 即 exit 2）。
3. **W5 四阶段**：`photo-init` 0.54s、`scaffold` 1.9s、`validate` 0.57s、`diagnose --no-render` 1.4s，纯照片 scaffold 0E/0W 实测。
4. **W4 六处文本**。
5. **W7 的 R4**：字段已确认为 `orthoHole.center.present`（v10 为 `false`，需构造阳性夹具）。
6. **W7 的 R1 机械能力**：`actions-v1` 四道门禁（collision / replace-disconnected / inventory-insufficient / repair-not-allowed）实测按设计拒绝；补 available inventory 后 `p084 3001→3020` 成功且 0E/0W。

### 9.2 有条件 / 净收益有限

- **R1 在 v10 上几乎无净收益**（§7.2c）：`-0.267` 层全是圆件、`-0.236` 层全板无砖、`3031` 无 4×4 砖等价、`p070` 替换引入 floating。R1 只能作为"逐条试 + 逐条验"的能力，**不能宣称提升分数**。
- **R3 对称重建**：`diagonalQuad` 有测试（`anti-anchor:126-194`），但接到"删旧+建新+保持 step"未验证；且会改 `step`，可能新增 `step-order`/`insertion-blocked`（v10 已有 1 条）。

### 9.3 依赖用户

| 项 | 原因 |
|---|---|
| 真实照片扩展 | 仓库只有灯笼 4 张；mecha 依赖 `D:/bingdown`（4 张 `media_*` 未定位）；cottage 25 张全缺 |
| 实物复拼 | 无实物可核 |
| 盲测独立性 | GT 与 symmetric 同批且参与过迭代 |
| `git add` / W0 | 仓库治理决定 |
| 真浏览器验证 | 本会话未启服务/浏览器 |
| 文档"趋势参考 vs 双门槛"裁决 | `照片还原链路.md` 与 AGENTS.md 是两条流程，需 owner 决定 |

> **2026-12-03 更新（P3 最小 Holdout 框架已落地）**：上表的「盲测独立性」不再是「完全没有机制」——
> 仓库现在有可机器判定的留出协议（[holdout-run-protocol.md](holdout-run-protocol.md)）：
> `brickkit-holdout-plan/1` 方案 + `evaluationView` 一次性凭据 + append-only ledger + 跨基准泄漏检查，
> 入口是 `node tools/eval-holdout.mjs`。**但它仍然缺数据**：`bench/fixtures/holdout.plan.v1.json`
> 是空 `families` 的 `declared` 方案，所以 `eval-holdout` 只能 exit 4 `holdout-not-collected`。
> 也就是说：机制有了，结论没有——仍然不能宣称盲测通过，直到真的采集到隔离的留出实物。

---

## 10. 验收脚本一览

| # | 命令 | 关键参数 | 耗时 | 先决条件 | 本会话 |
|---|---|---|---|---|---|
| **V1** | `node bench/run-photo-benchmark.mjs --manifest bench/manifests/lantern-gt.v1.json` | `--manifest`、`--fast`、`--only diff\|diagnose\|negatives`、`--record` | **~250s**；`--fast` ≈118s | W1 完成；blob 全匹配；`diff.js` 支持 `opts.baked`；`dist` 存在；浏览器 | **未运行** |
| V2 | `node cli/brickkit.mjs diff …v10… --photos examples/lantern.photos.gt.json --dir examples/lantern-photos-gt --out-dir out/<x> --pretty` | `--w 640` / `--mode joint` / `--geom ldraw` / `--photo <id>` | 114.9s / 单张 26.2s | 同上 | **已运行**：0.9262881600924492 / gate true / minPhoto 0.9144 |
| V3 | `node cli/brickkit.mjs validate <model> --photos <p> --seam-audit --motion-audit --assembly-audit --pretty` | **4 个** CLI 旗标（`strict-assembly`/`seam-audit`/`motion-audit`/`assembly-audit`） | 0.57s | 目录 | **已运行**：v10 0E/0W；加 `--assembly-audit` → 1W `insertion-blocked` |
| V4 | `node cli/brickkit.mjs convert-diagnose <model> --photos <p> --dir <d> [--no-render] [-o out.json]` | **只有 `--no-render`**（无 `--render`） | 1.4s / 23.7s | 渲染需浏览器 | **已运行**：v10 5 条（全正，no-render）/ 4 条（全负，render）；v9 同上 |
| V5 | `scaffold --photos … --dir … [-m model] -o <gen.mjs> [--dims WxDxH]` + `node --check` + `node <gen.mjs>` + `validate` | `-m`/`--dims`/`--base-*`/`--symmetry`/`--no-cap` | 1.9s + 0.35s + 0.57s | 脚本须在仓库内执行（`cli:109-110`） | **已运行**：188 件 0E/0W；纯照片 148 件 0E/0W |
| V6 | `node --test test/anti-anchor-benchmark.test.mjs` | 无 | 20.03s（A1 19.51s） | Chrome/Edge | **已运行**：6/6 pass |
| V7 | `node cli/brickkit.mjs check-photos <photos> --dir <dir>` | `--model` | 0.53s | — | **已运行**：`complete:false`，have 2/14，**5 warnings** |
| V8 | `node cli/brickkit.mjs check-observations <obs> --model <m> [--diff-report r.json]` | `--diff-report` | <1s | — | **已运行**：18/18，poisoned 0 |
| V9 | `node cli/brickkit.mjs viewer\|booklet\|export-ldraw <model> -o <out>` | `-o`/`--geom` | 0.5s / 16.3–18.2s / 0.4–0.5s | — | **已运行** |
| V10 | `npm test`（磁盘 67 个 / 存在且已跟踪 48 个 / 未跟踪 19 个） | `--test-concurrency=2` | 未测 | — | **未运行**（按要求留给脚本） |
| V11 | `node tools/eval-dataset.mjs <ds> --strict` / `--holdout-status <plan>` | `--strict` / `--holdout-status` / `--report` | <1s | — | 见 `docs/holdout-run-protocol.md` §8 |
| V12 | `node tools/eval-holdout.mjs --dataset <ds> --plan <plan> --report <out> --json` | `--plan` / `--pred` / `--run-id` / `--no-diff` / `--bench-dir` | <1s（pending 路径） | collected 时需 `--pred` + `--run-id` | **已运行（pending）**：exit 4 `holdout-not-collected`，ledger 未写 |

**V1 通过判定（全部满足）**：
1. 五元组 blob 全匹配；
2. `gateProbes` 三组 `below→false` / `above→true`；
3. `score>=0.90`；
4. `gate.passed===true` 且 `failedViews.length===0`；
5. **非降级张数 ≥ 4 且 `degradedPhotos.length === 0`**；
6. 4 条负样本按各自 `flags` 命中期望（v9：validate 0E/0W + diff 区间 + **渲染口径** ≥1 条负号层厚处方；3 个缺陷件：code 多重集精确相等）；
7. `JOINT_W` 与 `cliThresholdLiteral` 与 manifest 一致。

任一不满足 → 1；输入漂移 → 2；缺浏览器 → 3。

---

## 11. 风险

| 风险 | 证据 | 缓解 |
|---|---|---|
| 基准随工作树漂移 | 0.9225（2026-11-05）vs 0.9263（本轮）；`diff.js` +1629/-88 | V1 绑 blob；一变即退出 2 |
| **`dist/viewer.html` 已跟踪但工作树 ≠ HEAD** | HEAD `d0a81cd4…`（无 sb-stage）vs 工作树 `d7601809…`（有 sb-stage） | manifest 记工作树 blob 并注明差异；**不假设 `node build.mjs` 能重建出 HEAD 版** |
| **CRLF 使 sha256 跨平台失配** | `core.autocrlf=true`；同内容 sha256 `98e0a4fe` vs `6d393d8b` | 用 `git hash-object`；或扩 `.gitattributes` |
| **LDraw full 优先** | `loader.mjs:27` 顺序 + `diff.js:2596` 不传 roots | `diff.js` 加 `opts.ldrawRoots`；manifest 记实际 root |
| `catalog/ldraw-full` 602MB 未跟踪 | `du -sh`；`.gitignore:9` | 只用 `catalog/ldraw`（714 .dat，已跟踪）；v10 15 件 15/15 命中 |
| **gate 真空通过** | `diff.js:2546-2547`：空/全 degraded → passed true | `minValidPhotos`/`maxDegraded` 断言 |
| 页面闭环未真浏览器验证 | 未启服务 | W6 后补 |
| **自动修订改坏模型** | `committed` 后 validate 失败不回滚（`apply.js:272-279`）；跨批 `undo` 无效（`:105,207-208`） | 逐条 `before-<n>.brick.json` 快照 + 逐条 post-validate + 丢弃 `_workingModel` |
| **空 inventory 绕过库存门禁** | 本轮实测空 inventory 也 committed | `photo-revise` 强制 `inventory.length>0` 且含目标件号 |
| `--assembly-audit` 在 v10 已有 1W | `p041 insertion-blocked` | 基准不要求该旗标零警告；manifest 记 `assemblyAuditWarnings:1` |
| 并发写 `main.js` / `cli` | `main.js +1122/-21`；`cli` 从 341→444 | 最后做、单点改、开工前查 numstat |
| `scaffold` 产物不确定 | `generatedAt` 进头注释（`photo-convert.js:2926,3032`）；两次生成 sha 不同 | 复用判据只看 `inputs` |
| `interlockedCross` 降级日志嫁祸 builder | `photo-convert.js:3265-3267` 文案 vs `cap.interlock=null`（`:2888`） | 记录，不让实施者去"补原语" |

---

## 12. 本会话执行过的检查（v2 新增在前）

```bash
# —— v2（按评审修正）——
git ls-files -s dist/viewer.html                 # → 100644 … dist/viewer.html（已跟踪）
git status --porcelain -- dist/viewer.html       # →  M
git show HEAD:dist/viewer.html | sha256sum       # → d0a81cd4…
sha256sum dist/viewer.html                       # → d7601809…
git show HEAD:dist/viewer.html | grep -c sb-stage # → 0
grep -c sb-stage dist/viewer.html                # → 3
git show HEAD:src/core/diff.js | grep -c evaluateStructuralGate               # → 0
git show HEAD:src/core/builder.js | grep -c "interlockedCross\|diagonalQuad"  # → 0
git show HEAD:cli/brickkit.mjs | grep -c "scaffold\|convert-diagnose\|seam-audit"  # → 0
node --input-type=module -e "import * as d from './src/core/diff.js'; console.log(Object.keys(d).filter(k=>/gate|threshold/i.test(k)))"
# → ['evaluateStructuralGate']（阈值未导出）
# gate 边界探测：0.4799→false / 0.4801→true；0.5399→false / 0.5400→true；0.4199→false / 0.4200→true
evaluateStructuralGate([])                        # → {passed:true,minPhotoScore:null}
evaluateStructuralGate([全 degraded])             # → {passed:true,minPhotoScore:null}
grep -n "flag('seam-audit')\|flag('motion-audit')\|flag('assembly-audit')\|flag('strict-assembly')" cli/brickkit.mjs
# → :156 :157 :159 :150（4 个）
node cli/brickkit.mjs convert-diagnose … --no-render --render   # → exit 0，仍渲染 23.7s，poseCalibration 4（--render 被忽略）
node -e "import('./tools/session-serve.mjs')"    # → 打印用法，exit 2
node cli/brickkit.mjs photo-init examples/lantern-photos-gt -o … --no-subject
# → az 全 0，el 仅 top=90，roll 全 undefined
node cli/brickkit.mjs photo-init … --reference examples/lantern.photos.gt.json
# → az/el 复制，roll 仍全 undefined
node cli/brickkit.mjs diff …v10… --photos <photo-init 清单> --dir examples/lantern-photos-gt
# → 0.5040975398394901，gate false，minPhoto 0.5398，2 张 silhouetteIoU 门禁
node cli/brickkit.mjs diff …v10… --photos <reference 清单> --photo lantern_gt_side_flat_1
# → 0.2229203261391914，gate false，bestRoll 0
node cli/brickkit.mjs check-photos examples/lantern.photos.gt.json --dir examples/lantern-photos-gt
# → complete:false, have 2/14, missing 12, warnings 5（resolution×4 + detail×1）
git config --get core.autocrlf                    # → true
# 同内容 CRLF/LF 两份：git hash-object 相同 e487ad91…；sha256sum 98e0a4fe… vs 6d393d8b…
# orthoHole keys ['top','bottom','center']；orthoHole.present undefined；center.present false
# v9 no-render thicknessMismatch → [0.876,0.838,0.758,0.733,0.732]；modelMeanRelWidth 全 0
# v10 render thicknessMismatch → [-0.267,-0.265,-0.236,-0.028]（23.68s）
# v10 各层件类型：[14.4,21.6] 15 round / 0 plate；[21.6,28.8] 15 round+2 plate+10 brick；
#                  [7.2,14.4] 10 plate+15 round；[28.8,36] 16 brick+3 plate
# 严格同形 plate/brick 对（排除 sideStuds/boxes/hollow 与变体名）→ 14 对
# replace 后果（correct hash + available inventory）：
#   p084 3001→3020 → 0E/0W
#   p075 3003→3022 → 0E/1W(step-order)
#   p070 3010→3710 → 1E(floating)/12W(4 seam-disconnected + 7 cantilever-single-stud + 1 scattered-parts)
# applyActions(stateHash='deadbeef' ×2, state:null, inventory:[]) → passed:true committed:true
# applyActions(correct hash, inventory:[])                       → passed:true committed:true（库存门禁被绕过）
# inspectFromModel hash 911b2f20… / 提交后 3fca9b2c…             → 不相等
node cli/brickkit.mjs scaffold … --dims 10x10x36 -o g1.mjs       # 连跑两次
# → g1 5d931af4… vs g2 4003e176…（generatedAt 导致不确定）
# plan.cap = {mode:"mirror", interlock:null（pw≠pd 降级）}；builder 确有 interlockedCross
node cli/brickkit.mjs validate fixtures/mecha.motion-defect --seam-audit      # → 0E, 2W（mech-collision 消失）
node cli/brickkit.mjs validate fixtures/cottage.pin-incomplete --motion-audit # → 0E, 1W（vertical-through-seam 消失）
git ls-files --error-unmatch src/viewer/photo-workbench.js src/core/assets-v1/fixtures.js  # → 均未跟踪
ls test/*.test.mjs | wc -l → 67；git ls-files 'test/*.test.mjs' | wc -l → 51；tracked-deleted 3

# —— v1（沿用的基线实测）——
node cli/brickkit.mjs diff …v10… --out-dir out/plan-probe-diff-v10
# → 0.9262881600924492 / gate true / minPhoto 0.9144 / yawDelta 0；114.9s
diff v9 → 0.7939240582150254 / gate true / minPhoto 0.7455 / yawDelta 30；107.8s
validate v10 全审计 → 0E/0W（88 件）；+--assembly-audit → 1W insertion-blocked p041
node --test test/anti-anchor-benchmark.test.mjs → 6/6 pass，20.03s
scaffold -m v10 → 1.9s，9x12x36，symmetry none；gen 0.35s → 188 件，validate 0E/0W
scaffold --dims 10x10x36 → 148 件，validate 0E/0W
check-observations v10 + --diff-report → ok true，18/18，poisoned 0
viewer 0.55s(4.50MB) / booklet 18.2s(18 页 3.69MB) / export-ldraw 0.53s
sha256sum：v10 664c520f…、gen b38968ba…、photos.json 1de1b6e5…、parts 3d932447…、
           parts-ldraw a6bbcb80…、colors 4652bcf5…、ldraw manifest 250b36e5…、
           diff 98e0a4fe…、photo-convert beeb0e80…、builder 62e0ce27…、v9 9b151938…
           4 张 GT d29906d1/5a44dc34/4fc17d6a/3169dd27（与清单 4/4 吻合）
```

**明确未运行**：`npm test` / `npm run test:all`；`node build.mjs`；`node tools/session-serve.mjs`（未启动、未开浏览器）；`npm run qa`；`bench/run-photo-benchmark.mjs`；`tools/photo-loop.mjs`；`test/session-serve.test.mjs`、`test/photo-loop.test.mjs`、`test/photo-revise.test.mjs`（均不存在）；A1 的默认 72s 渲染口径（只跑了 `sweepAzRange:[0]` 的 19.5s 口径）。

---

## 13. 结论

本轮可交付：**W1 五元组基准 runner（含 gate 边界探针、minValidPhotos 防真空、4 条负样本 flags、LDraw roots 限定）+ W2/W3 会话版本化与工厂化 + W5 四阶段编排器（含机位/roll 校验）+ W4 六处文本 + W7 的 R4 与"逐条验证"的 R1 能力**。

**R1 在 v10 上净收益≈0**（`-0.267` 层全圆件、`3031` 无 4×4 砖等价、`p070` 替换引入 floating）——方案如实标注，不用"已实现"掩盖。R2/R3 移出本轮；真实照片/实物复拼/盲测/`git add`/真浏览器验证依赖用户。

`dist` 已跟踪但工作树 ≠ HEAD、CRLF 使 sha256 跨平台失配、HEAD 版缺全部新功能、两个未跟踪模块被已跟踪文件 import——这四条使"换机器可复跑"目前不成立，W0 是硬前置。
