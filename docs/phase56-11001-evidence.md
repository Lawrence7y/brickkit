# Phase 56G — 11001「Easy Building」小洋房 · 图纸证据与落位判定

> 本文是 `bench/fixtures/instructions/new-set-11001-easy-house.json` 的**证据说明**：逐页写清
> 「哪个页码的哪块图 ⇒ 哪个零件 / 什么颜色 / 落在哪里 / 朝向哪边 / 怎么连接」，以及**哪些地方仍不确定**。
> 判据只有三类：**官方说明书 PDF 页图与文本层**、**本仓库零件目录与本地 LDraw 几何**、**第三方零件目录（仅作交叉，不作官方认定）**。
> 没有实物、没有实拍照片、没有模型反推。
>
> **56F 颜色更正（重要）**：此前底板/绿锥记 `288`、花记 `26` 是把 **LDraw 同名色当成 LEGO 颜色名**的拼接误判。
> 官方 `LDConfig.ldr` 的数字对照：**LEGO 28（Dark Green）→ LDraw CODE 2（Green）**、
> **LEGO 221（Bright Purple）→ CODE 5（Dark_Pink）**；CODE 288 属于 LEGO 141（Earth Green）。
> 现改为 2 / 5；**烟囱保留建模代色 19**（官方 297 Pearl_Gold 不在本地色表，实际色号已单列登记）。
> **本样本不是完整原色还原**：12 条官方精确色 + 1 条建模代色（详见 §5）。
>
> **本版再次更正上一版的不实表述**（清单见 §7）：
> ① 目录里 **47 就是 Trans Clear**，不能说「色表无色号」——玻璃已给 `color:47`，并写明依据分层；
> ② **60601.dat 末三条 z=-7 的 4 型面补齐了子件所略的正面**，「without Front Surface」只描述子件，
> 撤回「无前表面开口壳」「摩擦卡边」「唯一插入方法」等**未证实的物理定论**；
> ③ 60592.dat **明写 top hole / bottom hole** 且子件含凸起几何，**不据 HISTORY 推断**固定方式；
> ④ 编号关系给出**可复查 URL**，并把「第三方目录交叉」与「官方认定」分开；未证实的身份保留为**假设**。

## 0. 来源与范围

| 项 | 值 | 核验方式 |
|---|---|---|
| 套装 | LEGO Classic **11001** Bricks and Ideas | PDF p1 封面图：LEGO / CLASS C / 11001；p1 文本层只产出 `11001`（CLASS C 为轮廓字，不进文本层） |
| 文号 | **6262053** | PDF 文件名与官网页内链 |
| 摘要 | `sha256 = 65c0c00d05cbf8700a211f69dca3091785cae84335d2a3fb9a2bd89a5eb7fbf6`，23,692,963 字节 | 本机 `crypto` 实测（不信任既有摘要） |
| 页数 | **40** | `doc.numPages` + 页树 `/Count` 一致 |
| 预览页 | p4「Easy Building … p./pag. 6」、p5「Advanced Building … p./pag. 18」 | 文本层 |
| **本组子模型** | **PDF 第 6–11 页 = 步骤 1–9**，止于步骤 9 | 逐页文本层步骤号 + 页图标 |
| 下一子模型 | **p12 起**（蓝板+蓝砖；页眉图标为两个叠放的小砖） | p12 页图 |
| 零件清单 | **p39** Customer Service：文本层实测 **59 个唯一 element 号**（带数量条目 59 条）；末行为 `1x 6254552` | 文本层正则 `(\d+)x (\d{6,7})` |

官方说明书 PDF（可复查）：
`https://www.lego.com/cdn/product-assets/product.bi.core.pdf/6262053.pdf`（LEGO 站内 CDN，文号 6262053，
其 p39 文本含 `1x 6254552`）· 官方下载页 `https://www.lego.com/en-us/service/building-instructions/11001`
（夹具 `source.pdfUrl` 记的是 `https://assets.prod.dbix.i.lego.com/pdf/11001/6262053.pdf`，同为 LEGO 域）。

> 口径修正：旧 fixture 的 `buildTitle` 写「p./pag. 6–12」，实际小洋房只占 **p./pag. 6–11**；p12 已是下一个子模型。

## 1. 坐标系（夹具 `evidence.coordinateSystem`）

```
原点 [0,0,0] = 绿色 4×4 底板 3031 的最小角
+x = 房子长轴（4 格）向右        +z = 花园方向（外露 8 凸点那 2 行）
y  = 以片计（1 格 = 1 片；底板占 y=0..1）
```

房子占 **z=0..1**（房基砖 2 行），花园带占 **z=2..3**；`y` 基准为底板上表面（y=1）。

**左右归属的由来**（全篇最容易搞反的一处）：p7/p8/p11 页图是**等距 3/4 视角**，绿凸点反解出两个基向量
`u = 左下`、`v = 右下`；由此
- 图中**左下那面端墙** = **x=0** 端；
- 图中**右上那端**（p11 花园树所在）= **x=3** 端；
- `+z`（花园侧）= 图中**右下**方向。

## 2. 逐页逐步证据（源页 → 零件 → 落位判定）

| 步骤 | 页 | 清单框 | 落位判定 | 页图依据（我在图上看到的） |
|---|---|---|---|---|
| 1 | **p6** | 1× 黄 2×4 **砖**（侧壁≈3 片厚）+ 1× 绿 4×4 **板**（薄） | `3031 @[0,0,0]`；`3001 @[0,1,0]` | 绿板 16 凸点 4×4；红箭头自黄件两角指向板 ⇒ 黄件压住板的一半；另一半 8 凸点外露 |
| 2 | **p7 左** | 2× 黄 1×2 砖 | `3004 @[0,4,0]`、`@[3,4,0]`（脚印 1(x)×2(z)，rot 90/270 等价） | 两片平放于房基砖**长轴两端**；每片顶面 2 颗凸点沿**进深**排 ⇒ 脚印 1 格 x × 2 格 z；中间留 2 格空位 |
| 3 | **p7 右** | 1× 红棕窗框 + 1× 透明玻璃 | `60592 @[1,4,1]`；玻璃为**第 18 件**（不装，§4） | 窗框竖立在两端立柱之间、高 6 片（占满第 1、2 层）；**框口朝花园**（外露绿凸点带就在带窗那面墙正前方，见 p4/p5/p8/p9/p11 + p6 左侧成品彩图）⇒ 框在花园侧墙线 z=1，不是背墙 z=0 |
| 4 | **p8** | 2× 黄 1×2 砖 | `3004 @[0,7,0]`、`@[3,7,0]` | 直接叠在第 2 步两片立柱**正上方**（不错缝），砖缝齐平；窗框仍居中 |
| 5 | **p9 左** | 1× 黄 2×4 **板**（薄，8 凸点） | `3020 @[0,10,0]` | 薄板横跨立柱与窗框顶面，板边与墙外沿齐平（不外挑） |
| 6 | **p9 右** | 1× 黄 2×2 砖 + 2× 橙 45°2×2 斜面 | `3003 @[1,11,0]`；`3039 @[-1,11,0] rot270`、`@[3,11,0] rot90` | 板顶正中露出 4 颗黄凸点（2×2）⇒ 黄砖居中；两片橙斜面各 2 颗凸点、**两对凸点沿进深排**、中间隔着黄屋脊 ⇒ 一对在 x=0、一对在 x=3；斜面自凸点行**向外下倾**，各外挑≈1 格 |
| 7 | **p10** | 2× 橙 45°2×2 斜面 | `3039 @[0,14,0] rot270`、`@[2,14,0] rot90` | 第 2 层仍**朝两端下倾**（左侧可见两层叠瓦式挑檐）；四颗橙凸点合成**屋脊顶 2×2 一组** ⇒ 一对在 x=1、一对在 x=2，正好盖住第 6 步黄屋脊的 4 颗凸点 |
| 8 | **p11 左** | 1× 金锥 + 1× 绿锥 | `59900 @[1,17,0]`（金锥）；`59900 @[3,1,3]`（绿锥） | 金锥是空心件，**套在**屋脊 2×2 凸点组的**最靠图左上**一格 ⇒ x 最小且 z 最小 ⇒ x=1, z=0；绿锥立在花园带**最外侧角**（图右上）⇒ x=3, z=3 |
| 9 | **p11 右** | 2× 品红 1×1 五瓣花 | `24866 @[3,4,3]`（锥顶）；`24866 @[2,1,3]`（底板） | 底板那朵**与绿锥同排（外排 z=3）**、位于绿锥沿 −x 相邻一格 ⇒ x=2, z=3 |

### 2.1 p11 底板那朵花：**外排**（复核结论）

- **图上判据**：p11 右半页里，底板那朵花与绿锥的锥底**在同一排**（都贴着花园带的外缘），花比锥低一格、沿 −x 偏一格；
- **对照实验**：把候选配置放到与页图同机位渲染再比对——落在**内排 z=2** 时花明显更靠墙、比锥高出一排（与页图不符）；
  落在**外排 z=3** 时花与锥同排、低一格左一格（与页图一致）。
- ⇒ 判为 **(x=2, z=3)**，即「树旁外排」。

### 2.2 屋脊 2×2 凸点组与烟囱

p10 页图与 p11 屋顶特写一致：第 7 步后屋顶顶面只剩**一组 2×2 橙凸点**，第 8 步金锥压住其中一格（特写里只剩 3 颗可见）。
按 §1 的左右归属，该组在图中呈菱形（左= x 小且 z 小、上= x 大且 z 小、右= x 大且 z 大、下= x 小且 z 大），
金锥位于**左上**格 ⇒ **x=1, z=0**。

### 2.3 rot 的锁与不锁（只锁有图示方向依据的）

| 件 | 是否给 `rot` | 依据 |
|---|---|---|
| 斜面 3039（第 6/7 步） | **锁** `rot 270 / 90` | 图示给出坡向（朝两端下倾），方向唯一 |
| 1×2 墙砖 3004（第 2/4 步） | **锁** `rot 90` | 图示定下长轴沿进深方向（脚印 1×2）；rot 90 与 270 对该对称件几何等价，图纸不能区分 |
| 底板 3031 / 房基砖 3001 / 2×4 板 3020 / 2×2 砖 3003 | **不锁** | 矩形对称件，rot 0 与 180 脚印与外观全同，无图示方向依据 |
| 圆锥 59900（金锥/绿锥） | **不锁** | 绕竖轴旋转对称，页图不给朝向 |
| 五瓣花 24866 | **不锁** | 圆形件，页图不给花瓣朝向 |
| 窗框 60592 | **不锁** | 通孔框；rot 0 与 180 只差框内各面构造朝向，本样本不装玻璃、页图无法可靠区分 |

## 3. 件号溯源（官方 p39 element → design）

| 步骤 | element（p39 实测存在） | design | 目录内 |
|---|---|---|---|
| 1 | `300124` ×2、`4243821` ×1 | 3001、3031 | ✔ |
| 2 / 4 | `300424` ×4 | 3004 | ✔ |
| 3 | `4595814` ×1、`6254552` ×1 | 60592、**玻璃**（design 号属第三方交叉推得，见 §4.2） | 60592 ✔ |
| 5 | `302024` ×1 | 3020 | ✔ |
| 6 / 7 | `300324` ×1、`4118828` ×4 | 3003、3039 | ✔ |
| 8 | `4529247` ×2、`4529239` ×1 | 59900、59900 | ✔ |
| 9 | `6209679` ×3 | 24866 | ✔ |

p39 末行为 `1x 6254552`（数量 1），即本组第 18 件。

## 4. 第 18 件：第 3 步的透明窗玻璃

### 4.1 需求成立（官方）
p7 右半页的清单框里就是一个透明片（1x），内嵌小图画出「一片从框口方向进入窗框」的箭头。**它是图纸需求，不是幻觉。**

### 4.2 编号关系：官方认定 vs 第三方目录交叉（可复查 URL）

| 层次 | 能证到哪一步 | 可复查 URL |
|---|---|---|
| **官方** | p39 末行 `1x 6254552`（数量 1）；p7 页图上的透明片示意。**官方未把 element 号绑定到任何 design 号，也未在 p39 逐件标色** | 官方说明书 PDF：`https://www.lego.com/cdn/product-assets/product.bi.core.pdf/6262053.pdf`（p39）· 官方下载页 `https://www.lego.com/en-us/service/building-instructions/11001` |
| **第三方目录交叉** | 60601 / 35315 / 35316 / 86209 被列为**同一件**玻璃的不同编号（BrickLink 把 35315、35316 列为 60601 的 *alternate item numbers*；BrickOwl 把四者列为同一 BOID 716419 的 *design IDs*；BrickArchitect 转述 LEGO Pick a Brick 用 35315/35316「GLASS FOR FRAME 1X2X2」） | `https://www.bricklink.com/catalogItem.asp?P=60601` · `https://www.brickowl.com/catalog/lego-glass-for-window-1-x-2-x-2-35315-86209` · `https://brickarchitect.com/parts/60601` · `https://rebrickable.com/parts/60601/glass-for-window-1-x-2-x-2-flat/` |
| **第三方目录交叉（套装侧）** | 11001 的公开零件清单把该玻璃列为「60601 Glass for Window 1 x 2 x 2 Flat / 透明 / 数量 1」；部分站点把 element 6254552 列在该件的 **Trans-Clear** element 列表里 | `https://brickref.com/en/sets/11001-1` · `https://bricklists.com/sets/11001-1/` · `https://www.toysperiod.com/lego-set-reference/classic/lego-11001-bricks-and-ideas/` · `https://www.thebaseplate.com/part/60601` · `https://www.bricksandgo.com/en/doors-windows-frames/2899-lego-35315-glass-for-window-frame-1x2x2-trans-clear.html` |

**据此的判定（分清层次）**：

1. 「60601 / 35315 / 35316 / 86209 指向同一件玻璃」——**第三方目录交叉**得到的事实（官方未发布编号别名表），
   记在夹具 `aliasNote` 并附上列 URL；
2. 「element **6254552** 就是这件玻璃的 design 35315/60601」——**保留为假设**（官方 p39 只给 element 号，
   绑定关系由上述第三方交叉推得，未被官方直接证实）；夹具 `partCertainty:"assumed"` 即为此；
3. 「6254552 属 **Trans-Clear**」——同样来自**第三方交叉**（上述套装/零件目录），官方 p39 不标色；
   而**官方 p7 页图确实把这片画成无色透明片**，故夹具给 `color:47`（= catalog/colors.json 的 "Trans Clear"），
   依据分层写在 `s3-glass.colorBasis`。

### 4.3 实际尺寸与几何（只写可证实的事实）

| 项 | 实测值 | 来源 |
|---|---|---|
| 脚印 / 高 | **2×1**、**高 5 片**（**不是 1×1**） | 目录条目 `size:[2,1]`、`h:5`；LDraw 文件标题「Glass for Window  1 x  2 x  2 without Sill」 |
| 厚度 | 约 4 LDU（≈0.2 格）的薄片 | `catalog/ldraw-pack.json` 中 60601 的盒模型 |
| 目录接口记录 | `studs:0`，**无** `studCells`、**无** `antistudCells`，`antistudSource:"assumed"`，`occupies:false`（不占整数格；`src/core/collision/boxes.js` 对 `occupies===false` 走精确多盒路径） | `catalog/parts-ldraw.json` + `src/core/collision/boxes.js` |
| **框 60592 的几何** | `.dat` 明写 `// top hole` 与 `// bottom hole` 两段空腔几何；顶部 `stug2-1x2.dat`（2 颗凸点）；两侧分别是 `// thick frame` 与 `// thin frame`；底部有 `// bottom triangles` 的 45° 斜面；另有 `// inside bottom`、`// bottom edge`、`// transition` 等内壁面 | `catalog/ldraw-full/parts/60592.dat` |
| **玻璃 60601 的几何** | 主 `.dat` = 子件 `s\60601s01.dat` **加上三条 z=-7 的 4 型面**（两条侧面 + 一条底面）——这三条**补齐了子件所略的正面**；子件本身提供两根竖条（`box4-4a`）与上下圆柱/四分之一圆柱边、以及 z=-3 处的一条窄面 | `catalog/ldraw-full/parts/60601.dat` + `catalog/ldraw-full/parts/s/60601s01.dat` |

**明确撤回的旧表述**：子件标题「**without Front Surface**」只描述**该子件**（主 .dat 已用三条 z=-7 面补上正面），
因此不能据此得出「整件是无前表面的开口壳」「靠摩擦卡边定位」「只有一种插入方法」等结论。
**玻璃与框之间的真实固定/插入方式，本次没有判定**——现有证据只有几何文件；要判定需官方零件说明或实物。

### 4.4 本地目录的真实状态

| 件 | `catalog/parts.json`（精选 216） | `catalog/parts-ldraw.json`（合并 4690） | 本地 .dat |
|---|---|---|---|
| **60601** | 无 | **有**（LDraw 官方几何自动提取，`sha256 588bcbf9…`，size [2,1]、h 5、studs 0、occupies:false、antistudSource "assumed"） | `catalog/ldraw-full/parts/60601.dat` ✔ |
| **35315** | 无 | **无** | 无 |

### 4.5 处理方式（保留需求、暂不装）

- 夹具里单列 `steps[2].expects` 的 **`s3-glass`**：`count:1`、`part:"35315"`（官方编号之一；可核几何的同件别名 60601 记在 `aliasNote`）、
  `color:47`（Trans Clear，依据见 `colorBasis`）、`partCertainty:"assumed"`（element→design 身份仍是假设）、`installed:false`、
  **不给 placements**（玻璃由窗框定位、且不占格，页图无独立落位证据）。
- **本轮不装入模型**（任务要求），另有客观限制：BrickKit 目前**没有玻璃↔窗框的接口**（目录里 60592 与 60601 互不记录对方的扣合面），
  实测把一枚 60601 放到框所在格后 `validate` 直接报
  **`overlap: windowFrame 与 glassProbe 在格子 [1,6,1] 重叠（3D 穿模）`** ⇒ 需要新的接口/碰撞支持才能表达该件。
- 因此夹具保持 **18 件图纸真值**：与 17 件模型核对时**如实暴露 1 件缺失**，不隐藏、不删除。

## 5. 颜色：官方数字映射（LEGO Colour ID → LDraw CODE）vs 建模代色

**判定规则（56F 更正后）**：第三方零件页给出每个 element 的 **LEGO Colour ID（数字）**，
官方 `LDConfig.ldr`（`https://library.ldraw.org/library/official/LDConfig.ldr`，UPDATE 2026-12-14，
sha256 `95c8ed1b3615d56d964d48c04f979a80da69f77623a926bf3721b48ec721dc6d`，67,466 字节）把该数字映射到
**LDraw CODE**。**一律按数字映射，绝不做同名拼接**；渲染采样不参与色号判定。

**同名陷阱（本轮纠正的误判根源）**：

- LEGO「**Dark Green**」= LEGOID **28** → LDraw CODE **2**（LDraw 名为 *Green*，#00852B）；
- LDraw CODE **288**（名 *Dark_Green*）对应的 LEGO 名是「**Earth Green**」= LEGOID **141**；
- LEGO「**Bright Purple**」= LEGOID **221** → LDraw CODE **5**（名 *Dark_Pink*，#D3359D）；
- LEGO「**Warm Gold**」= LEGOID **297** → LDraw CODE **297**（名 *Pearl_Gold*，#AA7F2E）。

初稿把底板/绿锥记成 `288`、把花记成 `26`（Magenta），正是把 **LDraw 同名色当成 LEGO 颜色名**导致的；
本轮按官方数字映射更正为 `2` 与 `5`。

| 件 | element | LEGO Colour ID | 官方色 | LDraw CODE | 夹具/模型落位 | 性质 |
|---|---|---|---|---|---|---|
| 底板、绿锥 | 4243821 / 4529239 | 28 Dark Green | Dark Green | **2**（Green #00852B） | `2` | **官方精确色** |
| 黄砖/黄板/黄屋脊 | 300124/300424/302024/300324 | 24 Bright Yellow | Bright Yellow | 14（Yellow） | `14` | 官方精确色 |
| 橙斜面 | 4118828 | 106 Bright Orange | Bright Orange | 25（Orange） | `25` | 官方精确色 |
| 窗框 | 4595814 | 192 Reddish Brown | Reddish Brown | 70（Reddish_Brown） | `70` | 官方精确色 |
| **花** | 6209679 | 221 Bright Purple | Bright Purple | **5**（Dark_Pink #D3359D） | `5` | **官方精确色**（原 `26` 近似已取消） |
| **金锥（烟囱）** | 4529247 | 297 Warm Gold | Warm Gold | **297**（Pearl_Gold #AA7F2E） | `19`（Tan） | **建模代色**：本地 `catalog/colors.json` **没有 297**，落位用 19；实际色号 297 已在夹具 `s8-goldcone.officialColor` 单列登记 |
| **玻璃** | 6254552 | 40 Transparent | 无色透明（官方 p7 页图即为透明片） | 47（Trans_Clear） | `47` | **依据分层**：页图观感=官方；「element 6254552 属 Trans-Clear」=第三方交叉；官方 p39 不标色 |

> 本仓库 `catalog/colors.json` 实测：**47 = "Trans Clear"（透明）**，没有 40；上一版「色表无独立色号可断言」是错的，已更正。
> 同理，上一版「目录无 Bright Purple」也是错的：官方 Bright Purple 对应的 LDraw CODE **5 Dark_Pink 本地色表已有**，无需代色。

**结论口径**：本样本**不是完整原色还原**——13 条期望里 12 条是官方精确色，
**只有烟囱金锥一件是建模代色**（官方 297 Pearl_Gold / 落位 19 Tan）。夹具用 `colorMatch` 字段区分：
`exact`（官方精确色）、`proxy`（建模代色，`officialColor` 字段单列实际官方色号）、`third-party-cross`（玻璃的第三方交叉认定）。

## 6. 夹具相对上一版的改动

| 改动 | 内容 |
|---|---|
| `set.variant` | `"easy-house"`（与模型 `meta.instructionsVariant` 对齐，消除 `variant-missing` warning） |
| `set.buildTitle` | 「p./pag. 6–12」→「**p./pag. 6–11**」 |
| `set.bookletNote` | 写明 p1 是封面（图上有 LEGO / CLASS C / 11001，文本层只产出「11001」）、本组止于 p11 / 步骤 9、p12 起为新模型 |
| `evidence.pieceCount` | `drawing:18 / modeled:17 / missing:["s3-glass"]` |
| `evidence.requiredButNotModeled` | `s3-glass` 及其原因、别名说明、假设标注 |
| `evidence.coordinateSystem` | 原点、+x/+y/+z 定义、左右归属的由来 |
| `evidence.method` | 补入「件号与几何同时对照 catalog/*.json、catalog/ldraw-full/parts/*.dat、官方 p39、官方公开零件目录（第三方交叉）」 |
| `evidence.confidenceNotes` | 逐条件号、玻璃分层依据（官方/第三方）、替代色=建模近似、落位证据强度、**rot 锁/不锁策略**、**撤回未证实的玻璃物理定论** |
| 每条 expect | `placements[]`（长度=count）+ `placementBasis`（中文证据说明） |
| `s2/s4` 的 footprint | `[[2,1]]` → **`[[1,2]]`**（轴向修正：x=1、z=2） |
| `s3` | 新增 `s3-glass`（第 18 件，`color:47`、`installed:false`、`partCertainty:assumed`、`aliasNote`、`colorBasis`）；窗框 `connection` 改为「靠花园侧那格」 |
| `s6/s7` 的 `orientConfidence` | `medium` → `high`（面内朝向已由 `placements[].rot` 记录） |
| `s8/s9` 备注 | 补写「金锥套在屋脊 2×2 凸点组一格」「底花与锥同排（外排 z=3）」 |
| **rot 策略** | 仅对**有图示方向依据**的件给 `rot`（斜面 270/90、1×2 墙砖 90）；对称件/圆件/窗框**不给** |
| **玻璃物理表述** | 撤回「无前表面开口壳 / 摩擦卡边 / 唯一插入方法」；改为只陈述框的 top hole / bottom hole / thick-thin frame / bottom triangles 几何与 60601 的子件+三条 z=-7 面，并声明固定方式**本次未判定** |
| **56F 颜色更正** | 底板/绿锥 `288 → 2`、花 `26 → 5`（官方 LDConfig 数字映射：LEGO 28 → CODE 2、LEGO 221 → CODE 5；288/26 均为同名拼接误判）；每条 expect 新增 `legoColorId` / `legoColorName` / `ldrawColorName` / `colorMatch`；烟囱保留代色 `19` 并新增 `officialColor.ldrawCode=297`；新增 `evidence.colourMapping`（官方 LDConfig 的 sha256 + 逐字摘录 + keyRows）与 `evidence.colourByElement` |

## 7. 更正记录（历次修正的不实表述）

| # | 曾经写法 | 实测结论 |
|---|---|---|
| 1 | 「透明窗玻璃 **1×1**」 | **2×1 脚印、高 5 片**（目录 `size:[2,1]`/`h:5`；LDraw 标题「1 x 2 x 2」） |
| 2 | 「目录…无 35315，**也无 60601**」 | **parts-ldraw.json 里有 60601**（LDraw 官方几何自动提取）；35315 确实没有 |
| 3 | 「35315 与 60601 **是否同形待确认**」 | 二者被第三方目录列为**同一件**的 alternate item numbers（URL 见 §4.2）；但「element 6254552 ⇒ 该 design」**保留为假设** |
| 4 | 「p6 **封面**成品图」 | **封面是 p1**；p6 是**步骤 1 页**，其左侧才是成品彩图 |
| 5 | 「玻璃是**无前表面的开口壳**、靠**摩擦卡边**定位、插入方式唯一」 | **撤回**：主 .dat 的三条 z=-7 面已补齐正面，子件标题只描述子件；固定方式**本次未判定**（只保留框的 top/bottom hole 等几何事实） |
| 6 | 「色表无独立色号，玻璃省略 color」 | **47 = Trans Clear**（catalog/colors.json 实测），已给 `color:47` 并写明依据分层 |
| 7 | 对称件一律写 `rot:0` | 只对有图示方向依据的件锁 `rot`（§2.3） |

## 8. 限制与未验证项（诚实披露）

1. **无实物、无实拍照片**。结论只来自官方 PDF 页图/文本层、本仓库目录与本地 LDraw 几何、以及第三方目录（交叉用）。
2. **element → design 的绑定不是官方认定**：p39 只给 element 号；夹具的 design 号来自第三方交叉，
   故玻璃条 `partCertainty:"assumed"`，身份保留为假设。
3. **玻璃的固定/插入方式未判定**：只有几何文件，没有官方零件说明或实物；
   BrickKit 现状是**双方无可用接口**、同格会报 3D 穿模。
4. **落位是「图纸语义落位」**：以整格 + 片为单位，与官方装配语义一致，但不保证与某个真实玩家的拼装顺序/朝向完全相同。
5. **花园三件（绿锥、顶花、底花）证据强度为「中」**：色块/凸点重心反解 + 同机位渲染对照复核，残差 ±1 格；
   §2.1 已把「内排/外排」这一最易错项单独复核并定案。其余落位为「高」（页图直接可判）。
6. **颜色替代**（Warm Gold→Tan、Bright Purple→Magenta）是建模近似，见 §5；玻璃的 47 依据分层已写明。
7. **窗框 60592 的面内朝向未锁**：本样本不装玻璃，页图无法可靠区分其各面构造朝向；仅其**位置**（花园侧墙线 z=1）是硬结论。
8. 核对器（`tools/bench-instructions.mjs`）当前**不校验 `at` / `rot` / `placements`**；本夹具已把落位写成可机读字段，
   待通用落位核对能力上线后即可把「位置/朝向」纳入硬校验。

## 9. 复现命令

```bash
# 目录、颜色与几何事实
node -p "JSON.stringify(require('./catalog/parts-ldraw.json').parts['60601'],null,1)"   # 有 60601
node -p "require('./catalog/parts-ldraw.json').parts['35315']"                            # undefined
node -p "require('./catalog/colors.json').colors['47']"                                  # Trans Clear
cat catalog/ldraw-full/parts/60601.dat catalog/ldraw-full/parts/s/60601s01.dat catalog/ldraw-full/parts/60592.dat

# 夹具静态校验（必须 ok、0 error、0 warning）
node -e "import('./tools/bench-instructions.mjs').then(M=>{const j=JSON.parse(require('fs').readFileSync('bench/fixtures/instructions/new-set-11001-easy-house.json','utf8'));const v=M.validateFixture(j,{colors:M.loadColors()});console.log(v.ok, v.errors, v.warnings)})"

# 18 件图纸夹具 vs 17 件模型 ⇒ 应当只差 1 件（玻璃）
node tools/bench-instructions.mjs examples/phase56-manual.brick.json \
  --fixture bench/fixtures/instructions/new-set-11001-easy-house.json --out /tmp/f.json --pretty
#   → step 3 (p7): FAIL，misses=[s3-glass]；小计 pass=8/9、需13 hit=12 miss=1；件级 需18 中17 缺1

# 结构与回归
node cli/brickkit.mjs validate examples/phase56-manual.brick.json --seam-audit --motion-audit --assembly-audit --pretty
node --test test/phase56-manual.test.mjs     # 13 项全绿
```

> 注：`out/phase56/newset/check-new-set.json` 是上一版（玻璃未列入、变体未声明）的生成物，
> 本次**未覆盖**它；夹具更新后需由产物负责方重新生成。
