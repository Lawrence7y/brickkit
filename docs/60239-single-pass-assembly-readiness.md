# 60239 单周期：侧围装配阻塞修复 与 人仔链连接原点校准（交接）

> 本文件由「侧围与人仔装配阻塞修复」负责人写入。它**不修改**历史两轮
> （`out/60239-fresh-evaluation/{initial,remedy}-*`）的任何产物、ledger、rubric、expectation 与评分。
>
> 全部结论来自本会话**实际读过或实际跑过**的东西；每条都写明路径/行号或命令+输出。
> 未跑的一律标「未运行」，不写成通过。**未跑整车、未跑全套测试、未跑 render/booklet/export**。

---

## 0. 一句话结论

- **侧围阻塞已修好**：`30414` 的真实方向/父接口被纠正（侧凸点朝车头 `-x`、父件为底盘车头端 `x0..1`），
  连带 `sideWall2` 与 Step10/11/12/13 全部解开 —— **13 步局部切片 21 件全落位、validate 0 error / 0 warning**。
- **人仔连接原点已按官方 DAT 量测定案**（`73200` 髋榫基面 `ly=5`、`76382` 躯干壳底 `ly=0.86`），
  但**忠实官方尺寸的座舱里装不下这条人仔链**：穷举 4576 个摆位、零穿模解为 **0**。
  这是真实几何冲突，**不伪造**支持、不伪造 `restSupports`、不降阈值。

---

## 1. 侧围 22889 / 30414：诊断 → 修复 → 证据

### 1.1 上一轮的诊断为什么治不好

`docs/60239-single-pass-integration.md:219-222` 把它记成「22889 的受体在底面、30414 在本体 z1..2 排上，
两者在同一 z 带争位」，并说「需要页面级证据决定是 30414 换排、还是第二块侧围改用别的位置/朝向」。
本会话用页面证据回答了这个问题：**两者都不该动，错的是 30414 的方向与父件**。

### 1.2 页面证据（官方 PDF 300 dpi，读的是图不是文字）

`assets/instructions-lego/60239_book1.pdf` → page-09（Step 6 / Step 7），已在本会话打开原图逐格核对：

| 观察 | 页面位置 |
|---|---|
| 浅灰 1×4 四侧凸点砖**横放（长轴 ∥ 车宽 z）在车头端 x0..1 一列**，四颗侧凸点朝车头 | p9 Step6 左图左下 |
| 沙色 2×3 紧贴灰砖**向车尾方向**占 x1..4（6 颗顶凸点） | p9 Step6 左图中央 |
| 两块蓝色 6×2 双倒斜侧围沿车身两侧（长轴 ∥ 车长 x），凹槽朝舱内 | p9 Step7 右图 |
| POLICE 1×4 砖贴在侧围外侧竖面 | p13 Step12 黄框 |

交叉验证：冻结模型 `examples/60239.brick.json` 的 `p010` 正是 `30414 @[0,2.5,1] rot 270`、
`p009` 是 `3002 @[1,2.5,2]` —— 与页面同构。旧计划把 30414 放到 `z1..2` 的座舱内侧台阶，是方向/父接口错。

### 1.3 代码修复（`scripts/gen-60239-manual-v2.mjs:429-443`）

```js
// 旧（错）：30414 在座舱内侧台阶，侧凸点朝 -z
place('30414', 71, 6, [{ parent: 'chassis', requireStudKinds: ['top'], minEngaged: 4,
                         region: { x: [4, 8], z: [1, 2] }, rot: 180 }], ...);
// 新（页面 + 冻结模型同构）：车头端 x0..1，侧凸点朝 -x
place('3002', 19, 6, [{ parent: 'chassis', requireStudKinds: ['top'], minEngaged: 6,
                        region: { x: [1, 4], z: [2, 4] } }], ...);
place('30414', 71, 6, [{ parent: 'chassis', requireStudKinds: ['top'], minEngaged: 2,
                         region: { x: [0, 1], z: [1, 5] }, rot: 270 }], ...);
```

`minEngaged: 2` 不是放宽，是目录实测的**上限**：`30414` 的 4 个底孔沿长轴间距 1 格
（`[0,2.5,1] rot 270` 时落在 z=1.5/2.5/3.5/4.5），而底盘 `x0..1` 段在同一带里只有
z=2.5 与 z=3.5 两列有顶凸点（`partConnectors` 实测：`(0.5,2.5,2.5) (0.5,2.5,3.5) (1.5,2.5,2.5) (1.5,2.5,3.5)`），
底孔与凸点能对上的只有 2 对。实跑 `findCandidates('30414', { minEngagedConnectors: 4, rot: 270 })` → **0 个候选**；
`minEngagedConnectors: 2` → 28 个候选，其中落在 x0..1 的有 4 个。旧计划的 `minEngaged: 4` 从未成立过
（一直靠已删除的自动放宽档兜底）。

### 1.4 实跑读数（可复现）

```
node .tmpwork/probe-60239-slice.mjs 8
  → N 8  parts 14  placed 14  failed 0  errors 0  warnings 0
node .tmpwork/probe-60239-slice.mjs 13
  → N 13 parts 21  placed 21  failed 0  errors 0  warnings 0
```

对照上一轮（`docs/60239-single-pass-integration.md:201-205`）：

| 切片 | 上一轮 | 本轮 |
|---|---|---|
| throughStep=8 | 13 件 / failed 1（`7:22889`） | **14 件 / failed 0** |
| throughStep=13 | 17 件 / failed 4（`7:22889`、`10:15207`、`12:3010`、`13:3666`） | **21 件 / failed 0** |

13 步切片的关键落位（实跑输出）：

```
sandBrick 3002  1,2.5,2   rot 0     snotBrick 30414 0,2.5,1 rot 270
sideWall1 22889 3,2.5,4   rot 90    sideWall2 22889 3,2.5,0 rot 90
wallTop1/2 15207 4,3.5,4 / 4,3.5,0  police1/2 3010 4,3.5,5 / 4,3.5,1
roofRail1/2 3666 2,6.5,5 / 2,6.5,1
```

`validate(model, catalog, { seamAudit: true, motionAudit: true, assemblyAudit: true })` → `errors []`、`warnings []`。

---

## 2. 人仔链：连接原点与网格的差异（73200 / 76382）

### 2.1 量测方法（官方 DAT 一手几何）

新增 `src/core/minifig-dat-calibration.js`：用 `src/ldraw/loader.mjs` 的**同一套** `buildPartFromText`
把官方 `.dat` 展开成实体三角形，量测每个件在「DAT 自身原点」下的 y 范围，再按目录 `ldrawOrigin`
换算回「零件底面起算的片数」。

`node .tmpwork/measure-minifig-exact.mjs`（本会话实跑）：

```
73200.dat     LDU y(top..bottom) = -11.00 .. 40.00   (height 51.00 LDU = 6.375 plates)
76382.dat     LDU y(top..bottom) = -12.00 .. 38.90   (height 50.90 LDU = 6.363 plates)
 973.dat      LDU y(top..bottom) = -12.00 .. 32.00   (height 44.00 LDU = 5.500 plates)
3626b.dat     LDU y(top..bottom) =  -4.00 .. 24.00   (height 28.00 LDU = 3.500 plates)
11303.dat     LDU y(top..bottom) = -10.77 ..  7.95   (height 18.72 LDU = 2.340 plates)
```

| 关键面 | 值（片，相对零件底面） | 来源 |
|---|---|---|
| 73200 胯顶面 = 髋榫基面 | **5.000** | 腿底 40 LDU；`3815s01` 的 `hipstud` 实例在单位阵、底面 y=0 |
| 73200 髋榫尖 | 6.375 | `hipstud.dat` 实体 y 0..−11 LDU |
| 76382 躯干壳底（承榫开口面） | **0.860** | `ldrawOrigin[1]=4.86` − `973.dat` 底 32/8 |
| 76382 颈柱配合面（躯干肩平面） | **4.860** | `973.dat` 躯干顶面 y=0 |
| 76382 颈柱尖 | 6.360 | `973.dat` 顶 y=−12 |
| 3626b 头高 | 3.500 | 24 LDU 头体 + 4 LDU 顶凸点 |
| 11303 帽孔 | 0 | `stud4a` 管口在帽体底 |

源 hash（官方 `.dat`，本会话实测；`measureMinifigDat()` 每次重算，改一个字节测试即红）：

```
73200.dat 2af56c59d7e53416b62548403ab55edf5426ef36a9554dd9c32c1ddf63fde4a7
76382.dat c126609ddcc8cfc0923c146ced4608d9d2e5d79624293f40816230ad8d768b01
3815.dat  97817b8d90131f69072c3caaff606591ea96aa766f7ec8cd5b570e0bd2abca06
```

### 2.2 旧目录值错在哪

`catalog/parts.json` 的 `73200.minifig.pegs = [[-0.5,6,0],[0.5,6,0]]`、
`76382.minifig.sockets = [[-1,0,-0.5],[0,0,-0.5]]`。这两个数不是实测：`tools/gen-parts-catalog.mjs:52-78`
的注释写明「ly 取条目高度 h，保证躯干底正好落在胯顶——两件都按各自 h 归一」。

后果（`node .tmpwork/probe-catalog-change.mjs` 与 `test/60239-assembly-readiness.test.mjs` AR-5 实跑）：

```
胯顶面（盒）           = 5.000 片
旧口径 躯干.at         = 6.000 片
旧口径 躯干壳底（真实）= 6.000 + 0.86 = 6.860 片
⇒ 壳底与胯顶面之间留 1.860 片空隙（≈ 3.7 mm 实物）
但 partsConnected(hips, torso) === true —— 因为连接器位置是按同一套错误 ly 算的
```

这就是「连接原点与网格差异」的确切形态：**连接器自洽、网格有缝、validate 不报**。
渲染时看到的是一条悬空缝，而碰撞/扣合判定全绿 —— 这类缺陷无法被任何现有门禁抓到。

### 2.3 校准值（写入 `src/core/minifig-dat-calibration.js`）

```
73200.minifig.pegs    = [[-0.5, 5, 0], [0.5, 5, 0]]          // 髋榫基面 = 胯顶面
76382.minifig.sockets = [[-1, 1, -0.5], [0, 1, -0.5]]         // 躯干壳底 0.86 → 取整 1（残差 0.14 片 = 1.12 LDU）
76382.minifig.pegs    = [[0, 5, 0.5]]                         // 颈柱配合面 4.86 → 取整 5（残差 0.14）
3626b.minifig.sockets = [[0, 0, 0]]                           // 与目录一致
11303.minifig.sockets = [[-0.5, 0, -0.5]]                     // 与目录一致
```

取整是**引擎约束**（`src/core/core.js:3226`：`at` 必须是整数，或 `quarterInteger`），
`roundCalibrationToPlate()` 把每条残差逐条写进 `residuals[]`，不静默四舍五入。
0.14 片 = 1.12 LDU，低于 LDraw 官方库自身 1–2 LDU 的建模取整量级、也低于连接器配对容差 0.2 片。

链偏移（由校准连接器推出，不手写）：

```
torso = 5 − 1 = 4      head = 4 + 5 = 9      hat = 9 + 3 = 12
```

对照旧实现写死的 `+6 / +12 / +15`（`scripts/gen-60239-manual-v2.mjs` 旧 `COMPONENT`）：
躯干偏高 2 片、头偏高 3 片、帽偏高 3 片。

### 2.4 共享性（不只是移动人仔）

校准只改 `def.minifig`，不写任何坐标。渲染、碰撞、连接器、pose 全部读同一份 `def`：

| 消费者 | 入口 | 是否共用同一零点 |
|---|---|---|
| 渲染网格 | `src/ldraw/loader.mjs` `buildPart()` → `ldrawOrigin` + `origin` | ✅ 网格位置由 `at` 决定，`at` 由连接器推出 |
| 碰撞盒 | `src/core/core.js:568` `partBoxes()`（含 pose 分支） | ✅ 同一个 `def.boxes` + 同一个 `at` |
| 连接器 | `src/core/core.js:1565-1576` `partConnectors()` | ✅ 校准改的就是这里读的 `def.minifig` |
| 坐姿网格/盒 | `src/core/part-pose.js` `posePartBoxes` / `src/ldraw/part-pose.mjs` | ✅ 已由 `test/assembly-interface-pose.test.mjs`、`test/export-pose-coherence.test.mjs` 闭环 |

`node .tmpwork/probe-seated-share.mjs` 实跑（seated-v1）：

```
mesh y(plates above part bottom) = 2.375 .. 6.375
boxes y                          = 2.375 .. 5.000   Δbottom = 0.000
```

底面完全对齐；顶部差 1.375 片是**髋榫凸出物**（连接器，不是实体盒），这个差异是既有且正确的。

---

## 3. 忠实官方尺寸的孤立座舱：为什么「装不下」

### 3.1 fixture 的构造（不新增零件、不改坐标）

`officialCabin()`（`test/60239-assembly-readiness.test.mjs`）直接取冻结模型
`examples/60239.brick.json` 的 25 件座舱子集：`28324` 底盘 + 2×`3710` 侧轨 + 2×`22889` 侧围
+ 2×`3010` POLICE + 2×`3666` 顶梁 + 2×`52107`/`3021` + `3002` + `30414` + `73081` + `2432`
+ `18892`×2 + `32059` + 2×`34103` + `43722a/43723a` + 2×`60477` + `57783` 挡风
+ `98281` 车顶 + `2431` 灯条。

### 3.2 净空实测

`node .tmpwork/probe-biggest-free.mjs`（0.25 格 × 0.25 片栅格，最大空盒）：

```
x 5.00..8.00   z 1.00..4.75   y 8.25..10.00   （3.00 × 1.75 × 3.75 格/片）
```

`node .tmpwork/probe-free-columns.mjs`（逐立柱净空高度，座舱地板 y=0.5 起算）：

```
            1   1.5     2   2.5     3   3.5     4   4.5     5
    3   13.13 13.13 13.13  2.63  2.63  2.63 13.13 13.13 13.13
  4.5    2.63  wall 10.63  wall  wall  wall 10.63  wall  2.63
    6    2.63  wall 12.13 12.13 12.13 12.13 12.13  wall  2.63
  7.5    2.63  wall  wall  wall  wall  wall 12.13  wall  2.63
```

最高可用立柱 = **12.13 片**（座舱内 x6..7 / z2..4）。
表中 x=3 与 x=4 两列的 13.13 落在**侧围外侧/车外**（x≤4、x≥8 已越过 `22889` 侧围与挡风），
不属于座舱内部，不能当作舱内净空。

### 3.3 人仔链需要多高

```
hat top = 座面 0.5 + off.hat 12 + 帽高 2.34 = 12.465 片
```

`12.465 > 12.13` —— 单看高度就已经超了 0.34 片。

### 3.4 车顶凹腔不是救命稻草（这一点必须说清楚）

`98281` 中央有真实凹腔（`node .tmpwork/probe-pocket.mjs` 实跑）：

| 车顶下表面阈值 | 可容纳区域 |
|---|---|
| ≥ 12.50 片 | x[6.15,7.95] z[1.50,4.55]（1.80 × 3.05 格） |
| ≥ 12.465 片 | x[5.75,8.30] z[1.50,4.55]（2.55 × 3.05 格） |
| 周边（非凹腔） | 10.50 片 |

帽子（`11303`）实测足迹 **1.50 × 2.15 格**、高 2.34 片 —— 尺寸上塞得进 2.55 × 3.05 的窗口。
**所以问题不只在高度，而在「帽子能进凹腔、躯干进不去座舱」**：

```
node .tmpwork/probe-torso-fit.mjs
座舱纵向：windshield 57783 后端 x=6，后横梁 3666 前端 x=8 ⇒ 净 x 段 = 2 格
76382 躯干名义 x 跨度 = 3 格（rot 0）/ 2 格（rot 90）
座舱 z 净段 = 2 格（22889 内壁 z2 与 z4）
舱内 free 柱只有 x6..7（2 格宽）
```

躯干 rot 90 时 x 跨度 2 格能进，但 3×2 的另一向（z 跨度 3 格）又超了；而 `73081` 方向盘台
（x4..5.01、y0.5..6.5）与 `2432` 把手光板（x7..8、y0.5..4.5）把 x4..8 的两端占住，
中间只剩 x5..7 的 2 格宽。

> 注：上面「躯干 rot 90 时 z 跨度 3 格」是按 `def.size = [3,2]` 的名义跨度算的；
> 真实碰撞盒在 z 向只到 1.5 格（`partBoxes` 实测 `z0..1.5`），所以**横向**并非绝对无解 ——
> 决定性的是**高度**（§3.5 判据 ②）与**周圈件占位**（判据 ①）。本节保留两向数据供复核，
> 结论以 AR-9 的 4576 摆位穷举为准。

### 3.4.1 周圈件的实测包络（复核用）

```
73081 x[4.00,5.01]  y[0.50,6.50]  z[2,4]
2432  x[7.00,8.00]  y[0.50,4.50]  z[2,4]
57783 x[3.00,6.00]  y[6.50,10.50] z[1,5]
3666  x[8.00,9.00]  y[5.50,6.50]  z[0,6]     (p021，后横梁)
98281 x[4.00,10.00] y[10.50,12.50] z[1,5]    (车顶，周边下表面 10.5)
```

### 3.5 穷举结论（决定性）

`test/60239-assembly-readiness.test.mjs` AR-9 实跑：

```
判据 ① 人仔链四件 vs 座舱周圈 23 件：partsBoxes 实体盒零重叠（盒是保守代理 ⇒ 盒干净则真实干净）
判据 ② 人仔链 vs 车顶 98281：真实网格（凹腔按 12.5 算，不用盒的 10.5）
穷举 4 rot × x 2.5..7.5(0.5) × z 0.5..4(0.5) × 座面抬高 0..1.5(0.125) = 4576 个摆位
→ 零穿模解 = 0
```

`node .tmpwork/probe-decisive.mjs` 同样 4576 个摆位、加入真实网格判定后仍为 **0**。

**结论：在当前官方目录几何 + 60239 官方座舱尺寸下，这条人仔链放不进座舱。**
具体冲突（按优先级）：

1. **高度（决定性）**：舱内最高可用立柱 12.13 片 < 帽顶 12.465 片（超 0.34 片）；
   而能容下帽子的车顶凹腔（≥12.465 片的窗口为 x[5.75,8.30] × z[1.50,4.55]）
   与「躯干 + 头 + 帽」在同一竖轴上的组合需求叠加后仍无解。
2. **占位件**：`73081` 方向盘台（x4..5.01、y0.5..6.5）与 `2432` 把手光板（x7..8、y0.5..4.5）
   把座舱 x4..8 的两端占住，中间只剩约 2 格；`57783` 挡风（x3..6、y6.5..10.5）与
   `3666` 后横梁（x8..9、y5.5..6.5）进一步压缩纵向与上方净空。
3. **横向（次要）**：`76382` 名义 3×2；真实碰撞盒 z 向 1.5 格，所以 rot 90 在横向上勉强可放，
   但会立刻撞上第 1、2 条的约束。

因此本轮**不**把人仔放进座舱，也**不**伪造 `restSupports`、不伪造扣合、不降低任何阈值。
人仔仍按既有 `p161..p164` 的独立配件形态留证（与上一轮一致）。

---

## 4. 生成器接口变更（记录接口来源）

| 变更 | 位置 | 来源 |
|---|---|---|
| 引入 `minifigDatCalibration` | `scripts/gen-60239-manual-v2.mjs` import | `src/core/minifig-dat-calibration.js`（本轮新增） |
| `makeEngine({ minifigDatCalibration = true })` | 同上 `makeEngine` 签名 | 新参数；`false` 可复现旧口径做反例对照 |
| `E.catalog` 改为**校准后的目录副本**，原目录保留在 `E.baseCatalog` | 同上 `const E = {...}` | 不修改任何写入磁盘的目录 |
| `E.minifigCalibration = { offsets, diff, residuals, sources, derived }` | 同上 | 供 trace / 文档 / 测试复核 |
| `placeMinifig` 的 `COMPONENT.members[].offset` 不再手写 | `placeMinifig` 内 `const OFF = ...` | 由 `minifigChainOffsets()` 推出 |
| 校准事实写入 `knownIssues` | `placeMinifig` 起始处 | `level: 'FACT'`，带 `diff/residuals/sources` |

这些改动只在生成器进程内生效，**不写 `catalog/parts.json`、不碰资产锁、不改既有模型**。

---

## 5. 为什么不改 `catalog/parts.json`（附实测证据）

任务书要求「若改 catalog 字段，保留变更前快照与源 hash 证据，使用现有资产迁移规则确保锁一致，
不强行大批迁移无关件」。本会话**评估后决定不改**，依据如下（`node .tmpwork/probe-catalog-migration-evidence.mjs` 实跑）：

### 5.1 改目录会立刻打破冻结模型

```
frozen examples/60239.brick.json
  with current catalog : ok= true  errors= []           components= 4
  with calibrated cat  : ok= false errors= ['floating']  components= 6
```

`test/p18-60239-full.test.mjs:35` 钉死 `connectedComponents === 4`；
`test/60239-manual-fidelity.test.mjs:162-163` 钉死「73200 无受体」。
改目录会让这两处立刻变红，而它们是历史两轮的证据门禁 —— 本轮不允许动。

### 5.2 改一个字段会让全库 contentHash 一起变

```
73200 contentHash before e57b937c...  after ac2fee23...  same = false
```

`src/core/assets-v1/index.js:71-89` 的 `contentHashOf` **刻意把 `source.sha256` 计入**哈希
（注释：「宁可要求重新冻结锁，也不要让旧锁悄悄核验新定义」）。真正改 `catalog/parts.json` 会让
4609 件的 contentHash 全部失配，必须整库重编译 `assets compile` + 重冻结 47 件计划锁。
这正是任务书禁止的「强行大批迁移无关件」。

### 5.3 计划锁现状

```
examples/60239/60239.build.plan.json 锁内 47 件，含 73200 / 76382
锁内 73200: { revision: 'r1-curated', contentHash: 'a63bf6c0...b01a6' }
```

### 5.4 变更前源 hash 快照（本会话实测）

```
catalog/parts.json                 cb6cfc6cb136d806c7497695436ecf6fc0039e3e236e6bc2b69287e290ffc182
catalog/parts-ldraw.json           a6bbcb803bb42881943af199f6244abaaf44ef97ad0d562f9615b256fe3a34e3
catalog/assets-v1/index.json       a76e41a0e9e44c6fe0f0e2f9819d0bf5b6d04504fe44c0f94ecb7fabe154cb0f
catalog/ldraw/manifest.json        ba87d42fe6955bccc6a8064667950c44ff6d2d3df0f33604134583df521c2956
```

**本轮结束时这四个文件逐字节未变**（`git status` 里 `catalog/parts.json` 的 M 是前序会话遗留，
不是本会话引入；本会话未写入任何 catalog 文件）。

### 5.5 迁移路径（留给下一轮，不本轮执行）

若后续要正式迁移，建议严格按既有规则走（工具已存在）：

1. `node tools/catalog-migration-shadow.mjs`（默认 dry-run，S1 影子 + S4 取证预演）
2. 逐件确认 `revision` 属于 `tools/catalog-migration-lib.mjs:70-73` 的 `REVISION_RECLASS_ALLOWED`
   清单（`73200`/`76382` 已在其中）
3. `runFormalMigration()`（`tools/catalog-migration-lib.mjs:340`）：全量备份 → 改 → 重编译 →
   `refreezeLocks()` 只回填 `contentHash`/`revision` 两个路径 → verifyStore
4. 同步更新 `examples/60239.brick.json` / `60239.fixed.brick.json` 的人仔 `at`
   （旧 `[14,6,1]` → `[14,4,1]`；`p162..p164` 同步 −2 片）与 `test/p18-60239-full.test.mjs` 的断言

本轮**不做**第 3、4 步，因为它们会同时触碰冻结模型、冻结测试与 47 件计划锁，
超出「不强行大批迁移无关件」的范围。

---

## 6. 本会话实跑命令与结果（全部可复现）

```
node --check scripts/gen-60239-manual-v2.mjs                          → 0
node --check src/core/minifig-dat-calibration.js                      → 0
node --test test/60239-assembly-readiness.test.mjs                    → 11 pass / 0 fail
node --test test/60239-manual-generator.test.mjs                      → 17 pass / 0 fail
node --test test/60239-single-pass.test.mjs                           → 36 pass / 0 fail
node --test test/builder.test.mjs test/interface-contract.test.mjs \
            test/assembly-interface-pose.test.mjs                     → 62 pass / 0 fail
node --test test/p16c-cabin-minifig.test.mjs test/minifig-pose.test.mjs → 31 pass / 0 fail
node --test test/export-pose-coherence.test.mjs                       → 23 pass / 0 fail
node --test test/physics-audit.test.mjs test/rest-support.test.mjs    → 50 pass / 0 fail
```

局部切片（探针脚本在 `.tmpwork/`，非仓库产物）：

```
node .tmpwork/probe-60239-slice.mjs 8   → parts 14 / placed 14 / failed 0 / 0 error / 0 warning
node .tmpwork/probe-60239-slice.mjs 13  → parts 21 / placed 21 / failed 0 / 0 error / 0 warning
```

**未运行（按要求留给主脚本）**：全量 `node --test`、`tools/60239-single-pass-preflight.mjs`、
任何完整 60239 生成器（`generateModel()` 全链 / CLI 入口）、`world.run`、render / viewer /
booklet / export-ldraw 真实模型导出、`brickkit diff`、`catalog-verify`。

---

## 7. 仍存在的阻塞（如实保留，不凑绿）

1. **人仔装不进座舱（真实几何冲突，非摆位问题）**。量测见 §3：舱内最高立柱 12.13 片 < 帽顶 12.465 片；
   躯干 3 格边放不进 2 格净宽。穷举 4576 个摆位零穿模解为 0。
   要解开必须改**模型布局**（例如把 `73081`/`2432` 移出座舱地板、或删/换一根 `3666` 横梁），
   而这两处都有页面证据（p8 Step5、p14 Step13），不能由本会话单方面改动。
   **需要主脚本决定：是否允许调整座舱内饰布局**。
2. **目录 `minifig.pegs/sockets` 仍是旧约定**（`73200 ly=6`、`76382 ly=0`）。
   本轮只在生成器进程内校准，未迁移目录（§5 给了完整迁移路径与证据）。
   任何**不经过生成器**的路径（如直接读 `examples/60239*.brick.json`）仍会看到 1.86 片缝隙。
3. **`76382` 的碰撞盒把壳裙空腔填实**（`boxes` 最底盒 `y0=0`，真实壳底 0.86）。
   这使盒级检测对 `hips↔torso` 报 1.0 片重叠（`test/60239-assembly-readiness.test.mjs` AR-7 已钉住）。
   盒是保守代理，方向安全（只多报不漏报），但会在 `validate` 里表现为「人仔自己撞自己」。
   修正需要改 `def.boxes` —— 同样属于目录迁移，本轮不做。
4. **`placeMinifig` 仍未产出正例**：`minifigInCabin()` 会在真实座舱上返回
   `minifig-outside-cabin` / `minifig-through-roof`。这是如实失败，不是回归。
5. **`node cli/brickkit.mjs render` 在本环境报 `report is not defined`**（不是本轮引入：
   `examples/cottage.brick.json` 与 `examples/60239.brick.json` 同样复现）。
   因此本轮**无法**提供渲染截图证据，只提供数值几何证据。本轮未修改 render 代码（不在负责范围）。
6. **`docs/60239-single-pass-integration.md` §1.5 的表格**现在有两行结论已过期
   （第 6 行「30414 扣 chassis z0..1 低台」与 §4 阻塞 2「sideWall2 无解」）。
   按「历史证据不删改」的纪律，本文件不覆盖它，只在此声明以本文件 §1 为准。

---

## 8. 交接清单（按文件）

| 文件 | 状态 | 说明 |
|---|---|---|
| `src/core/minifig-dat-calibration.js` | **新增** | 官方 DAT 量测 + 校准 + 链偏移（纯函数，不写盘） |
| `scripts/gen-60239-manual-v2.mjs` | 修改 | 30414/3002 契约纠正；接入校准；`COMPONENT.offset` 改为推导 |
| `test/60239-assembly-readiness.test.mjs` | **新增** | 11 条：侧围方向/父接口、13 步切片、DAT 量测、校准正反例、座舱穷举 |
| `test/60239-manual-generator.test.mjs` | 修改 1 条断言 | GM-8 的「至少一条多级尝试」前提因修复失效，改为对全部 trace 校验结构 + 要求存在「第一档就落位」 |
| `catalog/**` | **未改动** | 见 §5；变更前源 hash 已记录 |
| `examples/60239*.brick.json` | **未改动** | 冻结证据模型 |
| `out/60239-single-pass-v2/` | **未触碰** | reservation / 唯一尝试未消耗 |
| `dist/`、`tools/60239-single-pass-preflight.mjs`、benchmark | **未触碰** | 由另一人负责 |

### 8.1 给主脚本的三个待决事项

1. **是否允许调整座舱内饰布局**（`73081` / `2432` / 一根 `3666`），以便人仔能装进去？
   不允许则人仔永远只能作为车外配件，`minifigInsertion` blocker 无法消除。
2. **是否授权目录迁移**（`73200.minifig.pegs` 6→5、`76382.minifig.sockets` 0→1）？
   授权后建议按 §5.5 的四步走，并同步更新冻结模型与 `p18` 断言。
3. **`76382` 碰撞盒是否补壳裙空腔**（`boxes[3]` 的 `y0` 由 0 → 0.86）？
   这会让 `hips↔torso` 的盒级重叠从 1.0 片降到 0，但属于目录迁移的一部分，
   必须与第 2 项一起做，不能单独改（否则 assemble 与 collide 两套口径不一致）。
