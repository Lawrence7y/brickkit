# 60239 独立重建 · 最终交付报告（停止，不再补救）

> 性质：**最终交付整理**。本会话只读 `out/60239-fresh-evaluation/.round-ledger.json`、两轮目录、锁定 rubric/expectation 及其 `.sha256` sidecar、`report.json` / `score.json` / `validate.json` / `build-trace.json` / 日志文件与生成器脚本；**只写本文件**。未改代码、模型、判据、报告或历史产物；未运行任何重建 / validate / render / build / 测试重跑；未重置 / 清理 / 提交 / 推送；未删历史产物。按协议「第二轮结果无论好坏都停止并评分」，**本轮已停止，不追加第三轮、不重开工作流**。

---

## 0. 醒目标记

> **模型评分 67/100，带保留；按交付口径标「未合格 / 说明书还原未完成」。提供的是「可用预览」，不是「还原完成的说明书成品」。**
>
> - 独立评分员 `score.json` 记 `qualified: true`、verdict「有保留的通过」，依据是**硬失败复核 = 0**（初轮 3 项已清除、未触发 59 封顶）。
> - 但 rubric/expectation 未定义 60/合格分数线，且最终成果仍有：视觉 V4 人仔入舱 = **0/10**、交付门禁 **1 项未全绿**（全量测试 1007 项 1006 pass / 1 fail）、无实拍 `diff` 数值门禁、无 A4 拼装图纸 `.booklet.pdf`。按用户交付口径「模型不合格也交付可用预览但醒目标不合格，**不声称说明书还原完成**」，本报告统一以「**未合格 / 说明书还原未完成**」定性；`qualified: true` 仅是评分员「无硬失败」的技术标记，不等于说明书保真验收通过。
> - 打开下面的网页只能预览本轮重建的 3D 模型，**不能当作官方 60239 说明书逐步还原完成的证明**。

---

## 1. 最终分 / 100 与四类分项

最终分取唯一补救轮（remedy）独立评分 `out/60239-fresh-evaluation/remedy-mw9meimy-5f292b1c/score.json:7-9`：`score = rawScore = finalScore = 67`（硬失败复核 0，不触发 `finalScore = min(rawScore, 59)` 封顶）。

| 类别 | 得分 | 满分 | 依据 |
|---|---|---|---|
| 视觉说明书保真 | 20 | 40 | `score.json:15`（V1 7 + V2 6 + V3 7 + V4 0） |
| 物理装配 | 22 | 30 | `score.json:16`（P1 9 + P2 9 + P3 4） |
| 说明书逐步忠实 | 17 | 20 | `score.json:17`（M1 5 + M2 8 + M3 4） |
| 交付 | 8 | 10 | `score.json:18`（D1 4 + D2 4） |
| **合计** | **67** | **100** | `score.json:7` |

12 个子项逐项 evidence 见 `score.json:20-93`。分项复核（独立读取原始落盘）：
- `report.json` → `validation.exitCode=0 / ok=true / errors=0 / warnings=0 / info=4`，`sixAuditCodes.counts` 六码全 0、`total=0`（`logs/validate.json` 一致）。
- `report.json` → `bom.executed=true / pass=true / expectedInstances=91 / modelInstances=91 / missing=[] / extra=[]`。
- `report.json` → `consistency.hashEqual=true / deepEqual=true / sourceParts=embeddedParts=91 / passed=true`；实测 `model.viewer.html` sha256 `= 85b1965a…` 与 `consistency.webpageSha256` 一致。
- `report.json` → `cleanRebuild.completed=true / dirWasEmptyAtStart=true / forbiddenImportHits=[] / forbiddenReadHits=[] / oldModelLoaded=false / oldReportLoaded=false / bakeCacheReused=false`；`source.cacheDisabled=true / freshProcess=true / pid=32628 / nodeVersion=v22.22.2`、`inputFingerprint` 17 项。

## 2. 硬失败

- **初轮（initial）：3 条硬失败**，见 `out/60239-fresh-scoring/score.json:44-49` 与初轮 `report.json`（`hardFailures` 数组长度 3、`gateFailures` 长度 2）：
  1. `validate` exitCode=1，`ok:false`,`errors=2`（`rest-support-unstable` 重心越界 0.266 格、`floating` p082–p085 4 件），`warnings=11`；
  2. 六结构审计码非 0：`vertical-through-seam=5 / cantilever-single-stud=4 / stud-intrusion=2`（total 11）；
  3. BOM `pass=false`：`expectedInstances=91` vs `modelInstances=87`，`missing=["11209/0","11208/71"]`，轮 3 处 `unresolved=no-legal-wheel-snap`。
  - ④「未完成清洁重建」未触发（如实记为未触发，见初轮 `score.json:48`）。初轮 `finalScore = min(22, 59) = 22`、`qualified=false`。
- **补救轮（remedy）：0 条硬失败**（`score.json:94-95`、`report.json:hardFailures=[]`、runner `hardFailures:0`、ledger `remedy.hardFailures=0` 四处一致）。故最终分不套 59 封顶。
- **仍有 1 项交付门禁失败（非硬失败）**：`gateFailures=[{gate:"full-explicit-tests",exitCode:1,...}]`，runner `ok:false` 仅因此而来，不是硬失败。`logs/tests-full-explicit.stdout.txt` 实读：`# tests 1007 / # pass 1006 / # fail 1`，失败子测试 `not ok 605 - 真实 manifest：结构合规、无绑定漂移…`（`code.core/loader/viewerHtml` 3 处 blob-mismatch）；runner `noAutoFix=true`、未 `--freeze`、未静默改期望、如实传播 exitCode=1。

## 3. 首轮对比（不沿用初轮分数）

| 指标 | 初轮 initial | 补救轮 remedy |
|---|---|---|
| 评分 | 22（`out/60239-fresh-scoring/score.json:43`） | 67（本轮 `score.json:7`） |
| 硬失败 / 门禁失败 | 3 / 2 | **0** / 1 |
| 模型件数 | 87（初轮 `model.brick.json`） | **91**（与官方 BOM 缺 0 多 0） |
| `validate` | `ok:false`, errors=2, 六码 total=11 | `ok:true`, errors=0, 六码 total=0 |
| `modelSha256` | `2072100b…`（ledger:15） | `692e05f2…`（ledger:32）**≠**，全新空目录重建非 patch |
| `builderVersionHash` | `2ba6aa03…`（初轮 `build-trace.json`） | `24923c7c…`（补救轮 `build-trace.json`，本会话按 `BOTTOM_LAYER_FILES` 重算一致） |
| `unresolved` | 3 条 `no-legal-wheel-snap`（step45） | `[]`，`buildTrace` 91 条逐步可追溯 |
| 视觉 | 散架 / ghost、机盖 `up=-z`、警灯 y=26.5 悬空、~2 轮、人仔站立车外 | 六向+双透视可辨识完整警车；但 V4 人仔入舱仍 0/10 |

分类：视觉 7→**20**/40、物理 3→**22**/30、说明书 7→**17**/20、交付 5→**8**/10。视觉提升有限的主因是 V4=0 与 p134 白竖件 / 轮轴高差（见 §7）。

## 4. 唯一一次补救的实际内容（核对结果）

**次数核对（本会话实跑）**：
- `out/60239-fresh-evaluation/.round-ledger.json` 实读 `entries` 共 **2** 条：`initial`(1) + `remedy`(1)。
- 命令 `find out/60239-fresh-evaluation -maxdepth 1 -type d -name "remedy-*"` 输出**仅** `out/60239-fresh-evaluation/remedy-mw9meimy-5f292b1c`；全目录仅 initial、remedy 两个轮次目录。→ 符合协议 §2「全项目仅 1 次 remedy」、§1「两轮上限」，**无第三轮、无绕过目录**。
- **独立目录 / 输入来源核对**：两轮目录独立（`-mw9i7v4b-16a8c2d9` / `-mw9meimy-5f292b1c`），`dirWasEmptyAtStart=true`、`modelWrittenToRoundDir=true`。两轮 `sourceChain` 同一官方输入集：官方 PDF `assets/instructions-lego/60239_book1.pdf`、`out/manual-pages/60239`、`examples/60239/manual-pages.manifest.json`、`examples/60239.plan.json`、`examples/60239.bom.json`、`catalog/parts.json + parts-ldraw.json`、官方 LDraw `.dat`、`src/core/* + src/ldraw/* + src/viewer/main.js`（见补救轮 `build-trace.json:sourceChain`）；`inputFingerprint` 17 项。生成器 `scripts/gen-60239-from-manual-fresh.mjs:6-14` 静态声明只用通用 `createBuilder / findCandidates / snapPart / validate / partBoxes / partConnectors`，不 import 旧 `60239-*` 模块、不加载旧模型 / 旧 viewer / 旧报告 / bake 缓存；`FORBIDDEN_OUT` 守卫在 `:100-104`。`cleanRebuild.forbiddenImportHits=[] / forbiddenReadHits=[] / oldModelLoaded=false / oldReportLoaded=false / bakeCacheReused=false`，`cacheDisabled=true`、`freshProcess=true`（`pid=32628`），每轮新进程。

**锁定锚核对（本会话实跑 `node -e crypto.createHash('sha256')…`）**：
- `docs/60239-fresh-scoring-rubric.json` → `b8ca8741d509f370f9089019ab5b563fc9957cda756f5b19b0b362337ed5f37c`，与 `docs/60239-fresh-scoring-rubric.sha256`（`tr -d` trim）逐字相等；
- `docs/60239-fresh-expectation.json` → `ca13d31ea6c66be167c166638ad5bf5e441d14d14cfe84134125087c729e9560`，与 `.sha256` sidecar 逐字相等；
- ledger 两条记录的 `rubricSha256` / `expectationSha256` 与上述权威锚**完全相同**（本会话 `node -e` 比对 `match=true`），remedy 未改锚、未改两 sidecar。

**实际补救内容**（据 `scripts/gen-60239-from-manual-fresh.mjs:16-47` 修订说明 + 两轮 `build-trace.json` / `validate.json` 对照）：
1. 装配策略从初轮「贪心 `snapAnywhere` 取首个 tryAdd 成功者」（塌成 `up:-z` 竖向塔）改为**按官方说明书逐页确定父件与接口的 PLACEMENTS 落位表**；`at` 仅作 `findCandidates` 匹配键，写进模型的坐标一律由 `snapPart` 从 (父凸点, 子底孔) 反解，无手算悬空小数。
2. 轮辋 11208 / 轮胎 11209 走真实 `pin/axleHole` 与 `rim↔tyre` 语义：轮辋 `findCandidates(AUTO)` 由底层按轴定 `up`（底层修复轴向假阴性），轮胎 `(父轮辋, stud#0, receptor#0, up=-y)` 由 `snapPart` 反解；四组共 8 件缺 0 多 0，step45 车轮 0 unresolved。
3. 人仔四级链 + 2 路锥按官方 page-04/page-33 作**独立地面配件**（`accessory:true`），minifig peg↔socket 真实扣合、路锥扣 4740 碗底；不再声明会制造 `floating + rest-support-unstable` 的 `restSupports`（如实标注、非伪造连通）。
4. 侧围↔轮胎 4 处保守盒贴合（各端 0.31 格）沿用 `test/p17a-chassis.test.mjs:254-300` 既有已测量声明：未扩大 `allowCollision`、未降低阈值、未豁免真实穿模。
5. 机盖 93606 `up=-z`→`up=+y`、警灯 2431 落回车顶 98281 之上、车顶/前脸/尾翼按官方页归位；`report.json` 8 张 render `fallback=0 / noDat=0`。
- 结果：87→91 件、`validate` 转绿、六码全 0、BOM 对齐、`unresolved=[]`。

## 5. 底层优化结果

- 生成器只 `await import` 通用底层 `src/core/builder.js`（`createBuilder`）与 `src/core/core.js`（`mergeCatalogParts / validate`）（`scripts/gen-60239-from-manual-fresh.mjs:110-111`），未 import 任何旧 `60239` 生成模块。
- 底层版本哈希按 `BOTTOM_LAYER_FILES`（8 文件：`builder.js / core.js / contact-solver.js / part-pose.js / rest-support.js / src/ldraw/loader.mjs / src/ldraw/part-pose.mjs / src/viewer/main.js`，见 `:125-132`）计算：初轮 `2ba6aa03…` → 补救轮 `24923c7c…`。本会话用同公式重算当前工作区 = `24923c7c3cdb1b46e646e6c90f83450d6efe737cac73a624963ebc367666836f`，**与补救轮 trace 一致、与初轮不同**，证明底层确有改动且日志哈希真实。
- 具体底层修复（生成器 `:27` 自述 + `git diff --numstat`）：`src/core/builder.js`（+1893/-27）、`src/core/core.js`（+1757/-131）、`src/core/diff.js`（+1673/-88）等为工作区**既有未提交改动**；其中与补救直接相关的是 `findCandidates(AUTO)` 按轴定 `up` 的轴向假阴性修复，使四组轮辋合法落位。新增通用 `contact-solver.js / part-pose.js / rest-support.js` 亦在 `BOTTOM_LAYER_FILES` 内。
- 本会话**未运行**任何底层单元检查 / 全量测试重跑，仅只读重算哈希、比对 diff 统计；按用户「仅写交付报告、不重跑验收」执行。

## 6. 当前网页链接（最终真实新网页）

- **最终网页（本轮 remedy，全新空目录重建，可用预览）**：
  `out/60239-fresh-evaluation/remedy-mw9meimy-5f292b1c/model.viewer.html`
  - 实测文件存在（6,766,491 B），sha256 `85b1965aa83f9555910ec6f404d2d3f946af40d7a7ef0fadd0b495be9494b4b3`，与 `report.json:consistency.webpageSha256` 一致；
  - 内嵌 `window.__BRICK_MODEL__` 与源模型 `canonical sha256` 相等（`da2eb24a…`）、`deepStrictEqual=true`、91=91 件（`report.json:consistency`）；含 `<canvas>` / `<script>` / 渲染逻辑，viewer 导出 `exitCode=0`、`noDat=0`。
  - 这是**本轮唯一真实新网页**；初轮 `initial-mw9i7v4b-16a8c2d9/model.viewer.html` 为旧散架模型，**不用作替代、不作为最终交付链接**。
- **无 A4 拼装图纸 / LDraw 导出**：`find … -name "*.pdf" -o -name "*.mpd" -o -name "*.booklet*"` 在轮次目录内**无命中**；不冒用其它路径的旧说明书产物。
- 链接为**工作区相对文件路径**（本地预览用），非公网 URL。

## 7. 完整日志与可复核路径

补救轮 `out/60239-fresh-evaluation/remedy-mw9meimy-5f292b1c/`：
- `report.json`（`commands[]` 13 条、`artifacts[]` 带 sha256、`validation / bom / visualGate / cleanRebuild / source / consistency / hardFailures / gateFailures / driftPaths=[]`）；
- `logs/` 29 个文件：`runner.stdout.txt`（`machineReadable=true`, `hardFailures:0`, `gateFailures:1`）、`generator.*`、`validate.json` + `validate.stdout/stderr.txt`、`build.*`、`viewer-export.*`、8 张 `render-*` stdout/stderr、`tests-full-explicit.*`；
- `build-trace.json`（91 条 `seq/page/step/part/color/parent/interface/rot/up/at/method/pose/note`，`unresolved=[]`，`builderVersionHash=24923c7c…`，`inputFingerprint` 17 项、`sourceChain`）；
- `model.brick.json`（91 件，sha `692e05f2…`）、8 张 `front/back/left/right/top/bottom/perspective/perspective-opposite.png`、`model.viewer.html`、`score.json` + `score.md`（独立评分员）。
- 初轮 `out/60239-fresh-scoring/score.json` + `score.md`（22 分、3 硬失败、10 条集中补救清单）；`.round-ledger.json`（2 条记录、只追加）。

## 8. 限制与如实未解决项（非新任务、非改善建议）

1. **必须停止**：本轮为唯一补救轮，按协议 §1/§2「第二轮结果无论好坏都停止并评分」，`needsRemedy=false`（`score.json:13`），不追加第三轮、不重开工作流、不补跑验收。
2. **未合格 / 说明书还原未完成**：67/100 带保留；`qualified:true` 仅「无硬失败」技术标记；不声称 `overall.score` / `structuralGate.passed` 通过，不声称说明书还原完成。
3. **V4 人仔入舱 = 0/10**：四级链 p161–p164 在车体 `X=[-2,13.2]` 之外 `x=14..15` 竖立成独立站立块（8 视角可见），`pose=seated-v1` 标签未实际入舱；2 路锥地面正确（`score.json:41-43`、`:101`）。
4. **V2/V3 视觉扣分**：多出竖立白件 p134 `2431(白,up=+x,at=[13.2,3,0])` 官方各页无；玻璃 3069b 仅 `Z=[1,3]` 未跨满尾翼；`wheelCylinder/partBoxes` 实算前轮心 y≈2.77 / 后轮心 y≈1.77（差 1 格），front 侧视轻微前高后低（`score.json:102`）。
5. **P1/P2 保守扣 1**：4 条 `declared-overlap` info（p011/p012↔wF12/wR12/wF02/wR02），系既有 `allowCollision` 预声明 0.31 格保守盒贴合、与 `test/p17a-chassis.test.mjs` 同一 4 对、未扩大；validate 判 info 非 error，但「无 overlap」字面口径下不满分（`score.json:103`）。
6. **P3/M2/M3 未知项**：validate 命令为 `--seam-audit --motion-audit --pretty`，未带 `--assembly-audit`（缺步骤支撑正向证据）；`plan.pageMapping=even-split`、`pageConfidence=assumed`（页/步来自文字层均摊、非逐页视觉核对，trace step 1..46 与 stats.steps=42 口径不一）；`generatedAt=deterministic` 且输入指纹/底层哈希齐备，但本轮仅单次生成、未二次独立重跑实证可重复（`score.json:104`）。
7. **交付门禁未全绿**：全量测试 1007/1006 pass/1 fail（子测试 605 绑定漂移，3 处 blob-mismatch），runner `ok:false`；`noAutoFix=true`、未 `--freeze`、未静默改期望、如实传播 exitCode=1；`driftPaths=[]`（dist before==after `c54cf84b…`）（`score.json:105`）。
8. **无实拍照片集（非可修）**：`report.json:visualGate.executed=false / passed=null / overallScore=null / structuralGatePassed=null / diffCommand=null`；V1–V4 由独立评分员实开本轮 8 张 render + 官方 `page-01/04/05/28/31/32/33.png` 人工视觉对账，**明确非实拍量化**，不伪造 diff（`score.json:106`）。
9. **A4 图纸 / LDraw 导出缺失**：轮次目录无 `.booklet.pdf` / `.mpd`；本交付仅模型 + 网页预览 + 报告 + 日志，不冒用旧产物。
10. **未提交 / 未推送（如实说明）**：当前分支 `fix/catalog-verify-hard-errors`，HEAD `1fa64d60`，`git status --porcelain` 共 4941 行（含 60239 评估文档、generator、runner、底层 `src/core/*` 等既有未提交改动）；本会话**未执行任何 `git add` / `commit` / `push` / `reset` / 清理 / 删除**，HEAD 未变，工作区既有改动全部保留。
11. 本会话执行的核对命令仅为只读：`node -e`（哈希重算 / ledger 统计 / JSON 字段读取）、`find`、`ls`、`git status/branch/rev-parse/log`、`grep`、`tr`；**未运行**重建 / validate / render / diff / build / 全量测试，故所有验收结论均引自已落盘的原始日志与报告，不冒充本会话新跑通过。
