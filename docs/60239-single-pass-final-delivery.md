# 60239 单次独立周期 v2 — 最终交付与独立评审判定

> 性质：**本周期唯一一次正式 runner 尝试的终局记录 + 独立评分结论**。本文件只做整理与披露，
> 不修复任何代码、模型、判据，不重跑任何构建 / 渲染 / 导出，不为多出一张图而追加尝试。
>
> 判据锚：`docs/60239-fresh-scoring-rubric.json`（40/30/20/10，初轮前锁定）
> + `docs/60239-fresh-expectation.json`（`ca13d31e…`）。两份 sidecar 本会话重算相符。

---

## 0. 终局结论（一句话）

**本轮不合格。** 正式唯一一次尝试在**生成阶段**退出码 1（生成器 `b is not defined`），
只产出 **43/91 件**的未完成模型；无渲染、无 viewer、无 booklet、无 MPD。
逐项 rawScore = **15 / 100**；`sixAuditCodes` 中 `seam-disconnected = 1` **触发硬失败**，
按 rubric 取 `finalScore = min(15, 59) = 15`、`qualified = false`。

| 项 | 值 |
|---|---|
| rawScore | 15 |
| 硬失败 | 是（`seam-disconnected = 1`） |
| finalScore | 15 |
| qualified | false |
| 正式尝试 | **恰好 1 次**（reservation `attempt:1 / maxAttempts:1`，`remedy:false`、`force:false`，`run-*` 仅 1 个） |
| 本周期是否可重试 | **否**。reservation 已耗用，runner 无 `--round / --remedy / --force` 入口（`tools/60239-single-pass-evaluate.mjs` 显式拒绝） |

评分产物：
- `out/60239-single-pass-v2/run-mwb8ig0o-edfcd066/score.json`
- `out/60239-single-pass-v2/run-mwb8ig0o-edfcd066/score.md`
- 本文件

---

## 1. 正式尝试的唯一性（独立复核）

| 检查 | 命令 / 方法 | 结果 |
|---|---|---|
| reservation 存在且完整 | `cat out/60239-single-pass-v2/.reservation.json` | `attempt:1`、`maxAttempts:1`、`remedy:false`、`force:false` |
| checksum 自校验 | 用 `tools/60239-single-pass-evaluate.mjs` 的 `reservationChecksum()`（canonical 键排序 + sha256） | 重算 `960f4e85…14a7f` = 文件内值，**通过** |
| run 目录唯一 | `find out/60239-single-pass-v2 -maxdepth 1 -type d` | 仅 `run-mwb8ig0o-edfcd066`（其余 3 个是 `preflight-*`，不写 reservation） |
| runner 参数面 | 读 `tools/60239-single-pass-evaluate.mjs` 的 `parseArgs` | `/^--(round|remedy|force|force-reserve|reset|reserve|overwrite|reservation)$/` 一律抛错，**无绕过入口** |
| preflight 末次 | `preflight-mwb870yd-1c035752/report.json` | `ok:true`，syntax/unit/full/benchmark 全 passed |
| 历史未被改写 | `report.history.files` 13 项 before==after；旧 ledger sha256 重算 | `1cb1ded2c78f…9419cd` = runner 记录，**unchanged** |

> **正式 reservation 仅一次，这一点独立成立。** 但这不等于「本周期只构建过一次模型」——见第 2 节。

---

## 2. 必须披露：准备期违规执行了 throughStep=45

这是本报告最重要的一节，不能省略、不能淡化。

任务书要求准备期只跑「最小组件反例」，**不得**运行完整 60239 生成器计划。事实是准备期至少发生了
**2 次不同状态的 throughStep=45 全计划构建**：

- `docs/60239-single-pass-integration.md:18`：
  > 上一轮生成器负责人在准备期跑过 **1 次完整 45 步计划构建**（throughStep=45），得到 **53 件 / 30 件失败**的读数。
- `docs/60239-single-pass-generator.md:97-100`：
  ```
  整条计划（throughStep 45）当前的如实读数：
  parts 53 / steps 30 / trace 83 / placed 53 / failed 30
  ```
- `docs/60239-single-pass-generator.md:199`：「`node --test test/60239-manual-generator.test.mjs` … 17/17 pass
  （每次 ~4 分钟，**含一次整条计划构建**）」
- `docs/60239-single-pass-provenance-review.md:243-244`（`:270` 复述）：**另一次** throughStep=45 全计划构建，
  `node .tmpwork/probe-provenance-1.mjs`（throughStep=43 → 33 件 / 41 failed；**throughStep=45 → 39 件 / 44 failed**）。
  该 probe 脚本内容为 `makeEngine({throughStep:n}) + buildPlan(E)`（n ∈ [43,45]），其中 n=45 即整条计划，
  与上面 53 件读数同属「全计划构建」，只是状态不同（39 件 vs 53 件）。mtime：probe `2026-11-10T19:57Z`、
  该文档 `2026-11-10T21:52Z`，均早于本轮 `startedAt 2026-11-10T22:01:10.297Z`，属本周期准备期。

**因此：不能声称「本周期第一次构建就达到 43 件」是干净的首次尝试。** 两件事必须分开记：

| 计数项 | 次数 | 说明 |
|---|---|---|
| 正式 runner 尝试（写 reservation 的「唯一一次」） | **1** | 本轮 `run-mwb8ig0o-edfcd066`，已耗用 |
| 准备期 throughStep=45 全计划构建 | **≥2** | 53 件 / 30 failed 一次；39 件 / 44 failed 一次（probe） |
| 准备期 throughStep=43 构建（45 步中的 43 步，非全计划） | ≥1 | `probe-provenance-1.mjs` 的 33 件 / 41 failed 读数 |
| 旧 `fullPlan()` 路径（`test/60239-manual-generator.test.mjs`） | 若干次，**无法精确枚举** | `generator.md:199`「每次 ~4 分钟，含一次整条计划构建」；该路径已在 `test/60239-manual-generator.test.mjs:34` 注释中说明移除 |

即：**正式尝试确实只有一次；但准备期已发生至少 2 次 throughStep=45 全计划构建，全计划构建总次数不是零、
也无法从现有记录精确枚举。** 43 件这个数字是在这些违规试搭之后、又经历若干局部切片得到的，
不是「第一次按计划跑就成功」。

---

## 3. 本轮真实产出清单

`out/60239-single-pass-v2/run-mwb8ig0o-edfcd066/` 下只有：

| 文件 | 大小 | 内容 |
|---|---|---|
| `model.brick.json` | 225,061 B | 43 件 / 25 种（25 = 按件号去重；按「件号+颜色」去重为 26 行），`meta.incomplete:true`，`meta.name` 自带「未完成」 |
| `build-trace.json` | 192,052 B | 87 条 trace、`incomplete:true`、`error:"b is not defined"` |
| `report.json` | 22,232 B | `ok:false`、`exitCode:1`、`failures:[{kind:"generator-exit"}]`、`artifacts:[]` |
| `logs/generator.stdout.txt` | 15,310 B | 单个机器可读 JSON（含 selfCheck） |
| `logs/generator.stderr.txt` | 140 B | 5 行 phase 记录 |

**没有**：`logs/validate.json`、8 张 render PNG、`model.viewer.html`、`model.booklet.pdf`、`model.mpd`。
`report.renders / viewer / exports / ldraw / consistency` 为 `null`；`report.booklet` 字段**不存在**（`hasOwnProperty('booklet') === false`）。

### 3.1 生成器崩溃点

`scripts/gen-60239-manual-v2.mjs:1180`：

```js
const placed = t.actual?.id ? b.getPart(t.actual.id) : null;
```

该作用域里没有 `b`（只有 `E.b`；同文件 `:1081`、`:1096`、`:1244` 都写的是 `E.b.parts()` / `E.b.model()`）。
异常发生在 `mark('self-check')` 之后，因此 `validate` / BOM 对账 / 轮件审计的结果只存在于**生成器 stdout 的 `selfCheck` 段**
（`logs/generator.stdout.txt`）；runner 的 `report.json` 没有 `selfCheck` 字段（`generator.stdoutParsed: null`），
这些结论没有进入 runner 的机器可读报告，**正常落盘路径没走到**，模型走 catch 分支写成 partial。

---

## 4. 逐项得分（40 / 30 / 20 / 10）

| 类别 | 子项 | 得分 / 满分 | 一句话依据 |
|---|---|---|---|
| **视觉 40** | V1 前脸机盖 | **0** / 10 | `93606` / `87609` / `2412a` / `57783` 全 0 件（触发「缺件最多 3 分」上限）；无 render，不援引「无法辨识」纯视觉判据 |
| | V2 顶 / 尾 | **0** / 10 | 警灯 `2431\|33`、车顶 `98281`、尾翼 `47456`、尾窗 `3069b`、`60477` 全 0 件 |
| | V3 轮轴与比例 | **1** / 10 | 3 轮 / 3 胎（缺 1 组）；接地 1 颗、悬空 2 颗、跨面 2 片；前后轴心差 2 片 |
| | V4 人仔入舱 | **0** / 10 | 人仔四件全 0；`roof` 未落位。**严格 0，路锥不作配件奖励** |
| **物理 30** | P1 穿模 | **0** / 10 | `seam-disconnected = 1` → rubric 明写该项 0 分且硬失败 |
| | P2 连接与支撑 | **5** / 10 | 43 件全 confirmed、无手写小数、无伪造 restSupports；扣 2 胎悬空（-4，rubric 明写档位）+ 1 条假连通（-1，rubric 未列该档位，属裁量扣分） |
| | P3 稳定/步骤 | **4** / 10 | 3 条 `insertion-blocked`（step 22/23/24），各扣 2 |
| **说明书 20** | M1 BOM | **0** / 5 | 43/91 件，缺 33 行 48 件，多 0 |
| | M2 逐步忠实 | **2** / 10 | 2 处父件替换（`snotBrick→redKnob`、`chassis→sandBrick`）+ 1 处门槛 8→6；rubric「每项 3 分且 M2 最多 4 分」限定 [0,4]，2 为区间内裁量值（原稿比例折算已删） |
| | M3 来源与可重复 | **1** / 5 | 不读旧模型成立；但 `meta` 缺 `inputs` 指纹与 `builderHash` |
| **交付 10** | D1 网页内嵌 | **0** / 5 | 无 viewer；旧 `out/60239.viewer.html` 是 91 件历史模型，**不从历史补齐** |
| | D2 清洁日志 | **2** / 5 | 唯一空目录 + 机器可读 report 成立；但零 validate/render/export 日志 |
| **合计** | | **15 / 100** | 硬失败 → `finalScore = min(15,59) = 15` |

算术核对：`1 + 9 + 3 + 2 = 15` = rawScore；满分合计 100 ✓。

---

## 5. 基准通过 ≠ 模型合格（严格分开）

| 证据 | 数值 | 边界 |
|---|---|---|
| 全量测试 | `# tests 1134 / # pass 1134 / # fail 0` | 仓库回归基线。**不证明**本轮 43 件模型合格 |
| 灯笼基准 | 19/19 stage passed；`diff.positive score=0.9263`；`negative.diff score=0.7939 gatePassed=true`；`bindings 27/27`、`drift 0` | 证明引擎与阈值绑定没坏。**与本轮 60239 保真度无关** |
| 本轮 60239 的 diff | **未运行** | 无实拍照片集；`report.visualGate.executed=false / passed=null` |

TAP 口径提示：`full.stdout.txt` 的 plan 是 `1..1126`、顶层 `ok` 1126 条、`# Subtest` 1126 条，
而 summary 头写 `# tests 1134`。实测统计：`type: 'test'` 共 1134 条 = 顶层 1123 条 + **3 个套件内嵌套 11 条**；
`type: 'suite'` 3 条。故 1126 = 1123 条顶层测试 + 3 条 suite 包装，净差 8 是「+11 嵌套 −3 suite 包装」的结果。
**`# fail 0` 不受影响**，但引用「1134」时要知道它与 plan 行数不等。

**结论：既不能用 tests 全绿给模型满分，也不能用模型 43 件反推引擎坏了。**

---

## 6. 底层具体改进（确已落地）

| 改进 | 位置 | 本会话如何确认 |
|---|---|---|
| 生成器不再读旧模型 | `scripts/gen-60239-manual-v2.mjs` | `grep` 旧模型路径只命中注释与 `excludedInputs`；`report.generatorScan` 双空数组 |
| 座舱 fixture 改为按页面来源重建 | `test/60239-assembly-readiness.test.mjs:228 pageSourcedCabin()` | 读文件确认该函数存在；`officialCabin` 在本文件中 grep 命中 0 次（注释亦声明不引入旧模型座舱件） |
| 人仔配合面改官方 DAT 精确值、不取整 | `docs/60239-single-pass-provenance-review.md` §2.3 | `5.000 / 0.860 / 4.860 / 0`，`residuals rounded:false` |
| builder 严格筛选失败原子 | `src/core/builder.js:923 verifyStrictFilters`、`:1108` | 在 `parts.push` 前调用 |
| 导出缺姿态派生件显式失败 | `cli/brickkit.mjs:549 toLDrawWithPose` | 缺件 `exit 2`，不回退站姿 |
| validate 支持轮件真实接地审计 | `cli/brickkit.mjs:166`、`src/core/vehicle-contact.js:184` | 本会话实跑 `--wheel-ground-audit` 得到 `wheelGround` 字段 |
| 测试文件不再做整车计划构建 | `test/60239-manual-generator.test.mjs:34` | 第 34 行注释明写「本文件**不做整车计划构建**」，文件内 `fullPlan(` / `engine(45)` 除该注释外 0 命中 |

### 6.1 能力面：存在但本轮未执行

| 能力 | 代码 | 本轮状态 |
|---|---|---|
| viewer 双内嵌（模型 + LDraw 几何） | `cli/brickkit.mjs:1430-1431` | 未执行（无 viewer 产物） |
| render LDraw 烘焙 | `cli/brickkit.mjs:583 bakeFor` | 未执行（无 PNG） |
| MPD/LDR 姿态导出 | `src/ldraw/derived-export.mjs:168` | 未执行（无 MPD） |
| booklet 透传 pose | `src/viewer/main.js:771`、`src/viewer/booklet.js:211` | 未执行（无 PDF） |

**不把「代码存在」写成「本轮通过」。** 本轮模型 `pose` 件为 0，这四条链路一次都没跑。

---

## 7. 未解决缺陷

1. **生成器崩溃**：`scripts/gen-60239-manual-v2.mjs:1180` 未定义 `b`（应 `E.b`），自检阶段抛错。
2. **43/91 件**：缺 33 行 / 48 件，含全部前脸、全部尾翼、全部人仔、1 轮 1 胎。
3. **`seam-disconnected = 1`**（硬失败）：`coneBase1` ↔ `coneBase2` 在 `x=15` 侧面相贴、±6 片内互不可达。
4. **3 条 `insertion-blocked`**：step 22 `cowl`、step 23 `jumperL`、step 24 `wingR`，实物上装不进去。
5. **2 颗后胎悬空 2 片**，现有 3 轮 `maxSpread:2` 不共面；整车实际只有 1 个接地点。
6. **2 处父件替换 + 1 处降门槛**（`snotBrick→redKnob`；`chassis→sandBrick` 且 minEngaged 8→6）。
7. **无 render / viewer / booklet / MPD**：交付链完全未启动。
8. **无实拍照片集**：视觉项无法做数值化对账。

### 7.1 来源审计仍存在的限制

1. **校准只作用进程内目录副本**：`catalog/parts.json` 仍是 `73200.minifig.pegs ly=6`、
   `76382.pegs ly=6 / sockets ly=0`、`11303.sockets` 存在（本会话直接读该文件确认）。
2. **碰撞代理是 opt-in**：`76382.boxes` 最低盒 `y0=0` 把壳裙填实，精确壳底 `0.860` 会报 `0.86 片`重叠；
   `makeEngine({ minifigBoxProxies })` 默认 `false`（`scripts/gen-60239-manual-v2.mjs:235-236`）。
3. **座舱 fixture 无解 ≠ 官方不能装人**：该结论只覆盖「本 fixture + hips 直接落座舱地板」这一未证实假设；
   fixture 缺 `85984` 仪表台、`73081` 方向盘台、`2432` 带把手光板、后窗、挡风等真实件。
   **本文件不采用「官方 60239 装不下人仔」的说法。**（依据：`docs/60239-single-pass-provenance-review.md` §4.3）
4. **目录接口缺口**：`73081` / `2432` 只有 `antistudCells`，互扣 0 候选。

---

## 8. 失败命令 / 日志（可复现）

| 命令 | 结果 | 日志 |
|---|---|---|
| `node scripts/gen-60239-manual-v2.mjs --out out/60239-single-pass-v2/run-mwb8ig0o-edfcd066/model.brick.json --trace-out out/60239-single-pass-v2/run-mwb8ig0o-edfcd066/build-trace.json --constraints examples/60239.manual-constraints.v2.json`（runner `report.commands[0]` 原样） | **exit 1**，`error="b is not defined"` | `logs/generator.stdout.txt`、`logs/generator.stderr.txt` |
| `node cli/brickkit.mjs validate … --seam-audit --motion-audit --assembly-audit --pretty`（评分员只读复跑） | exit 0、`ok:true`、`errors:[]`、`warnings:4`（`seam-disconnected:1` + `insertion-blocked:3`） | 只读判定，未写模型；runner **未落盘** `logs/validate.json` |
| `node cli/brickkit.mjs validate … --seam-audit --motion-audit --wheel-ground-audit`（同上） | 追加 `wheel-not-grounded:2`、`wheel-noncoplanar:1` | 同上 |
| render / viewer / booklet / export-ldraw | **全部未启动** | 无 |

### 8.1 需要浏览器或实拍却未做的部分（如实标注）

- **实拍照片集**：仓库只有 `out/60239-photos-selftest.json`（1 张 `page-01.png` 自渲染对照，
  `check-photos → complete:false`）。**未做**任何实拍 diff，**未声称** `overall.score` 或
  `structuralGate.passed` 通过。
- **浏览器实测**：本轮**未打开**任何 viewer 页面（本轮没有 viewer 产物），
  因此**没有**浏览器内的交互 / 姿态 / 爆炸图实测记录。
- **人工视觉对账**：本轮**没有** render 图可看，V1/V2 的 0 分完全来自零件缺失与 BOM 缺口，
  **不是**「看图觉得不像」；也没有用历史 render 顶替本轮。V1 只援引 rubric「缺件 → 该项最多 3 分」的缺件上限
  （0 ≤ 3），不援引「完全无法辨识前脸结构 0 分」这一纯视觉判据。

---

## 9. 交付物状态一览

| 交付物 | 期望路径 | 状态 |
|---|---|---|
| 模型 | `run-mwb8ig0o-edfcd066/model.brick.json` | **存在但不完整**（43/91，`incomplete:true`） |
| 构建 trace | `run-mwb8ig0o-edfcd066/build-trace.json` | 存在（87 条，标记 incomplete） |
| 运行报告 | `run-mwb8ig0o-edfcd066/report.json` | 存在（`ok:false`、`exitCode:1`） |
| 8 视角 render | `run-mwb8ig0o-edfcd066/*.png` | **不存在** |
| 单文件网页 | `run-mwb8ig0o-edfcd066/model.viewer.html` | **不存在** |
| A4 图纸 PDF | `run-mwb8ig0o-edfcd066/model.booklet.pdf` | **不存在** |
| LDraw MPD | `run-mwb8ig0o-edfcd066/model.mpd` | **不存在** |
| 独立评分 | `run-mwb8ig0o-edfcd066/score.json` + `score.md` | **本轮新增** |

仓库根另有 `out/60239.viewer.html`（2026-11-07，内嵌 91 件历史模型）与 `out/60239.booklet.pdf`
（同日），**均不属于本周期产物**，本报告不把它们计为交付，也不据此给分。

---

## 10. 判定与后续

- **判定：不合格。** rawScore 15，硬失败成立，finalScore 15，`qualified=false`。
- **不做补救**：本周期没有 remedy 轮，runner 无 `--round / --remedy / --force` 入口，
  reservation 已耗用。按协议「结果无论好坏都停止」。
- **不追加重跑**：本文件不安排任何重跑、不申请新 reservation、不通过「多跑一张图」改善结果。
- **后续处置由集成人独立决定**：本报告只呈现事实与分数，不提出补救方案，也不修改任何历史锚。

---

## 11. 复核命令摘要（本会话实际执行）

```bash
# 锚与凭证
node -e "crypto.createHash('sha256')…" docs/60239-fresh-scoring-rubric.json   # b8ca8741… == sidecar
node -e "crypto.createHash('sha256')…" docs/60239-fresh-expectation.json     # ca13d31e… == sidecar
node --input-type=module -e "import('./tools/60239-single-pass-evaluate.mjs').then(m=>m.reservationChecksum(JSON.parse(fs.readFileSync('.reservation.json'))))"
# 21 个输入指纹逐个重算 → 21/21 相符；旧 ledger → 1cb1ded2… 相符

# 结构审计（只读，不改模型）
node cli/brickkit.mjs validate <run>/model.brick.json --seam-audit --motion-audit --assembly-audit --pretty
node cli/brickkit.mjs validate <run>/model.brick.json --seam-audit --motion-audit --wheel-ground-audit --pretty

# BOM 逐 (件号,颜色) 独立对账 → 91/43、缺 33 行 48 件、多 0
# trace 逐条 requested vs actual 比对 → 2 处父件替换 + 1 处 minEngaged 8→6
```

未执行：任何生成器重建、`render`、`build.mjs`、`booklet`、`export-ldraw`、`brickkit diff`、测试重跑。
