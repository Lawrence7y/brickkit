# 60239 逐步核对（官方说明书 p5 起 → Step 22）

**核对对象**：`examples/60239.manual-constraints.v2.json`（45 步）、官方 `assets/instructions-lego/60239_book1.pdf`、生成器 `scripts/gen-60239-manual-v2.mjs`。

**本次任务**：从空 builder 复现早期步骤，输出逐步「实际 / 期望」父件与接口，结合可用的局部图像找**最早尚未解决的步骤**，验证错误状态不污染后续步骤，并记录可复核结论。

**本文件的纪律**：只写本会话**实际运行过**的命令与**实际读到**的数值。凡是「只过了结构校验、没有做过图像判读」的步骤，在第 2 节逐条标注为 `结构`，不写成「视觉已核对」。本会话没有打开过的页（如 p19），第 2 节直接写「本会话未判读」。

---

## 0. 结论先行

| 项目 | 结论 | 依据级别 |
|---|---|---|
| 证据输入完整性 | PDF `sha256=35e59021…87436` 与 constraints 一致；36 张页 PNG 对 `pageHashes` **0 处不符** | 本会话实测 |
| Step 1–2 | 与官方图一致（底盘 + 两条深蓝 1×4 板落在 x index 4..7 / z index 0 与 5） | 本会话图像实测（复标定后残差 2.89 px） |
| **Step 3** | **最早尚未解决的实质偏差**：官方 p7 两块板的板心距 **9.95–11.66 格**，模型只有 **1.58 格**（两块板相邻）；p10（Step 8 状态）量级复核 **11–13 格**，两页互证「分居两端」。constraints 原文也写「分别落在底盘**两对角**位置」 | 本会话图像实测（两页互证）+ 文档原文 |
| Step 4 | 相对关系对（红砖压在红板上、侧凸点朝外），绝对位置随 Step 3 | 本会话图像判读（只判相对关系） |
| Step 6 | 关系一致（灰四侧凸点砖在车头端、沙色砖紧随其后）；**绝对格位未标定** | 本会话图像判读（只判关系） |
| Step 7 | 关系一致（两条蓝色 6×2 倒斜在车身两侧、长轴沿车长） | 本会话图像判读（只判关系） |
| **Step 8** | **未解决**：`axleFront` y0=−1.5、`axleRear` y0=+0.5，**差 2 片 = 0.8 格**，且 `axleFront` 实体整体在**地面以下**（y −1.5..1.5）。印刷图是否等高＝**UNKNOWN**（等轴测不可分离，见 §3.5） | `partBoxes` 实测 |
| Steps 5, 9–13, 15 | **只有结构校验，未做图像判读** | 结构 |
| **Step 14** | **未解决且父件结构性不足**：全模型只有 **4 个侧凸点座面**（前端 `snotBrick` ×2、后端 `redKnob` ×2），穷举**不存在** 4 个互不穿模的座面；第 4 个轮拱必然失败 | 本会话穷举实测 + 官方 p15 图像判读（四角各一） |
| **Step 17** | **未解决，且独立于 Step 14**：`rearLift2` 在 `chassis` 上 `collision: 320`、0 候选 | 结构（独立切片复现） |
| Step 16, 18–20 | **不是独立错误**：父件 `rearBumper` 从未落位，故报 `contract-error`（级联） | 结构（trace 逐条） |
| **Step 22** | **未解决**：`cowl` 落到 `[0,5.5,−2]`，bbox **z −2..4**（底盘 z 0..6）出界 2 格、x 只占 0..4（6 格件只有 4 格）；页面**本会话未判读** | 结构（`partBoxes`） |

> **最早尚未解决的步骤 = Step 3。** 它有两条彼此独立的证据：constraints 原文写「两对角」，以及本会话对 p7 的像素测量（板心距 9.95–11.66 格 vs 模型 1.58 格）。两者都指向「两块板不该相邻」。

---

## 1. 证据输入与所用命令

| 项 | 命令 | 本会话结果 |
|---|---|---|
| PDF 完整性 | `node -e "…crypto…sha256(assets/instructions-lego/60239_book1.pdf)"` | `35e59021f29942d9d19c3ac62a28a8915d35506ffbe546f89ace710c6a887436`＝constraints `provenance.pdf.sha256` |
| 逐页 PNG | 同上脚本遍历 `out/manual-pages/60239/page-*.png` 对 `constraints.pageHashes` | 36 个 hash，**0 mismatch** |
| 600 dpi 复渲染 | 复用既有 `.tmpwork/stepv/pages600/page-05..19.png`（4677×2953） | 本会话直接读取该目录 |
| 空 builder 逐步复现 | `node scripts/gen-60239-manual-v2.mjs --out … --trace-out … --constraints examples/60239.manual-constraints.v2.json --through-step N` | N=4 / 13 / 17 / 22 / 23 逐次实跑 |
| 静态校验 | `node cli/brickkit.mjs validate … --seam-audit --motion-audit --pretty` | 见各步 |
| 逐步对账表 | `node .tmpwork/stepverify2/emit_table.mjs <trace.json>` | 输出第 2 节表格的原始行 |
| 图像测量 | `python -I .tmpwork/stepverify2/tools/*.py`（见第 3 节） | 见第 3 节 |
| 生成器改造前后对比 | `diff .tmpwork/stepverify2/gen-before.mjs scripts/gen-60239-manual-v2.mjs` | 仅注释 + `source` 字符串变化，行为逐件一致（见第 5 节） |

**生成器 sha**：本会话开始时 `753f3247…8f1d`；结束时 `8967376c…bccc`（**只改了注释与一处 `source` 文案**，装配行为未变，见第 5 节）。constraints sha 全程 `c20340b1…47a0b`，未改动。

---

## 2. 逐步「期望 / 实际」对账（Step 1 → 22）

列含义：
- `constraints`＝`examples/60239.manual-constraints.v2.json` 里该步对该件的 `attaches` 原文；
- `期望`＝生成器该件**胜出档契约**（父件 / 接口 kind / 最小扣合数 / region / rot）；
- `实际`＝builder 当前实例里的 id / at / rot / up / 父件 / 按点名父件复算的扣合数；
- `判读`＝本会话对该步做过的**唯一**一种核对，`结构` 表示**没有**做图像判读。

| 步 | 件 | 状态 | constraints | 期望（契约） | 实际 | 判读 |
|---|---|---|---|---|---|---|
| 1 | 28324 c15 | placed | —（图例 1×） | 显式 `at [0,0,0]` | `chassis@[0,0,0]` | 图像（标定基准，24 颗顶凸点残差 2.89 px） |
| 2 | 3710 c272 | placed | `3710←28324 stud-on-top` | chassis / top / 4 / x4..8 z0..1 | `railLow@[4,1.5,0]` eng=4 | 图像（足迹落在 x index 4..7、z index 0） |
| 2 | 3710 c272 | placed | 同上 | chassis / top / 4 / x4..8 z5..6 | `railHigh@[4,1.5,5]` eng=4 | 图像（z index 5） |
| **3** | 3021 c4 | placed | `3021←28324 stud-on-top` | chassis / top / 6 / x9..12 z2..4 | `redDeck@[9,2.5,2]` eng=6 | 图像（3 格长边 360.1 px → 120.0 px/格） |
| **3** | 3023b c272 | placed | `3023b←28324 stud-on-top` | chassis / top / 2 / x8..9 z2..4 | `bluePlate@[8,2.5,2] rot90` eng=2 | **图像实测否证：应相距 9.95–11.66 格，实际 1.58 格** |
| 4 | 52107 c4 | placed | `52107←28324 stud-on-top`（页面为压在红板上） | redDeck / top / 2 | `redKnob@[9,3.5,2]` eng=2 | 图像（相对关系）；绝对位置随 Step 3 |
| 5 | 73081 c14 | placed | `73081←28324 stud-on-top` | chassis / top / 2 / x4..5.5 | `steering@[4,0.5,2] rot90` | 结构 |
| 5 | 2432 c14 | placed | `2432←73081 side-or-stud`（UNKNOWN） | chassis / top / 2 / x6..8 | `steerGuard@[6,0.5,2]` | 结构（已知目录缺口，见 §6） |
| 6 | 3002 c19 | placed | `3002←28324 stud-on-top` | chassis / top / 6 / x1..4 | `sandBrick@[1,2.5,2]` eng=6 | 图像（关系）；绝对格位未标定 |
| 6 | 30414 c71 | placed | `30414←28324 stud-on-top` | chassis / top / 2 / x0..1 z1..5 rot270 | `snotBrick@[0,2.5,1] rot270` eng=2 | 图像（关系：在车头端、侧凸点朝外） |
| 7 | 22889 c1 ×2 | placed | `22889←28324 stud-on-top` | chassis / top / 4 / x2..10 | `sideWall1@[3,2.5,4]`、`sideWall2@[3,2.5,0]` rot90 | 图像（关系：两侧各一、长轴沿车长） |
| **8** | 18892 c0 | placed | `18892←28324 cutout-over-boss`（FACT） | chassis / **under** / top+antistud / **2** / x0..3 | `axleFront@[0,−1.5,0] rot90` eng=2，**y0=−1.5** | 结构（`partBoxes`）；**印刷图不判**，见 §3.5 |
| **8** | 18892 c0 | placed | 同上 | chassis / under / **2** / x9..12 | `axleRear@[10,0.5,1] rot90` eng=4，**y0=+0.5** | 同上 |
| 9 | 3021 c4 | placed | `3021←52107 stud-on-top` | redKnob / top / 2 | `redDeck2@[9,6.5,0] rot90` | 结构（位置继承 Step 3） |
| 10 | 15207 c72 ×2 | placed | `15207←22889 stud-on-top` | sideWall1/2 / top / 4 | `wallTop1@[4,3.5,4]`、`wallTop2@[4,3.5,0]` | 结构 |
| 11 | 3010 c1 | placed | `3010←22889 side` | sideWall1 / **top** / 4（目录无侧凸点 → 退让） | `police1@[4,3.5,5]` eng=4 | 结构（退让已如实标注） |
| 12 | 3010 c1 | placed | `3010←22889 side` | sideWall2 / top / 4 | `police2@[4,3.5,1]` eng=4 | 结构 |
| 13 | 3666 c1 ×2 | placed | `3666←3010 stud-on-top` | police1/2 / top / 4 | `roofRail1@[2,6.5,5]`、`roofRail2@[2,6.5,1]` | 结构 |
| **14** | 50745 c15 | placed ×3 / **failed ×1** | `50745←30414 side-stud`（FACT） | snotBrick / side / 2 | `arch1@[0.8,3,0]`、`arch2@[0.8,0.5,2]`（snotBrick，tier0）；`arch3@[8,4,2.2]`（redKnob，**tier1 降档**）；`arch4` **0 候选** | 图像（四角各一）+ 穷举 |
| 15 | 85984 c72 | placed | `85984←28324 stud-on-top` | chassis / top / 2 | `dash@[5,0.5,2] rot90` | 结构 |
| — | 3023b c15 ×2 | placed ×1 / **failed ×1** | （Step 17 图例，constraints 未给 attaches） | chassis / top / 2 / x3..9 z4..6 | `rearLift1@[6,0.5,3]`（tier1，region 被削）；`rearLift2` **collision 320** | 结构 |
| 16 | 87609 c15 | **failed** | `87609←28324 stud-on-top` | rearLift1+rearLift2 / top / 4 | — | 结构（**父件 `rearLift2` 不存在** → 级联） |
| 18 | 54200 c36 ×2 | **failed** | `54200←3023b side` | rearBumper / top / 1 | — | 结构（**父件 `rearBumper` 不存在** → 级联） |
| 19 | 85984 c15 ×2, 35480 c71 | **failed** | `35480←3023b-or-85984` | rearBumper / top / 2 | — | 结构（同上 → 级联） |
| 20 | 2431 c15 | **failed** | `2431←3666 side-face` | rearBumper / side / 4 | — | 结构（同上 → 级联） |
| **22** | 32059 c1 | placed（tier1） | `32059←22889 stud-on-top` | chassis / top / 8 | `cowl@[0,5.5,−2] rot90` on `sandBrick` eng=6 | 结构（bbox 出界）；**页面本会话未判读** |

**关键读法**：`validate` 报 `ok: true` 只证明**已放进模型的件互不穿模**。上面 4 个 `failed` 里，`arch4` / `rearLift2` 根本没进模型，而 16/18/19/20 四步的件也都没进模型 —— 因此 `ok: true` 对「这一步是否完成」不提供任何保证。

本会话实跑的两条 validate 命令与结果：

```bash
node cli/brickkit.mjs validate .tmpwork/stepverify2/final3.brick.json --seam-audit --motion-audit --pretty
# → {ok:true, errors:[], warnings:[], stats.parts:27, steps:17}

node cli/brickkit.mjs validate .tmpwork/stepverify2/base45.brick.json --seam-audit --motion-audit --pretty
# → {ok:true, errors:0, warnings:1, parts:43}；唯一 warning 是 coneBase1/coneBase2 的 seam-disconnected
```

两份模型都 `ok:true`：前者（1–22 步）有 **9 条 failed trace**，后者（全 45 步）有 **44 条 failed trace**。**`ok:true` 与「说明书这一步做完了」是两件事。**

---

## 3. 图像判读：方法与它的自校验

### 3.1 为什么要先自校验

跨页**不能**假定同一套像素基向量：逐页对比发现 p7 / p9 面板的等轴测方位与 p6 不同（同一件在不同页的投影方向不同）。本会话因此**只在能自校验的页上给绝对格位**，其余页只给「相对关系」或「距离」这类不依赖方位的量。

### 3.2 p6 上的标定与自校验（唯一给绝对格位的页）

命令：

```bash
python -I .tmpwork/stepverify2/tools/measure.py      # 环形凸点检测 + 全页仿射（8 种二面体朝向 + 平移投票）
python -I .tmpwork/stepverify2/tools/measure_sim.py  # 同上，改成 相似变换（尺度+平移）
```

- 检测到 **41** 个凸点环；用 28324 的 **24 颗 ly=2.5 片顶凸点**拟合，得
  `A = [[110.09,−44.40],[77.20,63.44]]`、`t=(1544.77,1946.59)`，
  **中位残差 2.89 px、最大 6.02 px**（1 格 ≈ 110–120 px，即误差 < 0.03 格）。
- 反解这 24 颗凸点，落点与 `catalog/parts.json` 的 `studCells`（ly=2.5 档）**逐一吻合**，占用集合为
  `[0,2][0,3][1,2][1,3][2,2][2,3][3,2][3,3][4,1][4,4][5,1][5,4][6,1][6,4][7,1][7,4][8,2][8,3][9,2][9,3][10,2][10,3][11,2][11,3]`
  —— 正是底盘翼板 + 前后唇外段。**标定与件号口径双向自检通过。**
- 由此得到的基向量（px / 格）：
  `+x → (110.09, −44.40)`，`|E_x| = 118.79`；`+z → (77.20, 63.44)`，`|E_z| = 99.93`。

### 3.3 Step 2 的绝对格位（图像实测）

```bash
python -I .tmpwork/stepverify2/tools/measure_sim.py .tmpwork/stepv/pages600/page-06.png p06sim .tmpwork/stepverify2 - red,navy
```

把深蓝掩膜按标定格子投影求覆盖率，`solid_cells = [[4,0],[4,5],[4,6],[5,0],[5,5],[5,6],[6,0],[6,5],[6,6],[7,0],[7,5],[7,6]]`
（`[i,k]` 为格 index；`k=6` 是 1 格宽板件的**竖直侧面**被计入，不是第二格）。

→ 两块板落在 **x index 4..7（= 物理 x 4..8）、z index 0 与 5**，与生成器 `railLow@[4,1.5,0]` / `railHigh@[4,1.5,5]` **一致**。这是本次唯一能给出绝对格位且与实现吻合的步骤。

### 3.4 Step 3 偏差：为什么只报「距离」，不报格位

```bash
python -I .tmpwork/stepverify2/tools/plateoffset.py .tmpwork/stepv/pages600/page-07.png p7_cross .tmpwork/stepverify2 "60,900,2300,2900"
```

同一页两块板都在同一水平面，所以**板心位移**是纯平面内矢量，与两板各自高度无关。用红板自身已知尺寸（2×3 → 3 格 × 2 格）反解尺度：

```
红板长边 360.1 px / 3 格 = 120.0 px/格
红板短边 204.8 px / 2 格 = 102.4 px/格
红板 blob 心  = (1737.8, 1663.2)
深蓝 1×2 板心 = ( 630.5, 2110.0)   ← 该 blob 边长 128×220 px，即 1 格 × 2 格
板心距 |d| = 1194.0 px
⇒ 按 120.0 px/格 = 9.95 格；按 102.4 px/格 = 11.66 格
```

因而 **板心距在 9.95–11.66 格之间（≈10 格）**。这是不依赖该页相机方位的量（同一平面内两点距离；用 px/格 的两个方向值给出上下界）。

**p10 独立复核（不同页、不同构图）**：p10 是 Step 8 完成态（已含 Step 3 的两块板）。颜色掩膜给出

```
红色件（3 个连通域，union 心）      = (2950, 1531)   bbox x 2634..3112  y 1383..1733
深蓝 1×2 板（area 30080，唯一 ≥2 万且非侧轨的深蓝块） = (1769, 1971)   bbox x 1637..1900
|d| = 1325 px  ⇒ /120.02 = 11.04 格 ；/99.93 = 13.26 格
```

两页（p7 ≈10 格、p10 ≈11–13 格）给出同量级的「分居两端」，且**都远大于**模型的 1.58 格。注意两页的
**具体数值不必相等**：p10 里红色总和还含 Step 4/9 叠上去的红砖与红板（所以用了 union 心而不是单块板心），
所以只把它当**量级复核**，不当第二组精确测量。

**模型侧**：`redDeck` 心 `(10.5, 3.0)`、`bluePlate` 心 `(9.0, 2.5)` → 相距 **1.58 格**。

**为什么不给格位**：本会话试过三种把 p7 像素还原成格位的方法，**全部未收敛**，故不采用：

| 方法 | 结果 | 判定 |
|---|---|---|
| 全页自由仿射（8 二面体 + 平移投票） | 最佳内点 7/38，中位残差 21.97 px | 不可用 |
| 8 二面体 × 固定尺度网格搜索 | 最佳内点 9/38（中位残差同量级） | 不可用 |
| 3D 相机 `screen=[x,y,z,1]·P4`（用底盘三种 ly 的已知凸点） | 最佳 16 内点、中位残差 85.13 px | 不可用 |

原因：p7 面板只露出很少的底盘顶凸点（大部分被两块板与侧围遮住），可用的已知点不足以定解。**因此本文件只主张「两块板相距 ≈10 格」，不主张「深蓝板应在 x0..1」。**

> **对上一版文档的更正**：此前记录的「板心距 5.5 格 / 深蓝板在红板 −x 方向 9.74 格」是**错的** —— 当时误把深蓝 **1×4 侧轨**（大 blob，边长 465 px）当成深蓝 **1×2 板**。按本节的 blob 边长判定（1×2 板 = 128×220 px，1×4 轨 = 91×465 px），正确值是上面的 **≈10 格**。结论方向不变（两板相距远大于模型的 1.58 格），量级已更正。

### 3.5 Step 8 高度：图像只能证否，不能定量

> **先更正上一版文档的两处错判**：
> 1. 此前写「p10 两砖下缘落在同一条水平线上，故同高」——**等轴测下不成立**：屏幕 y 同时取决于 x、z 与高度，两端砖的屏幕 y 本来就该差很多，`「屏幕同高」`既不能证明也不必证否「实体同高」。该论据作废。
> 2. 本轮进一步放大 `.tmpwork/stepverify2/img/p10_leftend_zoom.png` 后发现：近端灰砖上方**压着一块深蓝 1×2 板**（`3023b`）。这块板与「灰砖贴住平台下表面」的设想**不能同时成立**——两者在画面里占据同一竖直位置。这恰好说明 p10 的竖直层次无法靠肉眼拆开。

**因此本文件对 Step 8 只主张模型侧的可计算事实**：

```
axleFront @[0,−1.5,0] rot90 → 盒 x 0..2  y −1.5..1.5  z 0..4 / 3..4 / 0..1
axleRear  @[10,0.5,1] rot90 → 盒 x 10..12 y 0.5..3.5  z 1..5 / 4..5 / 1..2
⇒ y0 差 = 0.5 − (−1.5) = 2 片 = 0.8 格；axleFront 实体低到 y=−1.5（地面以下）
```

`axleFront` 的实体整体落在**地面 y=0 以下**，这一条不需要图像也能判定为错（车不能陷进地面）。至于「印刷图里两轴是否严格等高」，则与 `constraints.focusChecks[axleHeight]` 原有的结论一致：**UNKNOWN**（说明书全为等轴测，无正投影侧视图/底视图，轴心高度与进深在画面上不可分离）。

### 3.6 Step 14 父件容量：穷举证明不足（不靠猜测）

```bash
node .tmpwork/stepverify2/probe_arch3.mjs   # 对模型里每一个已放置件枚举 50745 的 side 座面
node .tmpwork/stepverify2/probe_arch4.mjs   # 对去重后的座面做 4 件互不穿模的回溯搜索
```

结果：

```
parent redKnob    arch candidates: 2  [[8,4,2.2],[8,4,2.8]]
parent snotBrick  arch candidates: 6  [[0.8,0.5,0],[0.8,3,0],[0.8,0.5,1],[0.8,3,1],[0.8,0.5,2],[0.8,3,2]]
其余已放置件：0 个 side 座面
去重后 distinct seats = 4
  snotBrick [0.8,3,0]    rot 90  up −x
  snotBrick [0.8,0.5,0]  rot 270 up −x
  redKnob   [8,4,2.8]    rot 0   up −z
  redKnob   [8,4,2.2]    rot 180 up +z
4 件互不穿模 + 不与既有零件穿模的回溯搜索：SOLUTION = NONE
```

即：**全模型只有 4 个侧凸点座面，且它们全部分布在车头端（x≈0）与车尾端（x≈8..10），不存在「四角各一」的可行解**。这与官方 p15 图（四个轮拱分别罩住四个车轮，位于车身**四角**）直接矛盾。

**这一条是「父件集合结构性不足」，不是「参数没调好」**：即便把 4 个座面全部用上，构型也不是四角；而 4 个座面里还挑不出互不穿模的 4 件。

### 3.7 Step 22 出界：bbox 对比

```
cowl 32059 @[0,5.5,−2] rot90 → bbox x 0..4  y 5.5..6.5  z −2..4
底盘 28324  bbox            → x 0..12 y 0..2.5   z 0..6
```

z 从 −2 起 → **2 格悬在车身外**（车外空中）；x 只有 4 格而件是 6 格长 → **2 格不足**；y 5.5 已高过侧围顶面。**页面 p19 本会话未判读**，此处不主张「印刷图如何画」，只主张「当前落位的实体盒出界」。

---

## 4. 错误状态的传播（本轮专门验证）

### 4.1 门控模式：按印刷步停在首次失败

```bash
node scripts/gen-60239-manual-v2.mjs … --stop-at-first-failed-step
node scripts/gen-60239-manual-v2.mjs … --stop-at-first-failed-step --atomic-steps
```

| 模式 | `gate` | 模型件数 | 实际请求过的步 |
|---|---|---|---|
| `--stop-at-first-failed-step` | `stopped:true, stopStep:14, failedParts:[轮拱 4 / no-valid-interface]` | 24 | 1..14 |
| 加 `--atomic-steps` | 同上，且 `rolledBack:{removed:[arch1,arch2,arch3], keptParts:21}` | 21 | 1..14 |

两种模式都**只请求到 Step 14 为止**，停点之后（15、16、17…）**一次都没有请求**。原子模式把停点那一步已建成的 3 个轮拱整步移除，使模型恰好停在「上一个完全成功的印刷步」= Step 13。**门控成立。**

### 4.2 非门控（默认）模式：级联失败确实会污染后续

默认模式不中断，所以 S14/S17 的失败会以「父件不存在」的形式继续向下传播。逐条 trace 判定：

| 步 | 件 | 失败码 | 是否独立 |
|---|---|---|---|
| 14 | 轮拱 4 | `no-valid-interface`（0 候选） | **独立**（§3.6） |
| 17 | 后杠垫块 2 | `no-valid-interface`（collision 320，0 候选） | **独立**（见下） |
| 16 | 87609 | `contract-error`：父件 `rearLift2` 还没 add 过 | **级联**（S17） |
| 18 ×2 | 54200 | `contract-error`：父件 `rearBumper` 还没 add 过 | **级联**（S16） |
| 19 ×3 | 85984 ×2, 35480 | 同上 | **级联** |
| 20 | 2431 | 同上 | **级联** |

**Step 17 的独立性已单独复现**：`--through-step 17` 切片（不经过 18–20）里 `rearLift2` 仍然 0 候选：

```bash
node scripts/gen-60239-manual-v2.mjs … --through-step 17
# summary {placements:29, failed:3, parts:26, steps:16, validateOk:true}
# S17 后杠垫块 1 placed [6,0.5,3] / 后杠垫块 2 failed (tier0 collision 320, tier1 collision 320)
```

即 `chassis` 顶面在 `z 4..6` 那一条带已经被 `sideWall1`（x3..9, z4..6）占住，第二块 3023b 无处可放 —— 这是**接缝/座面冲突**，与 S14 无关。

### 4.3 1–13 是干净的

```bash
node scripts/gen-60239-manual-v2.mjs … --through-step 13
# summary {placements:21, failed:0, parts:21, steps:13, validateOk:true}
```

**1–13 步 0 失败**，21 件全部落位、`validate ok:true`。所以「最早尚未解决的步骤」严格落在 **Step 3（位置偏差，不触发失败）** 与 **Step 8（高度偏差，不触发失败）** 这两处——它们都不产生 failed 条目，只能靠图像判读发现；而**第一个会真正抛失败的步是 Step 14**。

---

## 5. 本轮对生成器的改动（只有注释，行为未变）

```bash
sha256(scripts/gen-60239-manual-v2.mjs) 起始 = 753f3247…8f1d
sha256(scripts/gen-60239-manual-v2.mjs) 结束 = 8967376c…bccc
diff .tmpwork/stepverify2/gen-before.mjs scripts/gen-60239-manual-v2.mjs   # 仅注释 + 一条 source 文案
```

改动内容（全部是注释 / 文案，装配参数一个都没动）：
1. **Step 3 注释块**：把「深蓝板在 x8 肩台」这条**无证据**的断言改写为「官方 p7 实测板心距 9.95–11.66 格、模型 1.58 格，格位未定」，并把这一处标为「已知未解决偏差」。
2. **Step 8 注释块**：写明两砖高度差 2 片（0.8 格）、`axleFront` 实体在 y<0、端点平台只有 2×2=4 个底孔、以及「提高到 4 会因 Step 6 两件占位而 0 候选」的实测重叠清单；同时**删除**上一版注释里「p10 两砖下缘同一条水平线」这条在等轴测下不成立的论据。
3. `bluePlate` 的 `source` 文案从「在 x8 肩台」改成「在车身另一端……格位未定」。

**「只剩注释」的证明**（把注释行滤掉后逐行 diff，仅 2 处 `source` 文案）：

```bash
diff <(grep -v '^ *//' .tmpwork/stepverify2/gen-before.mjs | grep -v '^ *$') \
     <(grep -v '^ *//' scripts/gen-60239-manual-v2.mjs   | grep -v '^ *$')
# 709c709 / 727c727 两处 source 文案改写（共 4 行 <、>，即 2 组替换）
# 除此以外无差异：region / minEngaged / parent / rot / bounds 全部未动
```

**行为一致性验证**：

```bash
node scripts/gen-60239-manual-v2.mjs … --through-step 22     # 改动后
# 与改动前 trace 逐件比对：behaviour identical to baseline: true  (0 diffs)
# summary {placements:36, failed:9, parts:27, steps:17, validateOk:true, reconciliationOk:true}
```

**没有把任何一处「提高门槛让某件失败」当作修复**。候选修法（见下）在临时副本上跑通后**没有**落到仓库生成器里，因为它们的正确性依赖尚未判定的 Step 6 座面。

### 5.1 已验证但**未采用**的候选修复链（供下一轮决策）

在临时副本 `.tmpwork/stepverify2/gen-variantA.mjs`（**不在仓库路径**）上，同时做三处改动：

1. `3023b` region → `x 0..3`；
2. `30414` 父件 → `bluePlate`（灰砖坐到深蓝板上，整体抬 1 片）；
3. 两块 `18892` 的 `minEngaged` → `4`（吃满端点平台的 2×2 底孔）。

实测结果：

```
逐件：railLow[4,1.5,0] railHigh[4,1.5,5] redDeck[9,2.5,2] bluePlate[0,2.5,2] redKnob[9,3.5,2]
      sandBrick[1,2.5,2] snotBrick[0,3.5,0] axleFront[0,0.5,1] eng4  axleRear[10,0.5,1] eng4
validate {ok:true, errors:0, warnings:0}
整车 45 步：placements 87, failed 51, parts 36, steps 20
  相对基线（placements 87, failed 44, parts 43, steps 23）：
  GAINED 17|后杠垫块 2、28|1×8 车顶边板 1、45|rimR8/tyreR8/rimR9/tyreR9、50|coneBase1/2、51|cone1/2
  LOST   22|蓝色 4×6 26° 斜板
```

**为什么没有采用**：这条链的关键一步是「30414 坐在 3023b 上」。本会话**没有**拿到能唯一判定该事的图像证据（p9 面板的相机方位同样与 p6 不同，rail-anchored 拟合给出 `cell-centre [13.11,−11.51]` 这类明显越界的值，说明该页标定不可信）。由于它同时会**丢掉 Step 22**，属于「改一处、坏一处」，按任务书要求停在最早错误、不靠扩大候选范围去凑，故只作为**已验证候选**记录。

---

## 6. 未做项与推断边界（如实列出）

| 项 | 状态 |
|---|---|
| Step 5、9–13、15 | **只做结构校验，未做图像判读**。不得视为「视觉已核对」。 |
| Step 22（p19） | 页面**本会话未打开**。结论只来自 `partBoxes` bbox 对比，不含印刷图判读。 |
| Step 16、18–21 | 未判读；其失败已证明是级联（父件不存在），不是独立缺陷。 |
| Step 23–45 | 未逐步核对（超出本次范围）。仅做过一次整车运行取对照数字。 |
| Step 3 的**具体格位** | **UNKNOWN**。只主张「相距 ≈10 格」，不主张「应在 x0..1」。p7 面板的三种标定方法均未收敛（§3.4）。 |
| Step 6 灰砖的真实座面 | **UNKNOWN**。p9 面板标定不可信（§5.1）。这一条卡住 Step 3 与 Step 8 的修复方向。 |
| Step 8 轴心高度 / 两轴是否共面 | **UNKNOWN**。等轴测无正投影侧视图与底视图，轴心高度与进深在画面上不可分离（与 `constraints.focusChecks[axleHeight]` 结论一致）。可判的只有「`axleFront` 实体整体在 y<0」。 |
| 轮拱 50745 的确切挂点 | **UNKNOWN**（页面未画接口细节）。已证明的是「当前可用座面不足以支撑四角各一」。 |
| 前后轴共面 / 接地 | 未做接地求解复核（`wheelGroundFindings` 未在本次单独跑）。 |
| 「车头是哪一端」 | 未定。全文用 `+x` 端 / 车身两端表述。 |

---

## 7. 复现清单

```bash
# 1) 证据完整性
node -e "…crypto…"   # PDF sha 应为 35e59021…87436；36 张 page-*.png 对 pageHashes 0 mismatch

# 2) 空 builder 逐步复现（0 失败区间）
node scripts/gen-60239-manual-v2.mjs --out .tmpwork/stepverify2/t13.brick.json \
  --trace-out .tmpwork/stepverify2/t13.trace.json \
  --constraints examples/60239.manual-constraints.v2.json --through-step 13
# summary {placements:21, failed:0, parts:21, steps:13, validateOk:true}

node scripts/gen-60239-manual-v2.mjs --out .tmpwork/stepverify2/final2.brick.json \
  --trace-out .tmpwork/stepverify2/final2.trace.json \
  --constraints examples/60239.manual-constraints.v2.json --through-step 22
node .tmpwork/stepverify2/emit_table.mjs .tmpwork/stepverify2/final2.trace.json   # 第 2 节表格

# 3) 门控与原子回滚
node scripts/gen-60239-manual-v2.mjs --out … --trace-out … --constraints … --stop-at-first-failed-step
node scripts/gen-60239-manual-v2.mjs --out … --trace-out … --constraints … --stop-at-first-failed-step --atomic-steps

# 4) 图像标定与自校验（p6，唯一绝对格位页）
python -I .tmpwork/stepverify2/tools/measure_sim.py \
  .tmpwork/stepv/pages600/page-06.png p06sim .tmpwork/stepverify2 - red,navy
# → 24 颗顶凸点，中位残差 2.89 px；navy solid_cells x index 4..7、z index 0/5

# 5) Step 3 板心距（只给距离，不给格位）
python -I .tmpwork/stepverify2/tools/plateoffset.py \
  .tmpwork/stepv/pages600/page-07.png p7_cross .tmpwork/stepverify2 "60,900,2300,2900"
# → 红板 360.1 px/3 格 = 120.0 px/格；板心距 1194.0 px → 9.95 ~ 11.66 格

# 6) Step 14 座面穷举
node .tmpwork/stepverify2/probe_arch3.mjs   # 座面枚举：仅 snotBrick×2 + redKnob×2
node .tmpwork/stepverify2/probe_arch4.mjs   # 4 件互不穿模搜索：SOLUTION = NONE

# 7) Step 8 重叠定位（把 axleFront 提到「贴平台」的 y 后，前下方被 Step 6 两件占满）
node .tmpwork/stepverify2/probe_axle4.mjs
# target 18892 @[0,0.5,1] extent x 0..2 y 0.5..3.5 z 1..5
# OVERLAP chassis   28324 x 0..12 y 0..2.5  z 0..6      ← 与底盘本体相交（under 装配，见下）
# ok      redDeck   3021  x 9..12 y 2.5..3.5 z 2..4
# ok      bluePlate 3023b x 8..9  y 2.5..3.5 z 2..4
# OVERLAP sandBrick 3002  x 1..4  y 2.5..5.5 z 2..4
# OVERLAP snotBrick 30414 x 0..1  y 2.5..5.5 z 1..5
# 注：与本脚本同一次输出里 chassis 也标 OVERLAP，那是 under 装配（砖底孔套底盘凸台）的
# 盒级近似，不代表非法——但 sandBrick/snotBrick 的 OVERLAP 是实体相交，是真实阻碍。

# 8) 生成器改动是否只碰注释
diff .tmpwork/stepverify2/gen-before.mjs scripts/gen-60239-manual-v2.mjs
```

---

## 8. 局部可视化产物（实际路径）

| 文件 | 内容 |
|---|---|
| `.tmpwork/stepverify2/p06sim_annot.png` | p6 标定叠加：24 个十字（预测格点）+ 41 个绿点（检测凸点）+ 洋红框（色块） |
| `.tmpwork/stepverify2/p06sim.json` | p6 标定数值：`scale 1.0`、`n_top_studs 24`、`medres 2.89` / `maxres 6.02`、`occupied_cells`、`solid_cells` |
| `.tmpwork/stepverify2/p7_cross_plates.png` | p7 Step 3 面板：红板与深蓝 1×2 板的外接四角 + 边长标注（360×205 / 128×220） |
| `.tmpwork/stepverify2/p7_off_plates.png` | 同上另一版标注（含 navy 1×4 轨，用于区分 1×2 板与 1×4 轨这两个 blob） |
| `.tmpwork/stepverify2/p7s3_cells.png` | p7 面板按格投影的覆盖率（该页标定**未收敛**，仅留作反例） |
| `.tmpwork/stepverify2/img/p10_near.png`、`img/p10_far.png`、`img/p10_near_ctx.png`、`img/p10_far_ctx.png`、`img/p10_leftend_zoom.png` | p10 Step 8 近端 / 远端轮轴砖放大。**结论：竖直层次在等轴测下无法靠肉眼拆开**（近端灰砖上方还压着深蓝 1×2 板），这些图只用于排除「屏幕同线」这类误判 |
| `.tmpwork/stepverify2/img/p09_s6_left.png`、`img/p09_leftend.png` | p9 Step 6 左半页：沙色砖 + 灰四侧凸点砖 + 车头端 |
| `.tmpwork/stepverify2/img/p15_quarter.png`、`img/p15_left_zoom.png` | p15 Step 14 全页 / 左半页放大：四个轮拱位于车身四角 |
| `.tmpwork/stepverify2/render-s4.png` | 模型 Step 1–4 渲染（az 35 / el 35），与 p6/p7 并排比对用 |

> 这些文件都在 `.tmpwork/`（已被 `.gitignore` 忽略），**不入库**；按上表路径可直接打开复核。脚本在 `.tmpwork/stepverify2/tools/`（`measure.py` / `measure_sim.py` / `fitlib.py` / `plateoffset.py` / `plates.py` / `quads.py` / `panel_fit.py` / `iso3d.py` / `iso8.py` / `rail_anchor.py` / `p9check.py`），probe 在 `.tmpwork/stepverify2/probe_*.mjs`。

---

## 9. 一句话结论

**Step 1–2 已用官方图 + 标定自校验确认为一致；最早尚未解决的是 Step 3 —— 官方 p7 两块板相距 9.95–11.66 格（p10 量级复核 11–13 格），模型只有 1.58 格（且 constraints 原文就写「两对角」）。** 其后 Step 8（两轴差 0.8 格、前轴实体入地）、Step 14（轮拱座面结构性不足，穷举无解）、Step 17（第二块后杠垫块冲突）、Step 22（斜板出界 2 格）各自独立未解决；Step 16 与 18–20 的失败是父件缺失引起的级联，不是独立缺陷。本轮**没有**为了「看起来修好」而放宽任何门槛，也没有在证据不足时臆改坐标。
