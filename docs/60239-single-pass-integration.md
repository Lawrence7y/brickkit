# 60239 单周期：接口 / 生成器 / runner 的最终集成交接

> 本文件由「接口与生成器最终集成人」写入。它**不修改**历史两轮（`out/60239-fresh-evaluation/{initial,remedy}-*`）
> 的任何产物、ledger、rubric、expectation 与评分；也不声称本周期已经取得可交付的整车模型。
>
> 全部结论来自本会话**实际读过或实际跑过**的东西；每条都写明路径/行号或命令。
> 未跑的东西一律标注「未运行」，不写成通过。

---

## 0. 先记违规：准备期确实跑过完整 45 步试搭（不隐藏、不删除）

任务书要求准备期只能跑「最小组件反例」，**不得**运行完整 60239 生成器计划。事实是：

- `docs/60239-single-pass-generator.md:97` 明确写着「整条计划（throughStep 45）当前的**如实**读数」，
  `:100` 给出 `parts 53 / steps 30 / trace 83 / placed 53 / failed 30`，
  `:199` 又写「`node --test test/60239-manual-generator.test.mjs` … 17/17 pass（每次 ~4 分钟，**含一次整条计划构建**）」。
- 也就是说：上一轮生成器负责人在准备期跑过 **1 次完整 45 步计划构建**（throughStep=45），得到 **53 件 / 30 件失败**的读数。
  这不是「只跑了局部切片」。

**计数口径必须分开**（本周期后续所有文档/报告都按这个口径）：

| 计数项 | 次数 | 说明 |
|---|---|---|
| 正式 runner 尝试（写 reservation 的「唯一一次完整尝试」） | **0** | `out/60239-single-pass-v2/` 为空，无 `.reservation.json`、无 `run-*`（本会话复核：`ls out/60239-single-pass-v2` 空、`test ! -f out/60239-single-pass-v2/.reservation.json` 通过） |
| 准备期实际发生的**完整模型构建**（throughStep=45 的全计划） | **1**（上一轮，已发生） | 证据见上：`docs/60239-single-pass-generator.md:97-107`、`:199` |
| 本会话发生的完整模型构建 | **0** | 本会话只跑 throughStep=8 / throughStep=13 的局部切片与独立组件 fixture（见 §3） |

所以：「本周期此前没有完整计划执行」这句话**不成立**，已按上文如实记录；
本周期唯一一次正式尝试仍未消耗（runner 计数 0），但准备期已经烧掉一次全计划试搭，不能再假装它是零。

53 件的失败事实原样保留在上述文档里，本文件不做删改，只做**当前状态的重测**（§3 给出准备期局部切片的真实数字）。

---

## 1. 本轮实际改动（逐文件、逐条对应任务书）

| 文件 | 改动 | 对应要求 |
|---|---|---|
| `src/core/builder.js` | 新增 `normalizeKindFilter` / `normalizeMinEngaged` / `countConnectionPairs`（唯一计数口径，含 `rim↔tyre`）；新增 `verifyStrictFilters()` 并在 `tryAdd` 的 **`parts.push` 之前**调用（失败原子，不留零件）；`findCandidates` 的扣合数只对**声明父件**累计 | 要求 1 |
| `cli/brickkit.mjs` | `validate` 透传 `--wheel-ground-audit` → `opts.wheelGroundAudit`；`export-ldraw` 改走 `toLDrawWithPose`，缺派生件退出 2，扩展名按真实产出（`.mpd`/`.ldr`） | 要求 2 |
| `test/60239-manual-generator.test.mjs` | 删除 `fullPlan()`（`engine(45)`）；改 `partialPlan(n)` 局部切片 + `wheelRig()` / `cabinRig()` 独立 fixture；GM-9/12/13/14/15/16/17 全部重写 | 要求 3 |
| `scripts/gen-60239-manual-v2.mjs` | 删除 `place()` 的四档自动放宽（去 region/anchor、`minEngaged` 降 2、`carriers ∪ chassis` 扩展、`anyInterface` 兜底）；`poseAmbiguity` 改用真实落位姿态并进 blocker；按页面证据修正 Step3/4/5/6 的落位与朝向 | 要求 4、5 |
| `tools/60239-single-pass-evaluate.mjs` | validate 增加 `--wheel-ground-audit` 且缺 `stats.wheelGround` 记失败；新增 `detectPoseExportRuntime()` / `verifyLdrawPoseArtifact()` / `detectBookletPoseRuntime()`（运行时证据），runner 改调它们；`ldrawExportStats` 认 `<part>-<pose>.dat` | 要求 7 |
| `tools/60239-single-pass-preflight.mjs` | benchmark 段由 `--only hash,probes` 改为**完整 verify**；新增输入/代码绑定漂移分类（`bindingDrift` / `codeBindingDrift` / `code: 'code-binding-drift-only'`） | 要求 7 |
| `test/60239-single-pass.test.mjs` | SP-10b 新增运行时姿态探测正/反例；SP-13 增加「preflight 必须不带 `--only`」；SP-25 期望改为「booklet 运行时判据 supported」 | 要求 7 |

### 1.1 要求 1：builder 显式分支不再绕过严格筛选

旧缺陷（上一轮已复现）：`tryAdd(part, color, { on, stud, receptor, requireStudKinds:['pin'], minEngagedConnectors:3 })`
走的是显式分支，只调 `snapPart`，**完全不读** `requireStudKinds` / `requireReceptorKinds` / `minEngagedConnectors`。

现在：

- `src/core/builder.js:923` `verifyStrictFilters({ placed, snapParent, opts })`：① `parentParts` 集合校验（拼错 id 报错、实际父件不在集合里报 `parent-not-allowed`）；
  ② 按 `under` 语义分别对齐父件/子件的 `kind`；③ 只对**声明父件**用 `countConnectionPairs()` 数扣合，不足报 `engagement-verification-failed`。
- `src/core/builder.js:1108` 该复核在 `parts.push` **之前**执行 → 失败原子。
- `src/core/builder.js:1300-1303` `findCandidates` 里 `minEngaged` 必须与 `on` / `parentParts` 同用，且 `countEngagedAndIntrusions` 只累计 `declaredParents`（`:1329-1331`）。
- `src/core/builder.js:98` `countConnectionPairs()` 把 `rim↔tyre` 一并计入（`connectorPairMatches` 不认它，但 `core.partsConnected` 认，见 `src/core/core.js:1783`）。

**实跑反例（本会话）**，目录用合并目录（`catalog/parts.json` + `catalog/parts-ldraw.json`）：

```
r1(pin on top)            false interface-filter-failed  atomic= true
r2(minEngaged 2 on 1 stud) false engagement-verification-failed atomic= true
r3(minEngaged 1)           true                          atomic= true
r4(hole)                   false interface-filter-failed  atomic= true
```

即「声明严格筛选后仍落位」的通道已关闭，且失败不留零件。

### 1.2 要求 2：CLI 透传轮件接地 + export-ldraw 走姿态导出

- `cli/brickkit.mjs:166` `const wheelGroundAudit = Boolean(flag('wheel-ground-audit'));`，`:183` 传进 `validate`。
  实跑：`node cli/brickkit.mjs validate examples/60239.brick.json --wheel-ground-audit` → `stats.wheelGround` 存在、
  `wheelWarnings` = 4×`wheel-not-grounded` + 1×`wheel-noncoplanar`；不带该旗标时 `stats` 里**没有** `wheelGround` 字段、`wheel-*` 为 0 条（默认口径逐字节不变）。
- `cli/brickkit.mjs:543` `case 'export-ldraw'` 调 `toLDrawWithPose(m, cat, { toLDraw })`；缺派生件 → `{ok:false, error:'pose-asset-missing'}` 退出 2。
  实跑：
  - 含 `73200 seated-v1` 的模型 → `format: 'mpd'`、`poseSubfiles` 含 `73200-seated-v1.dat`，默认输出扩展名 `.mpd`；
  - 含 `76382 seated-v1`（无派生件）→ 退出 2、stdout 里 `poseGaps[0].reason = '派生件缺失：src/ldraw/pose-assets/76382-seated-v1.dat'`，
    **没有**生成任何站姿假成功文件。

### 1.3 要求 3：测试不再执行整车计划

`test/60239-manual-generator.test.mjs`：

- 删除 `fullPlan()`（旧实现 `engine(45)` + `buildPlan`）。
- 新增 `partialPlan(n)`（`:37`，缓存版）——只建到第 N 步；`wheelRig()`（`:50`）与 `cabinRig()`（`:285`）是完全独立的组件 fixture。
- GM-9 改为「轮辋 pin→axle、轮胎 rim→tyre、圆柱接地口径」的组件断言；GM-12/13 用 `cabinRig()`；GM-14 用空车体 + 路锥；GM-15/16/17 用 `partialPlan(13)/(8)`。
- 已运行事实（上一轮的 45 步读数）**保留在 `docs/60239-single-pass-generator.md`，未删除**。

### 1.4 要求 4：生成器不再自动放宽

`scripts/gen-60239-manual-v2.mjs:245-255`：`place()` 的契约阶梯 = **计划里写下的契约本身**，`ladder = contracts.map(...)`。
删除的四档（原 `:252-304`）：去 `region/anchor`、`minEngaged` 降 2、`meta.carriers ∪ chassis` 扩展、`anyInterface` 兜底。
`region0()` / `isAxialContract()` 两个只为放宽服务的辅助函数一并删除。

姿态歧义（`:1046`）：`poseAmbiguity()` 现在用 `b.getPart(t.actual.id).pose` 的真实值，命中 `ambiguous` 直接 push blocker `pose-ambiguous`。
旧实现硬编码 `pose: null`，那条检查等于没跑。

### 1.5 要求 5：按页面证据修正底盘 / 侧围计划（只跑单组件反例）

证据来自 `assets/instructions-lego/60239_book1.pdf` 的 300dpi 渲染（输出在系统临时目录 `bk60239-pages300/`，未写入仓库）：

| 步骤 | 页证据 | 旧计划的问题 | 修正 |
|---|---|---|---|
| 3 | p7 Step3 左图：红 3021 压在轮销端平台；深蓝 1×2 在 x8 肩台 | 3021 与 3023b 挤在同一 4×2 平台（8 凸点被 3021 吃 6，3023b 只剩 2 点且与 3021 侧壁贴死，实跑 `rejected.region=66`、`builder.collision=952`） | `3023b` 移到 `region {x:[8,9], z:[2,4]}, rot:90`（x8 肩台恰好 2 颗顶凸点） |
| 4 | p7 Step4 右图：红 52107 落在**同一端**的红 3021 上 | 旧计划把 52107 扣在底盘 x0..3 平台（页面是红板端） | `52107 → parent: redDeck`（扣 3021 的 2 颗顶凸点，实跑 `[9,3.5,2]`） |
| 5 | p8 Step5：方向盘台 + 黄色斜框都在座舱地板；2432 目录只有 antistud | 73081 与 2432 都抢 z2..4 中央（互撞） | `73081` region `x:[4,5.5]`（rot90），`2432` region `x:[6,8]`，均点名 `chassis` + `top` |
| 6 | p9 Step6：沙色砖占 x0..3 平台；30414 沿座舱内侧 | 30414 扣 `chassis` z0..1 低台（z0..1 已被 railLow 占满，实跑 `collision=136`） | `30414` 扣 `chassis` `region {x:[4,8], z:[1,2]}, rot:180`（实跑 `[4,2.5,1]`, eng=4） |

**这些修正只做了单组件/局部切片复算，没有整车试搭**：
throughStep=8 切片 `parts 13 / placed 13 / failed 1 / validate 0 error 0 warning`；
throughStep=13 切片 `parts 17 / placed 17 / failed 4 / validate 0 error 0 warning`。
失败明细：`7:22889`（第二块侧围在 30414 落位后无解，见 §4 阻塞）、`10:15207`、`12:3010`、`13:3666`（都因 `sideWall2` 不存在而 `contract-error`）。

### 1.6 要求 6：人仔链——只做了量测，未改目录

本会话**没有**改动 `73200` / `76382` 的目录原点与 `minifig.pegs/sockets`，也没有用 `accessory` 豁免任何人仔件。
`cabinRig()`（`test/60239-manual-generator.test.mjs:285`）只用一个 6×6 底板 + 四角立柱 + 车顶的合成座舱，
验证的是「门本身会拒绝」（缺车顶 → `roof-missing`；有车顶缺链 → `chain-missing`）与「求解器如实报 measured」，
**不构成**人仔可入舱的证据。上一轮量测到的 73200 peg `ly=6` vs DAT 6.375 片、76382 socket `ly=0` vs 网格底 0.86 片，
仍是**未修复的目录口径偏差**（见 §4）。

### 1.7 要求 7：runner / preflight 用真实证据

**接地**：`tools/60239-single-pass-evaluate.mjs:1040` validate argv 带 `--wheel-ground-audit`；
`:1070` 若返回里没有 `stats.wheelGround` → `wheel-ground-audit-missing` 失败（「没跑」不等于「全部接地」）。

**姿态导出**：`detectPoseExportRuntime()`（`:361`）逐件做三件事——派生件字节可读、`ldrawLine` 真的换成 `<part>-<pose>.dat`、
导出文本里有 `0 FILE <part>-<pose>.dat` 段且段内容与仓内派生件逐行一致（`verifyLdrawPoseArtifact()`，`:428`）。
实跑正/负例：

```
正例（toLDrawWithPose 注入派生段）  supported=true, artifact.ok=true
反例（站姿引用 toLDraw 文本）      supported=false, reason='pose-section-missing'
反例（76382 无派生件）             supported=false, reason='pose-asset-missing'
booklet 运行时（真实 Booklet）     supported=true, checked[0].distinct=true
booklet 运行时（纯站姿模型）       supported=true, required=false
```

**preflight**：`tools/60239-single-pass-preflight.mjs:112` benchmark 段命令改为 `['bench/run-photo-benchmark.mjs','--manifest', …]`
（无 `--only`）；实跑 `buildCommands()` 输出确认 `has --only = false`。
绑定漂移分类（`:383` `bindingDrift`、`:418` `codeBindingDrift`、`:434` `code: 'code-binding-drift-only'`）：
`bindingDrift.inputDrift`（失败）与 `bindingDrift.codeBindingDrift`（独立上报）分离；
只存在代码绑定漂移时 `code: 'code-binding-drift-only'`，且**绝不**自动 `--freeze`。

本会话对真实灯笼 manifest 做**只读**检查（`verifyBindings` + `checkBindingSlots` + `expectationDigest` + 锚）：

```
bindings 27, drift 3 —— 全是 code.*：
  code.core (src/core/core.js)、code.loader (src/ldraw/loader.mjs)、code.viewerHtml (dist/viewer.html)
slots ok: 27/27; expectationDigest 与外部锚一致
输入类漂移: 0
```

即：代码绑定漂移确实存在（本仓源码已被前序会话改过），**输入与判据未动**。
按要求「仅代码绑定更新、不改 expectation digest/输入/负例/阈值」——本会话**没有**执行 `--freeze`（runner/preflight 都不会自动冻结）。

---

## 2. 本会话实际运行的命令与结果（可复现）

```
node --check src/core/builder.js / cli/brickkit.mjs / scripts/gen-60239-manual-v2.mjs /
  test/60239-manual-generator.test.mjs / tools/60239-single-pass-evaluate.mjs /
  tools/60239-single-pass-preflight.mjs                                  → 全部 0
node --test test/builder.test.mjs                                        → 38 pass / 0 fail
node --test test/assembly-interface-pose.test.mjs                        → 14 pass / 0 fail
node --test test/interface-contract.test.mjs                             → 10 pass / 0 fail
node --test test/60239-manual-generator.test.mjs                         → 17 pass / 0 fail
node --test test/60239-single-pass.test.mjs                              → 30 pass / 0 fail
node --test test/interface-contract.test.mjs test/assembly-interface-pose.test.mjs test/export-pose-coherence.test.mjs → 47 pass / 0 fail
node --test test/interface-contract.test.mjs test/builder.test.mjs test/assembly-interface-pose.test.mjs test/core.test.mjs test/engine-v2.test.mjs → 97 pass / 0 fail
node --test test/v1-ldraw-up.test.mjs test/export-pose-coherence.test.mjs → 29 pass / 0 fail
node --test --test-concurrency=2 test/p16a-chassis-wheels.test.mjs test/p16c-cabin-minifig.test.mjs test/p17a-chassis.test.mjs test/p17b-subassemblies.test.mjs test/p17c-superstructure.test.mjs test/p17d-antistud-primitives.test.mjs test/assembly-booklet.test.mjs test/assembly-tree.test.mjs → 77 pass / 0 fail
node --test --test-concurrency=2 test/v1-booklet-parity.test.mjs test/ldraw-anchor-fidelity.test.mjs test/minifig-pose.test.mjs test/booklet-camera.test.mjs → 34 pass / 0 fail
node --test test/p16b-body-snot.test.mjs test/physics-audit.test.mjs → 39 pass / 0 fail
node --test test/harness-boost.test.mjs test/rest-support.test.mjs test/contact-solver-assembly.test.mjs test/minifig-pose.test.mjs → 67 pass / 0 fail
```

**未运行（按要求留给主脚本）**：全量 `node --test`、`tools/60239-single-pass-preflight.mjs` 整段、任何完整 60239 生成器
（`generateModel()` 全链 / CLI 入口）、`world.run`、render / viewer / booklet / export-ldraw 真实模型导出、`brickkit diff`。

**已知未通过（不掩盖）**：

```
node --test test/photo-benchmark.test.mjs → 35 pass / 1 fail
失败用例：真实 manifest：结构合规、无绑定漂移、判定标准指纹一致、阈值探针全符
原因：上述 3 处 code.* 绑定漂移（src/core/core.js / src/ldraw/loader.mjs / dist/viewer.html）
```

这条失败是**输入/判据未动、仅代码绑定过期**导致的既有红灯，按要求「代码绑定合法漂移须独立记录、仅代码绑定更新」，
本会话只把它记在此处（preflight 现在也会以 `codeBindingDrift` 单独上报），**没有**顺手 `--freeze` 把它变绿。

---

## 3. 当前准备期切片真实读数（本会话复跑，不是上的 53 件）

```
throughStep=8 : parts 13 / placed 13 / failed 1 / validate errors 0 / warnings 0
                failed 7:22889（第二块侧围）
throughStep=13: parts 17 / placed 17 / failed 4 / validate errors 0 / warnings 0
                failed 7:22889、10:15207、12:3010、13:3666
                （后三条均为 sideWall2 未落位导致的 contract-error）
```

这两组数字**只描述局部切片**，不能外推成「整车 45 步会得到多少件」。
上一轮的 45 步读数（parts 53 / failed 30）在 `docs/60239-single-pass-generator.md` 中保持原样。

---

## 4. 仍存在的阻塞（如实保留，不凑绿）

1. **后续步骤（Step14 起）从未在本轮修订后的计划上重跑**。本轮只重算了 Step1–13 的局部切片；
   Step14（50745 轮拱）、Step22（32059）、Step25（47456+3069b）、Step30/33/40/41/42/43/44/45 等上一轮失败点
   现在都会因为 `place()` 不再自动放宽而**直接失败**（这是刻意的：不允许为了落位改说明书要求）。
   这些件是否真能在当前目录接口下按页装上，必须由唯一一次正式尝试回答，或由后续负责人逐组件补证据。
2. **第二块侧围（`sideWall2`）在 `snotBrick(30414)` 落位后无解**：实跑 `at [3,2.5,0]` 直接撞 `snotBrick`
   （`tryAdd` 返回 `collision: 'snotBrick'`）。`22889` 的受体在**底面**、30414 在本体 z1..2 排上，
   两者在同一 z 带争位。需要页面级证据决定是 30414 换排、还是第二块侧围改用别的位置/朝向；
   本轮不做「把 snotBrick 挪走」的调参，因为它会改变 Step6 的页面依据。
3. **人仔入舱仍无正例**：`cabinRig` 只证明门的判据会拒绝，不证明人仔能坐进 60239 的真实座舱；
   73200/76382 的目录原点与官方 DAT 偏差（`ly=6` vs 6.375 片、`ly=0` vs 网格底 0.86 片）**未修**，
   需要资产锁与可重复量测，本轮只记录。
4. **Step10/11/12/13 的成败依赖 `sideWall2`**：`15207`/`3010`/`3666` 的第二件都点名 `sideWall2`/`police2`，
   父件缺失时按设计报 `contract-error`（不是静默跳过）。所以它们不是独立的接口缺陷，而是阻塞 2 的下游。
5. **`docs/60239-single-pass-generator.md` 的旧读数与旧兜底描述仍在**（按要求不删除历史证据）。
   读那个文件时必须以本文件的 §0 与 §2/§3 为准：那里的 53 件来自已删除的自动放宽路径 + 违规 45 步试搭。
6. **`dist/viewer.html` 与 `src/core/core.js` 的代码绑定已过期**（灯笼 manifest 的 3 处 drift）。
   本会话不冻结；若主脚本要跑完整 benchmark verify，会先撞这 3 条 `code.*` 漂移（输入类为 0）。
7. **人仔 `poseAmbiguity` 现在会进 blocker**：生成器若在真人仔链上出现「先站姿后坐姿」的兜底，会直接判失败。
   这是刻意收紧；本轮没有真人仔实例，所以没有触发实例，但也没有正例证明该路径可用。

---

## 5. 唯一执行入口（未消耗）

```bash
# 准备期（不消耗尝试；现在会跑完整灯笼 verify）
node tools/60239-single-pass-preflight.mjs

# 唯一一次完整尝试（写 reservation 即耗用；本会话未执行）
node tools/60239-single-pass-evaluate.mjs \
  --preflight-report out/60239-single-pass-v2/preflight-<unique>/report.json
```

执行前须知（不构成放行）：

- 生成器在 Step14 以后大概率会因为「不再自动放宽」而大面积失败（见阻塞 1、2）；这是如实失败，不是形式问题。
- 灯笼基准的 3 处代码绑定漂移未冻结；preflight 会把它单独列在 `codeBindingDrift`，`ok` 仍为 false。
- 人仔入舱没有正例证据；`minifigInsertion` 会如实进 `unresolved`。
