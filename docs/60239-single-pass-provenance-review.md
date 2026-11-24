# 60239 单周期：来源审计与独立性复核（provenance review）

> 本文件由「装配来源与人仔校准修正」负责人写入。它**不修改**历史两轮
> （`out/60239-fresh-evaluation/{initial,remedy}-*`）的任何产物、ledger、rubric、expectation 与评分，
> 也不修改 `docs/60239-single-pass-assembly-readiness.md`（该文件保留为上一轮交接记录，其结论中
> 「取整 0.14 片」「座舱 fixture 取冻结模型 25 件子集」两项**已被本文件取代**，见 §2、§3）。
>
> 全部结论来自本会话**实际读过或实际跑过**的东西；每条都写明路径/行号或命令+输出。
> 未跑的一律标「未运行」，不写成通过。**未跑整车生成、未跑全套测试、未跑 render/booklet/export**。

---

## 0. 一句话结论

- **旧依赖已移除**：生成器与验收测试不再从 `examples/60239.brick.json` / `60239.fixed.brick.json`
  读取任何布局。静态扫描（`tools/60239-single-pass-evaluate.mjs:678` 的 `scanGeneratorSource`）
  对 `scripts/gen-60239-manual-v2.mjs` 返回 `forbiddenInputHits: []` / `forbiddenImportHits: []`（§1.3 实跑）。
- **连接面改为精确值、不再取整**：`73200` 髋榫基面 `ly=5.000`、`76382` 壳底 `0.860` / 肩平面 `4.860`、
  `3626b` 颈孔 `0`；`11303` 的 `minifig.sockets` **删除**（DAT 里帽底没有承榫管）。
  链偏移 `torso/head/hat = 4.14 / 9.00 / 12.00`，全部精确小数，`residuals` 里 `rounded:false`、`residualPlates:0`。
- **人仔链在孤立组件里已能真实互扣**：三跳 `partsConnected` 全 true、盒级零重叠、
  `validate(seamAudit, motionAudit, assemblyAudit)` → `ok:true / errors:[] / warnings:[]`（AR-7 实跑）。
- **舱内仍无解，但结论边界收窄**：在「13 步围框 + 2×60477 + 98281 车顶」这一**页面可证**几何上，
  7616 个摆位零穿模解为 0（AR-9）。这**不能**推出「官方 60239 装不下人仔」——fixture 缺内饰件，
  且「hips 底面直接落座舱地板」这一坐姿假设本身未证实（§4）。

---

## 1. 独立性：旧模型的依赖点与移除方式

### 1.1 上一轮的实际依赖（本轮修正对象）

上一轮 `docs/60239-single-pass-assembly-readiness.md` §3.1（第 194-200 行）明写：
`officialCabin()` **直接取冻结模型 `examples/60239.brick.json` 的 25 件座舱子集**，
并逐件列出 `p001/p002/p007...p096`。这份 fixture 的 at 全部来自旧模型，
而旧模型本身是历史上「按旧 observations 试搭」的产物 —— 用它当「官方座舱尺寸」是循环论证。
同时该文档 §0（第 16 行）、§3.5（第 279/283 行）、§7（第 412 行）把 4576 摆位零解
当作「忠实官方尺寸的座舱里装不下这条人仔链」的结论，
这个结论**超出了证据能支持的范围**（fixture 自身就是旧模型）。

### 1.2 本轮做了什么

| 位置 | 变更 | 依据 |
|---|---|---|
| `test/60239-assembly-readiness.test.mjs:228` `pageSourcedCabin()` | 重写：13 步围框直接复用 `buildPlan`（页面契约求值），`60477`×2 与 `98281` 由 `applyStrictPlacement` 在 `roofRail1/2` 上按 p21/p31 求值，`region` 限制在底盘足迹 `x0..12 / z0..6` | 页面契约（`examples/60239.manual-constraints.v2.json` steps[25] p21 Step26、steps[42] p31 Step43）+ 真实目录接口 |
| 同上，删除 `officialCabin()` 与 25 个 `p0xx` id | 测试文件里不再出现任何冻结模型 id | — |
| `scripts/gen-60239-manual-v2.mjs:470-476` 注释 | 删掉「与冻结模型 p009/p010 同构」的引用，改注「唯一依据是这一页（pageSha256）」 | p9 Step6 |
| `scripts/gen-60239-manual-v2.mjs:1126-1138` `meta.inputs/excludedInputs` | 生成器把「不读旧模型 / 不读旧 plan」写成模型元数据里的**显式声明** | — |
| `scripts/gen-60239-manual-v2.mjs:1207-1225` traceDoc | 同上，落到 build-trace 的 `inputs.excluded` | — |

### 1.3 实跑证据（可复现）

```
node -e "const {scanGeneratorSource}=await import('./tools/60239-single-pass-evaluate.mjs'); ..."
→ { "method": "去注释/去守卫字面量后，只匹配 import / import( / readJSON / readFileSync / require 语句中的旧产物路径",
    "forbiddenImportHits": [], "forbiddenInputHits": [] }

grep -n "examples/60239" scripts/gen-60239-manual-v2.mjs
→ 1133: excludedInputs 里声明「不读」
→ 1134: excludedInputs 里声明旧 plan
→ 1222: traceDoc.inputs.excluded 字面量
（没有任何 readJson / readFileSync 引用这三条路径）

grep -n "p009|p010|p013|p014|p161|p162|p163|p164|p095|p096|冻结"
→ 只剩 src/core/minifig-dat-calibration.js:41 与 scripts/...:1133 的**说明性**注释，
   不含任何坐标、id 映射或断言。
```

**历史测量记录保留但降级**：上次实测的「舱内最高立柱 12.13 片」「4576 摆位」等数字仍可在
`docs/60239-single-pass-assembly-readiness.md` §3 查到，但**不再作为新模型正确性证据**；
本文件的 AR-9 用新 fixture 独立重算，规模为 7616（范围见 §4）。

---

## 2. 连接面：从「取整到位」改为「精确 + 有来源」

### 2.1 上一轮的问题

上一轮 `src/core/minifig-dat-calibration.js` 的 `roundCalibrationToPlate()` 把
`76382.sockets` 的 `0.86` 取整成 `1`、`76382.pegs` 的 `4.86` 取整成 `5`，
并把 `0.14 片（1.12 LDU）` 记成「残差」。交接明确要求不得为了整数捏造连接，
因此本版把「取整」从默认路径里删掉。

### 2.2 引擎是否真的能表达小数 at（本轮实测）

- `src/core/core.js:494` `quarterInteger(v)`：1/4 片粒度。
- `src/core/core.js:3253-3260`：`up=+y`、`x/z` 整数、`y` 为 1/4 片小数 → 「暂定合法」，
  连通图确认后放行；`restSupports` 下游链另有明确的小数 at 通道（`src/core/core.js:3191-3207`）。
- 因此 `4.14` 与 `9.00` 可以原样进入模型。实测：`test/60239-assembly-readiness.test.mjs` AR-7
  用 `builder.tryAdd` + `mount` 落位，`validate` 返回 `ok:true`，无 `at` 错误。

### 2.3 精确配合面（全部来自官方 DAT）

| 件 | 配合面 | 值（片，相对零件底面） | DAT 依据 |
|---|---|---|---|
| `73200` | 髋榫**基面**（胯顶面） | **5.000** | `73200.dat` → `3815c01.dat` 腿底 40 LDU；`s/3815s01.dat:29-30` hipstud 实例 `1 16 ±10 0 0` 单位阵，基面 y=0 |
| `73200` | 髋榫**尖端** | 6.375（**不用**） | `p/hipstud.dat` 实体 y `0..−11` |
| `76382` | 躯干**壳体底面**（承榫开口） | **0.860** | `973.dat` 实体内最低点 32 LDU：`4.86 − 32/8` |
| `76382` | 躯干**肩平面**（头顶落座面） | **4.860** | `973.dat` 侧壁顶面 y=0 |
| `76382` | 颈柱尖 | 6.360（**不用**） | `973s01.dat:91-95` 颈柱 `−12 LDU` |
| `3626b` | 颈孔开口 = 零件底 | **0** | `s/3626bs02.dat` 底部 `stud2a` |
| `3626b` | 头顶凸点**基面** | **3.000** | 头体高 24 LDU；`3626b.dat` `stud2a` 在 y=4 上方 4 LDU |
| `11303` | 帽底开口面 | **0** | 帽底内径 ≈0.65 格（= 头外径），摩擦配合；**不是**承榫管 |
| `11303` | 帽冠顶部附件插孔 | 0.99..1.665（**不参与承榫**） | `11303.dat` `stud4a` + `4-4cyli` 实例；官方名 "…with Top Pin Hole" |

`11303` 的 `!HELP Top accessory position: Y = -11` 在 `11303.dat` 第 6 行，
本模块把它读进 `measurement.official.capAccessoryOffsetLdu` 只作**证据登记**，
不参与 `minifig.sockets` 推导（上一轮把它当成帽底基准是误读）。

### 2.4 实跑读数（AR-4 / AR-6 / AR-11）

```
node --test test/60239-assembly-readiness.test.mjs
→ 11 pass / 0 fail

measureMinifigDat().derived:
  hipStudBasePlates 5, hipStudTipPlates 6.375,
  torsoShellBottomPlates 0.86, torsoShoulderPlates 4.86, torsoNeckTubeTipPlates 6.36,
  headStudBasePlates 3, headStudHeightPlates 0.5, headTotalPlates 3.5,
  capMeshBottomPlates 0.994, capMeshTopPlates 1.3465, capHeightPlates 2.3405

minifigChainOffsets().offsets = { torso: 4.14, head: 9, hat: 12 }
residuals = [{73200.pegs ly 5 integer}, {76382.pegs ly 4.86 fractional kept}, 
             {76382.sockets ly 0.86 fractional kept}, {3626b.sockets ly 0 integer}]
每条 rounded:false / residualPlates:0 / residualLdu:0
```

反例仍在（不删证据）：`roundCalibrationToPlate(calibrationFromMeasurement(m))` 仍能复现
`4.86→5 / 0.86→1` 的 `±0.14 片`，由 AR-6 断言（`Math.abs(Math.abs(residualPlates)-0.14) < 1e-9`）。

---

## 3. 碰撞代理：默认不申请，申请必须带来源

### 3.1 为什么单独处理

目录 `76382.boxes` 的最低盒 `y0=0` 把壳裙空腔填实；`11303.boxes` 单盒把帽底开口裙边当实心。
用「精确壳底 0.860」把躯干放到 `at=4.14` 时，盒级检测会报 `0.86 片`重叠，
`builder.tryAdd` 直接拒绝（本轮实测：`add 零件 76382：… 发生 3D 穿模，位置 [0,4.14,0]`）。

### 3.2 本轮的取舍

- `datCollisionProxies()`（`src/core/minifig-dat-calibration.js:350`）只改 **y 区间**，
  x/z 沿用目录盒并集（测试 AR-11 逐盒断言「不得扩大 x/z 包络」）。
- `applyMinifigDatCalibration(..., { applyBoxProxies })` **默认 false**（`:392`）；
  生成器 `makeEngine({ minifigBoxProxies })` 默认 false（`scripts/gen-60239-manual-v2.mjs:236`）。
- 申请时，差异（`boxDiff`）连同 `source` / `reason` 一起进 `knownIssues` 与 traceDoc。
- 结论：**连接器校准**（有 DAT 依据）与**碰撞代理口径变更**（需要复核者知晓）被显式分开，
  不再混在一次「校准」里悄悄生效。

---

## 4. 人仔装舱：结论与它的适用边界

### 4.1 新 fixture 是什么

`pageSourcedCabin()`（`test/60239-assembly-readiness.test.mjs:228`）：
底盘 + Step2..13 围框（21 件）+ 2×`60477`（p21）+ `98281`（p31），共 **28 件**。
每个 at 都由 `buildPlan` / `applyStrictPlacement` 在真实目录上求出，测试里没有硬编码坐标。

AR-8 实跑：该 fixture 自身 `validate(seamAudit, motionAudit, assemblyAudit)` → `errors:[] / warnings:[]`，
车顶下表面 10.5 片。

### 4.2 穷举结果

AR-9：4 rot × x 1..7.5（0.5）× z 0.5..4（0.5）× 座面抬高 0..2（0.125）= **7616** 摆位，
判据 = 人仔链四件盒与 fixture 全部盒零重叠 → **零穿模解 0**。
AR-10 量化根因（实跑）：`(seat 0.5 − hips 最低盒 2.375) + hatOffset 12 + capHeight 2.34 = 12.465 片` 帽顶
vs 车顶周边下表面 10.5 片（差 1.965 片，断言 `need − roofUnder > 1.0`）。

### 4.3 这个「无解」不能推出什么（交接明确要求）

1. **不能推出「官方 60239 装不下人仔」**。fixture 缺仪表台 `85984`、方向盘台 `73081`、
   带把手光板 `2432`、后窗 `47456`/`3069b`、挡风 `57783`、车门侧板等真实件；
   它们在说明书里确实存在（p8 Step5、p15 Step15、p20 Step25、p22 Step29），
   但**本轮不引入**：本文件只允许用「页面契约 + 目录接口」求值，而这几件的页面父件
   在目录口径下 0 候选（`73081`/`2432` 只有 antistud；`57783` 的 2 个顶凸点在
   `windBase` 上求值成功但 `98281` 的最终位置会随之改变，见 §5 阻塞 3）。
2. **不能推出「坐姿 hips 直接落座舱地板」是正确假设**。p33 终页只画「掀顶 → 从上放入 → 合顶」，
   坐姿细节（腿是否弯折、臀部落点）页面看不到（`constraints.focusChecks.minifigInsertion.unknown`）。
   本轮用 `seated-v1` + hips 底盒落 bearing 只是**一种**假设。
3. **不能推出「舱内高度不足」是唯一原因**。AR-9 的 `nearMiss` 记录显示多处摆位是被
   `sideWall1`/`sandBrick`/`roof` 挡住，横向占位同样参与。

因此本轮**不**把人仔放进座舱、**不**伪造 `restSupports`、**不**降任何阈值。

### 4.4 `placeMinifig` 的两处实质修正（本轮）

| 修正 | 位置 | 为什么 |
|---|---|---|
| 车顶不再当承重面 | `scripts/gen-60239-manual-v2.mjs:770-791`：`if (p.id === roofId) continue;` + `q.y1 > roofUnder - 1e-6` 过滤 | 旧实现把 roof 顶面（9.5 片）也当 bearing，求解器把人仔放到**车顶上面**（实测 `minifig at y=10.125`），再被 `minifig-through-roof` 拦下 —— 是假候选 |
| 帽改扣 `top`↔`antistud` | `scripts/gen-60239-manual-v2.mjs:893-906` | 11303 DAT 无帽底承榫管；`minifig.sockets` 已删除，必须用真实接口 |

### 4.5 `placeMinifig` 当前实跑结果（新 fixture）

```
proxies=false  minifig-no-rest-candidate  bearings 16  candidates 0  chainTopOffset 14.34   roofUnderside 10.5
proxies=true   minifig-no-rest-candidate  bearings 16  candidates 0  chainTopOffset 14.3405 roofUnderside 10.5
```

即：**求解器如实报「车顶下无可行搁置位」，没有把人仔摆到车外充数**。
这是真实失败，不是回归。

---

## 5. 校准在新生成器里的接线（可复核）

| 检查项 | 结论 | 证据 |
|---|---|---|
| 生成器在**目录副本**上调用同一校准 | 是 | `scripts/gen-60239-manual-v2.mjs:238-256` `minifigDatCalibration(catalog, { applyBoxProxies: minifigBoxProxies })`；`E.catalog = applied.catalog`，`E.baseCatalog = catalog` |
| 与测试调用同一模块同一函数 | 是 | 测试 AR-6/AR-7 直接 `minifigDatCalibration(loadCatalog())`；实跑 `offsets` 与 `E.minifigCalibration.offsets` 逐字相同（`{"torso":4.14,"head":9,"hat":12,…}`） |
| 不修改磁盘目录 | 是 | 实跑：`base.parts['73200'].minifig = {"pegs":[[-0.5,6,0],[0.5,6,0]]}` 保持不变，`E.catalog.parts['73200'].minifig = {"pegs":[[-0.5,5,0],[0.5,5,0]]}` |
| trace 列残差 | 是 | 链内每条 trace entry 带 `calibration: { rounding, residuals, assumptions }`（`:919-923`）；traceDoc 顶层 `minifigDatCalibration` 带 `diff/boxDiff/proxies/derived/official/sources`（`:1207-1225`） |
| trace 列假设 | 是 | `E.minifigCalibration.assumptions` 5 条（见 §2.3 的配合面选择原则），逐条写入 `knownIssues` 与 traceDoc |
| 校验用同一份目录 | 是 | `validate(model, E.catalog, …)`（`:1143`）、`wheelAudit(model, E.catalog)`（`:1145`）、`minifigInCabin(model, E.catalog)`（`:1147`）—— 本轮把这三处从基础目录改成校准副本，避免「按 A 建、按 B 验」 |
| 未把未修复项标完成 | 是 | `knownIssues.minifigDatCalibration.resolved` 由 `residuals.every(r => !r.rounded)` 计算（本轮为 true，因为无取整）；座舱/目录迁移仍进 `blockers`/`knownIssues`，见 §6 |

---

## 6. 仍存在的阻塞（如实保留，不凑绿）

1. **目录迁移未授权**：`catalog/parts.json` 的 `73200.minifig.pegs` 仍是 `ly=6`、`76382` 仍是 `ly=0/6`、
   `11303` 仍有凭空写的 `minifig.sockets`。本模块只在进程内副本上生效。
   任何**不经过生成器**的路径（直接读 `examples/60239*.brick.json`、第三方工具）仍看到旧口径。
   迁移会打破 `test/p18-60239-full.test.mjs:35`（`connectedComponents === 4`）与
   `test/60239-manual-fidelity.test.mjs:162-163`（`73200 无任何底面 receptor`），并让全库 contentHash 一起变，
   属于「大批迁移无关件」，必须由本周期主脚本单独授权。**本轮未改 catalog，也未改这两条锁定测试。**
2. **`76382` 碰撞盒把壳裙空腔填实**：`partBoxes` 对 `hips↔torso` 报 `0.86 片`重叠
   （旧 doc AR-7 记的是 1.0 片，那是取整口径；精确口径下就是 0.86）。
   不申请 `applyBoxProxies` 时 `builder` 会拒绝把躯干放到正确高度（§3.1 实测）。
   本轮用**opt-in 代理**绕开，没有改 `def.boxes` 本体。
3. **`73081` / `2432` 的目录接口缺口**：`73081` 只有 `antistudCells`、`2432` 只有 `antistudCells`，
   两者在目录口径下互扣 0 候选（`scripts/gen-60239-manual-v2.mjs:461-467` 注释与本轮复跑一致）。
   p8 Step5 的页面关系因此无法用真实扣合表达，`steerGuard` 仍标 `UNKNOWN`。
   本轮不引入这两件到 fixture，正是为了避免「用旧 at 凑出座舱内饰」。
4. **人仔入舱仍无解**，且结论范围已收窄到「本 fixture + 本坐姿假设」（§4.3）。
   `placeMinifig` 会如实返回 `minifig-no-rest-candidate`，`minifigInsertion` 继续是 blocker。
5. **整车轮组 / BOM 缺口未在本轮验证**：13 步切片之外的 41 条失败落位
   （`14:50745`、`16:87609`、`17:3023b`、`24:3023b`、`25:47456`、`26:60477`、`28:4162`、
   `29:3023b/57783`、`30:3023b/87609`、`32:3710`、`33:54200`、`34:3020`、`35:3023b/98138`、
   `36:2412a/93273`、`39:93606`、`40:2420`、`41:27263`、`42:29119/29120`、`43:98281`、
   `45:11208/11209`）与上一轮逐条相同，本轮**没有修**，也没有把它们标成通过。
   实测命令：`node .tmpwork/probe-provenance-1.mjs`（throughStep=43 → 33 件 / 41 failed；
   throughStep=45 → 39 件 / 44 failed）。
6. **`render` 在本环境仍报 `report is not defined`**（继承上一轮记录，本轮未复跑、未修，
   不在负责范围）。因此本轮**没有**渲染截图证据，只有数值几何证据。

---

## 7. 本会话实跑命令与结果（可复现）

```
node --check src/core/minifig-dat-calibration.js                          → 0
node --check scripts/gen-60239-manual-v2.mjs                             → 0
node --check test/60239-assembly-readiness.test.mjs                      → 0

node --test test/60239-assembly-readiness.test.mjs                       → 11 pass / 0 fail
node --test test/60239-manual-generator.test.mjs                         → 17 pass / 0 fail
node --test test/60239-single-pass.test.mjs                              → 36 pass / 0 fail
node --test test/60239-manual-fidelity.test.mjs test/p18-60239-full.test.mjs → 11 pass / 0 fail
node --test test/builder.test.mjs test/interface-contract.test.mjs       → 48 pass / 0 fail
node --test test/assembly-interface-pose.test.mjs \
            test/export-pose-coherence.test.mjs \
            test/contact-solver-assembly.test.mjs                        → 53 pass / 0 fail
```

局部探针（`.tmpwork/`，非仓库产物；不属于产品代码，也不随仓库提交）：

```
node .tmpwork/probe-provenance-1.mjs   → throughStep=43: 33 parts / 41 failed；45: 39 parts / 44 failed
node .tmpwork/probe-slice-neighbors.mjs → 21 件 13 步切片，逐件 at/rot/snap 与上一轮一致
node .tmpwork/probe-chain-final.mjs    → hips 0 / torso 4.14 / head 9 / hat 12；links 三跳 true；validate ok
node .tmpwork/probe-cal-new2.mjs       → residuals 全部 rounded:false；offsets 4.14/9/12
node .tmpwork/probe-noproxy-chain.mjs  → 不申请代理时 builder 拒绝 torso（0.86 片重叠）——这是代理存在的理由
node .tmpwork/probe-placeminifig2.mjs  → proxies=false/true 均 minifig-no-rest-candidate（16 bearings / 0 candidates）
```

**未运行（按要求留给主脚本）**：全量 `node --test`、`tools/60239-single-pass-preflight.mjs`、
任何完整 60239 生成器（`generateModel()` 全链 / CLI 入口）、`world.run`、
render / viewer / booklet / export-ldraw 真实模型导出、`brickkit diff`、`catalog-verify`。

---

## 8. 交接清单（按文件）

| 文件 | 状态 | 说明 |
|---|---|---|
| `src/core/minifig-dat-calibration.js` | **重写** | 精确 DAT 配合面（不取整）；删除 11303 凭空 sockets；`auditCalibration` 只审计；`roundCalibrationToPlate` 降为反例；`datCollisionProxies` 改为 opt-in 并带 source/reason |
| `scripts/gen-60239-manual-v2.mjs` | 修改 | 校准在目录副本；`meta.inputs/excludedInputs` 与 traceDoc 记录 provenance；`validate/wheelAudit/minifigInCabin` 统一用 `E.catalog`；`placeMinifig` 不再把车顶当座面；帽改 `top↔antistud`；删除「与冻结模型同构」注释 |
| `test/60239-assembly-readiness.test.mjs` | **重写** | 删除 `officialCabin()`（旧模型 25 件子集）；新增 `pageSourcedCabin()`（页面契约求值）；AR-6/7/11 改为精确值断言；AR-9 规模 4576→7616 并写明适用范围 |
| `docs/60239-single-pass-assembly-readiness.md` | **未改** | 历史交接记录，保留原样；其 §2.3 取整、§3.1 fixture 来源、§3.5「官方座舱装不下」三处结论以本文件为准 |
| `examples/60239*.brick.json` | **未改** | 冻结证据模型（`git status` 里的 `M` 是前序会话遗留；本轮 mtime 未变：`60239.brick.json` 2026-11-09 18:57、`60239.fixed.brick.json` 2026-11-06 22:45） |
| `catalog/**` | **未改** | 本轮未写任何 catalog 文件（`catalog/parts.json` 的 `M` 同为前序遗留，mtime 2026-11-09 22:18）；目录迁移仍是 blocker |
| `dist/viewer.html` | **未改** | `M` 为前序（mtime 2026-11-11 03:45，早于本会话首次写入 05:31）；本轮不碰 `dist/` |
| `out/60239-single-pass-v2/`、`out/60239-fresh-evaluation/` | **未触碰** | reservation / 历史 ledger 与评分原样保留 |
| `benchmark`（`bench/`）、`tools/60239-single-pass-preflight.mjs` | **未触碰** | 由另一人负责 |

### 8.1 给主脚本的三个待决事项

1. **是否授权目录迁移**（`73200.minifig.pegs` 6→5、`76382.minifig.sockets` 0→0.86、
   `76382.minifig.pegs` 6→4.86、删除 `11303.minifig.sockets`）？
   授权后需同步更新冻结模型与 `p18` / `manual-fidelity` 的锁定断言，并按既有迁移工具走
   `runFormalMigration()`。**在此之前，任何直接读 `examples/60239*.brick.json` 的路径仍是旧口径。**
2. **`76382`/`11303` 的碰撞代理是否升为目录口径**（`boxes[3].y0` 0→0.86、11303 帽底开口）？
   这是「改碰撞代理」，必须与第 1 项一起做，否则 assemble 与 collide 两套口径继续分叉。
3. **是否允许为座舱内饰（`73081`/`2432`/`57783`）补目录接口**？
   不补则 p8 Step5 / p22 Step29 的真实扣合无法表达，人仔入舱问题连「完整座舱几何」都凑不齐。
