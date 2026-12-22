# Phase 57B/57D/57E — 60249 清扫车底盘步骤 1–9 交叉核验转录

> 目标：在已核验的官方来源（`.tmp/p57-official/6305219.pdf`，本地缓存、不入库不分发）上，独立目视交叉核验
> 底盘转录：步骤图 → 册末元素号（element）→ **LEGO design 号** → 本地目录件号/色号。
> 能定则给 part 并标确定性，推测标 assumed 并列依据，不确定留空不臆造。
> 只做开发参考，不用于盲测/复拼；**取得 PDF 与转录不等于完成模型重建**。
> 严禁读取 57C 模型、生成器或相关答案；源资料与模型独立，未用模型坐标倒推。
>
> **57D 修订要点**：先前「按元素号前缀截断推 design 号」的方法被证伪并全面替换——本套装有
> `4210678→3832`、`4277361→3035`、`4243821→3031`、`6252042→28554` 等前缀与 design 号完全不对应的
> 元素号。57D 改用可追溯的 element→design 映射逐条核实，**7 条「件号留空」全部补齐**。
>
> **57E 颜色更正（重要）**：57D 曾把绿色判为 LDraw 色 **288** 并「排除色 2」，那是把
> **LEGO 颜色名当 LDraw 颜色名**拼接出来的错误结论。官方 `LDConfig.ldr` 的**数字**对照是：
> **LEGO Colour ID 28（LEGO 名 Dark Green）→ LDraw CODE 2（LDraw 名 Green）**，
> 而 LDraw CODE 288（名 Dark_Green）对应的是 **LEGO Colour ID 141（Earth Green）**。
> 现按官方数字映射把 5 条绿件（共 10 件）改回 **色 2**，并撤下所有基于渲染采样的色号排除结论；
> 全部 15 条补 `legoColorId` 字段，逐条与官方数字映射对齐。

## 1. 交付物

| 文件 | 作用 |
|---|---|
| `bench/fixtures/instructions/60249-chassis-6305219.json` | 底盘步骤 1–9 真值夹具（`brickkit-instructions-gt/1`，`scope=partial-steps`）。 |
| `test/phase57-60249-chassis.test.mjs` | 16 项离线测试：格式、来源绑定、步骤映射、字段齐备、误判修正、步骤3 2类4件、件号分级、翻转说明、无 placements、几何一致性、**官方 LDConfig 数字色号映射回归（28→2、141→288，并证明同名拼接会得到相反结论）**、15 条 LEGO Colour ID 逐条对齐、element→design 交叉表、范围 15 条/25 件、**错误件号/错误颜色/近似件负例**、真实 PDF 可选 smoke（缺失 skip）。 |
| `out/phase57/chassis/chassis-6305219-report.json` | 无原图实测报告：来源核对 + element→design→色号交叉表 + 转录摘要 + 尚不能核定项（无本机绝对路径）。 |

临时渲染图与 PDF 只在 `.tmp/p57-official/`、外部资料缓存只在 `.tmp/p57-crossref/`，均不入库、不分发。

## 2. 来源分层（官方 vs 第三方，明确区分）

| 层级 | 来源 | 给出什么 | 不能给出什么 |
|---|---|---|---|
| **官方** | LEGO 官方说明书 PDF `6305219.pdf`（60249 Street Sweeper），册末零件清单页 **p46–p47** | **element 号 + 数量 + 零件图示（形状与颜色）**；步骤页 p5–p16 的零件框与装配图 | 不公开 element↔design 对照表；图纸不印件号 |
| **官方几何** | LDraw 官方零件库（本地镜像 `catalog/ldraw-full`，CC BY 2.0/4.0） | design 号对应的官方几何、名称、尺寸/高度；`31493.dat` 是 `32064c.dat` 的**官方别名** | 不含 element 号 |
| **官方色表** | LDraw 官方配置 `LDConfig.ldr`（`https://library.ldraw.org/library/official/LDConfig.ldr`，UPDATE 2026-12-14，sha256 `95c8ed1b…dc6d`，67,466 字节；本地快照只缓存 `.tmp/p57-crossref/LDConfig.ldr`） | **LEGO Colour ID → LDraw CODE 的数字对照**（`// LEGOID <数字> - <LEGO 名>` 紧邻 `!COLOUR <LDraw 名> CODE <数字>`） | 不含 element 号、不含 design 号 |
| **第三方** | Brickset element 零件页 `brickset.com/parts/<element>` 与套装零件表 `brickset.com/sets/60249-1/Street-Sweeper` | **element→design→颜色** 映射 | 页面本身非 LEGO 官方站点；其套装零件表自述取自 LEGO Customer Services replacement-parts 官方数据，且自述覆盖 89 件中的 88 件（99%） |

**采信规则**：官方 PDF 给 element 号与图示 → 第三方映射给 design 号 → LDraw 官方几何按 design 号核对
外形/尺寸/高度。三者一致才给 `part` 并标 `partCertainty=element-design-match`；
LEGO design 号已确认、但本地目录没有该 design 号时，`part` 取同名同尺寸的 LDraw 等价件并标 `assumed`。
**绝不按颜色单点命中**，也**不再用元素号前缀截断**推 design 号。

## 3. element → design → 目录件号 → 色号（逐条，15 条 / 25 件）

| 步骤 | ref | 数量 | element | LEGO design | 目录 part | 确定性 | LDraw 色号 ← LEGO Colour ID | 依据 |
|---|---|---|---|---|---|---|---|---|
| 1 | s1-black-tech-1x2 | 1 | 3200026 | 32000 | **32000** | element-design-match | 0 ← 26 | LDraw `32000`=Technic Brick 1×2 with Holes `[2,1]h3`；官方 p5 顶 2 凸点+侧 2 孔 |
| 1 | s1-darkgray-plate-2x10 | 1 | 4210678 | 3832 | **3832** | element-design-match | 72 ← 199 | element→design 直接给出 3832（PLATE 2X10）；LDraw `3832` `[10,2]h1`；p5 数出 2×10=20 凸点 |
| 2 | s2-green-plate-1x4 | 2 | 371028 | 3710 | **3710** | element-design-match | **2 ← 28** | LDraw `3710`=Plate 1×4 `[4,1]h1` |
| 2 | s2-yellow-hinge | 1 | 4501232 | 48336 | **48336** | element-design-match | 14 ← 24 | LDraw `48336`=Plate 1×2 with Handle Type 2 `[2,1]h1`；p6 零件框=1×2 板+侧向把手 |
| 2 | s2-red-trans-1x1 | 2 | 6252042 | 28554 | 3024 | **assumed** | 36 ← 41 | design=28554（PLATE 1X1）；**LDraw 无 28554 零件文件**，本地目录只有同名同尺寸 3024 |
| 3 | s3-gray-wedge-2stud | 2 | 4494475 | 47457 | **47457** | element-design-match | 71 ← 194 | LDraw `47457`=Slope Brick Curved 2×2×2/3 Triple with Two Top Studs `[2,2]h2` |
| 3 | s3-tan-plate-1stud | 2 | 6092587 | 15573 | **15573** | element-design-match | 19 ← 5 | LDraw `15573`=Plate 1×2 with 1 Centre Stud（jumper）`[2,1]h1`；p8 零件框=1×2 板+中央单凸点 |
| 4 | s4-red-tile-1x4 | 1 | 243121 | 2431 | **2431** | element-design-match | 4 ← 21 | LDraw `2431`=Tile 1×4 with Groove `[4,1]h1` |
| 5 | s5-green-1x1-brick | 4 | 300528 | 3005 | **3005** | element-design-match | **2 ← 28** | LDraw `3005`=Brick 1×1 `[1,1]h3` |
| 5 | s5-green-4x4-plate | 1 | 4243821 | 3031 | **3031** | element-design-match | **2 ← 28** | LDraw `3031`=Plate 4×4 `[4,4]h1`；同 element 4243821 在 11001 样本也出现，官方数字映射同为 28 → 2，但该样本夹具现记 288（属该样本待单独更正项，本次只披露不改） |
| 5 | s5-green-1x2-axle-hole | 2 | 6206248 | 31493 | 32064 | **assumed** | **2 ← 28** | design=31493（BRICK 1X2 WITH CROSS HOLE）；**LDraw 中 `31493.dat` 是 `32064c.dat` 的官方别名**，本地目录用家族号 32064 `[2,1]h3`；侧面为十字轴孔非侧凸点 |
| 6 | s6-green-plate-4x8 | 1 | 4277361 | 3035 | **3035** | element-design-match | **2 ← 28** | element→design 直接给出 3035（PLATE 4X8）；LDraw `3035` `[8,4]h1`；p13 数出 8×4=32 凸点 |
| 7 | s7-lightgray-wheel-pin | 2 | 4211569 | 6157 | **6157** | element-design-match | 71 ← 194 | LDraw `6157`=Plate 2×2 with 2 Wheel Pins Extended without Wishbones `[3,2]h2`；p14 零件框=2×2 板+两端轮销+顶 2 凸点 |
| 8 | s8-black-1x2-plate | 2 | 302326 | 3023 | **3023** | element-design-match | 0 ← 26 | LDraw `3023`=Plate 1×2 `[2,1]h1` |
| 9 | s9-lightgray-wedge | 1 | 4509915 | 30363 | **30363** | element-design-match | 71 ← 194 | LDraw `30363`=Slope Brick 18° 4×2 `[2,4]h3`；p16 零件框抬起端 2 凸点 |

合计：**13 条 element-design-match + 2 条 assumed + 0 条留空**；15 条期望 / 25 件（与官方零件清单数量逐条一致）。

### 3.1 「前缀截断推 design 号」为什么不可靠（57D 实证）

| element | 首版按前缀猜的 design | 实际 design | 是否吻合 |
|---|---|---|---|
| 4210678 | 42106（目录无此件） | **3832** | ✗ 前缀完全无关 |
| 4277361 | 42773（目录无此件） | **3035** | ✗ |
| 4243821 | 42438（目录无此件） | **3031** | ✗ |
| 6252042 | 62520（Technic 万向节） | **28554** | ✗ 形状不符 |
| 6092587 | 60925（32×32 底板） | **15573** | ✗ 形状不符 |
| 4211569 | 42115（Car Base 4×5） | **6157** | ✗ 形状不符 |
| 4509915 | 4509（Slope 6×6 Double） | **30363** | ✗ 形状不符 |

结论：57B 中「前缀命中但形状不符者留空」的 7 条留空，**不是目录缺件，而是映射方法本身错了**；
其中 5 条的真实 design 号恰好能由 element→design 映射给出，2 条为 LDraw 别名/等价件。
（上表 4243821 一行，57B 曾另借 11001 样本夹具交叉确认 3031，结论正确，但依据同样是间接的；
57D 起统一改为 element→design 直接映射 + LDraw 官方几何复核。）

## 4. 颜色核定（官方数字映射：LEGO Colour ID → LDraw CODE）

**判据（57E 修正后）**：第三方零件页给出每个 element 的 **LEGO Colour ID**（数字）与 LEGO 颜色名；
官方 `LDConfig.ldr` 把这个**数字**映射到 **LDraw CODE**。**一律走数字映射，绝不做同名拼接。**
官方 PDF 渲染图只用于目视核形状，**不再用于判色号或排除色号**。

| LEGO Colour ID | LEGO 名 | LDraw 名 | **LDraw CODE** | VALUE | 本套装用到 |
|---|---|---|---|---|---|
| 26 | Black | Black | **0** | `#1B2A34` | ✔ 3200026 / 302326 |
| 28 | **Dark Green** | **Green** | **2** | `#00852B` | ✔ 371028 / 300528 / 4243821 / 6206248 / 4277361 |
| 24 | Bright Yellow | Yellow | **14** | `#FAC80A` | ✔ 4501232 |
| 41 | Transparent Red | Trans_Red | **36** | `#C91A09` | ✔ 6252042 |
| 194 | Medium Stone Grey | Light_Bluish_Grey | **71** | `#969696` | ✔ 4494475 / 4211569 / 4509915 |
| 5 | Brick Yellow | Tan | **19** | `#D7BA8C` | ✔ 6092587 |
| 21 | Bright Red | Red | **4** | `#B40000` | ✔ 243121 |
| 199 | Dark Stone Grey | Dark_Bluish_Grey | **72** | `#646464` | ✔ 4210678 |
| 141 | **Earth Green** | **Dark_Green** | **288** | `#00451A` | ✘ 本套装未使用 |

### 4.1 名称陷阱（57D 误判的根因）

LEGO 颜色名与 LDraw 颜色名**不同名**，按名拼接会把两者互换：

- LEGO 名 **Dark Green**（LEGOID 28）→ LDraw **CODE 2**，LDraw 名却是 **Green**；
- LDraw 名 **Dark_Green**（CODE 288）对应的 LEGO 名是 **Earth Green**（LEGOID 141）；
- 同类陷阱还有：LEGO **Brick Yellow**(5) → CODE 19（名 Tan）、LEGO **Sand Yellow**(138) → CODE 28（名 Dark_Tan）、
  LEGO **Bright Purple**(221) → CODE 5（名 Dark_Pink）、LEGO **Warm Gold**(297) → CODE 297（名 Pearl_Gold）。

**57D 的错误**：初稿按渲染采样把绿色判成 288，并写「红通道不为 0，与 2 号绿不符」——把
**LDraw 的同名色（Dark_Green）当成了 LEGO Dark Green**，属于典型的同名拼接误判。官方数字对照是
**28 → 2**，第三方零件页对这 5 个 element 给出的 **LEGO Colour ID 都是 28**、RGB `#00852B`
（正是 LDraw CODE 2 的 VALUE）。现按数字映射把 5 条绿件（10 件）改回 **色 2**，
并撤下所有基于渲染采样的色号排除结论（渲染采样只作旁证）。

### 4.2 离线回归（防止再犯）

夹具 `evidence.colourMapping.ldConfigExcerpt` 内嵌官方 `LDConfig.ldr` 的**逐字行**
（`// LEGOID <数字> - <LEGO 名>` + `!COLOUR <LDraw 名> CODE <数字> VALUE #… EDGE #…`），
测试用与官方解析器相同的正则**重新解析**这些行并断言：

- `28 → CODE 2`（名 Green）、`141 → CODE 288`（名 Dark_Green）同时成立；
- 按名拼接会把 LEGO Dark Green 接到 CODE 288，与数字映射**结论不同** —— 证明回归走的是数字而非名字；
- 15 条期望的 `legoColorId` 逐条映射到其 `color`，且本地 `catalog/colors.json` 的颜色名与
  LDConfig 的 LDraw 名一致（去下划线后比对）。

### 4.3 跨样本披露（11001；已由 56F 任务按同一映射更正）

同 element / 同 LEGO 颜色在不同样本里应映射到同一 LDraw CODE；发现不一致时**只在此披露，不擅改他人样本**：

| 样本 | element | design | LEGO Colour ID | 官方映射 | 原记 | 现状（56F 已更正） |
|---|---|---|---|---|---|---|
| 11001 | 4243821 | 3031 | 28 Dark Green | **CODE 2** | 288 | 已改为 **2** |
| 11001 | 4529239 | 59900 | 28 Dark Green | **CODE 2** | 288 | 已改为 **2** |
| 11001 | 6209679 | 24866 | 221 Bright Purple | **CODE 5**（Dark_Pink） | 26（Magenta，近似） | 已改为 **5**（官方精确色） |
| 11001 | 4529247 | 59900 | 297 Warm Gold | **CODE 297**（Pearl_Gold，本地色表无） | 19（Tan，代色） | **保留代色 19**，并在夹具 `s8-goldcone.officialColor` 单列实际色号 297 |
| 11001 | 6254552 | 35315 | 40 Transparent | **CODE 47**（Trans_Clear） | 47 | 一致 |
| 11001 | 300124 / 302024 | 3001 / 3020 | 24 Bright Yellow | **CODE 14** | 14 | 一致 |

## 5. 步骤映射（未变）

由 PDF 文本层字号判定（大字号=步骤号，小字号=页码）：

| 步骤 | PDF 页 | 备注 |
|---|---|---|
| 1 | p5 | 零件框 2 件 |
| 2 | p6–p7 | 第 2 步跨页；p7 续页无步骤号 |
| 3 | p8 | **2 类 4 件**（弧面×2 + 棕黄×2） |
| 4 | p9 | 零件框 1 件 |
| 5 | p10–p12 | 第 5 步跨页；p11/p12 续页无步骤号 |
| 6 | p13 | 零件框 1 件 |
| 7 | p14 | 翻转图标；翻转视图不是重复搭建 |
| 8 | p15 | 零件框 1 类件 2 个 |
| 9 | p16 | 翻回图标；翻回视图不是重复搭建 |

## 6. 首版（57A/57B）误判与修正沿革

| 项 | 首版（57A 初稿） | 57B | 57D | 57E（现行） |
|---|---|---|---|---|
| 步骤1 黑砖 | 2×2 带孔砖、4 凸点 4 孔 | 1×2 Technic 砖（32000） | 不变，element 3200026→design 32000 复核通过 | 不变 |
| 步骤1 灰板 | 2×12、24 凸点 | 2×10（3832，标 assumed） | **3832 由 element→design 直接确认**（assumed→element-design-match） | 不变 |
| 步骤2 红件 | 普通红 4 | 透明红 36 | 不变；design 补齐为 28554（part 用等价件 3024） | 不变 |
| 步骤3 棕黄件 | 1 黑色圆连接点 | 居中单凸点 | 不变；design 补齐为 15573（1×2 jumper），尺寸/高度补齐 | 不变 |
| 步骤3 弧面件 | — | 留空 | **47457**（2×2 弧面双凸点，h=2） | 不变 |
| 步骤5 绿 1×2 | 侧面另 1 凸点 | 侧面十字轴孔非侧凸点 | 不变；design 补齐为 31493（LDraw 别名 32064） | 不变 |
| 步骤5/6 绿色 | 色 2 | 色 2 | ~~色 288（同名拼接误判）~~ | **色 2（LEGO Colour ID 28 → LDraw CODE 2）** |
| 步骤6 绿板 | 尺寸未定 | 4×8（3035，标 assumed） | **3035 由 element→design 直接确认** | 不变 |
| 步骤7 机械件 | 深灰 72 | 浅灰 71 | 不变；design 补齐为 **6157**（2×2 两轮销板） | 不变 |
| 步骤9 斜楔件 | 深灰 72 | 浅灰 71 | 不变；design 补齐为 **30363**（18° 4×2 斜板） | 不变 |

## 7. 尚不能核定的项（不得当作已核定）

1. **`6252042` 的本地目录件号**：LEGO design 已确认为 28554，但 LDraw 官方库无 28554 零件文件，
   本地只有同名同尺寸的 3024 —— `part=3024` 属**形状等价假设**（assumed），不是同一 design 号。
2. **`6206248` 的本地目录件号**：LEGO design 已确认为 31493，LDraw 中 `31493.dat` 是 `32064c.dat` 的官方别名；
   本地目录条目是手写的通用 `32064`，未细分 32064a/b/c/d 变体，几何未逐顶点核对 —— `part=32064` 标 assumed。
3. **element→design 映射的证据等级为第三方**：官方 PDF 只给 element 号与图示，不公开对照表；
   LEGO 官方 replacement-parts 页面的数据由前端 API 加载，本次未取到其 JSON 载荷，
   因此**没有取得官方页面上直接可见的 element↔design 证据**，映射靠「官方图示外形 + LDraw 官方几何」双向对齐后采信。
4. **Brickset 套装零件表缺 1 件**（自述 89 件收录 88 件）：缺件未在第三方侧复核；
   官方 p46/p47 元素号齐全，本夹具 15 条 element 号全部命中官方文本层（见测试 57D-chassis-15）。
5. **LEGO Colour ID 字段仍是第三方口径**：每个 element 的 LEGO Colour ID（26/28/24/41/194/5/21/199）
   取自第三方零件页；**映射表本身是官方 `LDConfig.ldr` 的数字对照**。
   官方侧未提供 element→LEGO Colour ID 的对照表，故这一层仍属第三方证据，但它只影响“拿哪个数字去查表”，
   不影响映射规则本身。渲染采样已完全不参与色号判定。
6. **跨样本颜色不一致已由 56F 任务更正**：11001 样本的 4243821 / 4529239（原 288）、6209679（原 26）
   按官方数字映射分别应为 **2 / 2 / 5**，已在该样本的夹具、生成器、模型与导出中更正（见 §4.3 与
   `docs/phase56-manual.md`）；4529247 的官方色号 297（Pearl_Gold）不在本地色表，该样本**保留建模代色 19**
   并单列实际色号 297。
7. **placements 仍不填**：2D 等距图未反解栅格基向量；`connection` 是相对位置/方向描述，非硬校验字段。
8. **范围**：仅步骤 1–9（底盘），`scope=partial-steps`，不得输出整机准确率。

## 8. 可执行复现命令

```bash
cd /d/Project/brickkit

# 夹具校验（离线；真实 PDF 缺失时 smoke 自动 skip）
node --test test/phase57-60249-chassis.test.mjs
# 期望：16 pass, 0 fail（PDF 缺失时 14 pass + 2 skip）

# 单独验证 PDF 摘要/页数/封面/步骤号（只读官方缓存 PDF）
node -e "import('./tools/bench-instructions.mjs').then(async m=>{ \
  const f=JSON.parse(require('fs').readFileSync('bench/fixtures/instructions/60249-chassis-6305219.json','utf8')); \
  const i=await m.inspectPdf('.tmp/p57-official/6305219.pdf'); \
  console.log(m.sourceChecks(f,i)); \
})"

# 复核册末 p46/p47 文本层的 element 号（只读官方缓存 PDF）
node .tmp/p57-crossref/pdf-text.mjs .tmp/p57-official/6305219.pdf 46 47

# 复核官方色号数字映射（只读官方缓存 LDConfig.ldr；离线可跑）
node -e "const fs=require('fs');const L=fs.readFileSync('.tmp/p57-crossref/LDConfig.ldr','utf8').split(/\r?\n/);let p=null;for(const l of L){const m=l.match(/LEGOID\s+(\d+)\s+-\s+(.+?)\s*$/);if(m){p=m[1]+' '+m[2];continue}const c=l.match(/^0\s+!COLOUR\s+(\S+)\s+CODE\s+(\d+)/);if(c){if(p&&['28','141','26','194','199','5','41','24','21'].includes(p.split(' ')[0]))console.log(p,'->',c[1],'CODE',c[2]);p=null;}}"
```

报告仅含元数据与文字，不含任何 PDF 或渲染图；原始资料仅在本地 `.tmp/p57-official/`，外部资料缓存仅在 `.tmp/p57-crossref/`。
