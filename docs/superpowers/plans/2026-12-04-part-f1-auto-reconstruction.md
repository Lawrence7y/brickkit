# 自动复原从「轮廓铺砖」升级到「零件级还原（Part F1）」 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把自动照片复原管线（`scaffold` → Visual Hull 雕刻 → `fitHullToParts` 铺砖）从「与实拍轮廓相似、零件几乎全错」提升到「零件级可度量还原」，并把 Part+Color F1 / 连接图 F1 变成不可绕过的验收门禁，使 `diff` 轮廓分再高也无法掩盖 0 Part F1。

**Architecture:** 在 `src/core/convert/parts/` 新增一组纯函数模块（候选索引、竖直相位、壳体内腔、表面分类、精确拟合器），由 `visual-hull.js` 以一个**默认关闭的新选项** `partAccurate` 分派调用，既有默认行为逐位不变（保护 `test/w4-perception-and-l4.test.mjs` 的 W4.3 与 `test/visual-hull-contract.test.mjs` 的 12 条既有断言）；评测侧新增 `tools/part-f1-gate.mjs` 纯函数门禁与 `tools/part-reach-ceiling.mjs` 可达上界标定工具，接入 `eval-gt` / `bench-model-tiers` / `eval-dataset` / `photo-loop`；VLM 侧把 `observations.json` → 候选零件 → `builder` 模块合成做成离线确定性闭环，线上 VLM 只留 adapter 边界并诚实标 `pending-live-llm-api`。

**Tech Stack:** Node.js 22（ESM）、node:test、既有 `cli/brickkit.mjs` / `tools/eval-gt.mjs` / `tools/photo-loop/*` / `src/mcp/server.js`、`catalog/parts*.json`、`src/core/builder.js` 公共 API（禁止改该文件，见 §7）。

---

## 0. 术语与口径（先统一，否则数字对不上）

| 名称 | 本仓库的真实字段 | 说明 |
|---|---|---|
| Part+Color F1 | `partIdentity.strict.f1` | `(part, color)` 多重集 P/R/F1 |
| **Part-only F1** | `partIdentity.colorAgnostic.f1` | 忽略颜色的多重集 F1。**仓库里没有 `partOnly` 字段**，本计划提到的 "Part F1 / Part-only F1" 一律指 `colorAgnostic` |
| Connection F1 | `connectionGraph.overall.f1` | 经统一全局刚体变换映射后的扣合+转动边集 F1 |
| 连接图边数 | `connectionGraph.overall.{predEdges,gtEdges,tp}` | 分母口径，读数字时必须带上 |
| 位姿 | `poseAlignment.exactPoseAccuracy` | 唯一全局刚体变换下的逐件位姿准确率（严禁逐件对齐） |

实测来源：`tools/eval-gt.mjs:371-469`（`evaluateAgainstGroundTruth`）。本计划**不新增**任何评分公式，只接线上位。

---

## 1. 复现命令（本计划所有数字均可照抄复跑）

```bash
# ── 1) 真值模型三向实测尺寸（scaffold --dims 的取值依据）
node -e "import('./src/core/core.js').then(async c=>{const fs=require('fs');const r=p=>JSON.parse(fs.readFileSync(p,'utf8'));const cat={parts:c.mergeCatalogParts(r('catalog/parts-ldraw.json').parts,r('catalog/parts.json').parts)};const {computeModelSpan}=await import('./src/core/convert/layer-profile.js');for(const [n,f] of [['lantern','examples/lantern.reconstructed.v10.brick.json'],['cottage','examples/cottage.brick.json'],['mecha','examples/mecha.brick.json']])console.log(n,JSON.stringify(computeModelSpan(r(f),cat)))})"
# lantern 10×10×36 / cottage 8×8×29 / mecha 12×6×29

# ── 2) 从真值模型抽 BOM（测「BOM 约束铺砖」的上界）
node -e "const fs=require('fs');for(const n of ['lantern','cottage','mecha']){const f={lantern:'examples/lantern.reconstructed.v10.brick.json',cottage:'examples/cottage.brick.json',mecha:'examples/mecha.brick.json'}[n];const m=JSON.parse(fs.readFileSync(f,'utf8'));const c={};for(const p of m.parts)c[p.part]=(c[p.part]||0)+1;fs.mkdirSync('out/_trackb_baseline',{recursive:true});fs.writeFileSync('out/_trackb_baseline/'+n+'.bom.json',JSON.stringify({parts:Object.entries(c).map(([part,qty])=>({part,qty}))},null,2))}"

# ── 3) 六次 scaffold（3 模型 × {无 BOM, 有 BOM}）
node cli/brickkit.mjs scaffold --photos examples/lantern.photos.gt.json     --dir examples/lantern-photos-gt        --dims 10x10x36 -o out/_trackb_baseline/gen-lantern.mjs     --model-out out/_trackb_baseline/lantern.scaffold.brick.json
node cli/brickkit.mjs scaffold --photos bench/fixtures/cottage.bench.photos.json --dir bench/fixtures/cottage-photos --dims 8x8x29   -o out/_trackb_baseline/gen-cottage.mjs     --model-out out/_trackb_baseline/cottage.scaffold.brick.json
node cli/brickkit.mjs scaffold --photos bench/fixtures/mecha.bench.photos.json   --dir bench/fixtures/mecha-photos   --dims 12x6x29  -o out/_trackb_baseline/gen-mecha.mjs       --model-out out/_trackb_baseline/mecha.scaffold.brick.json
node cli/brickkit.mjs scaffold ... --bom out/_trackb_baseline/lantern.bom.json --model-out out/_trackb_baseline/lantern.scaffold.bom.brick.json   # cottage / mecha 同理
node out/_trackb_baseline/gen-lantern.mjs   # 每个脚本都要真跑一遍才落盘模型

# ── 4) 逐件评测
node tools/eval-gt.mjs out/_trackb_baseline/lantern.scaffold.brick.json --gt examples/lantern.reconstructed.v10.brick.json --pretty
```

---

## 2. 实测基线（2026-12-04，本机，`feat/auto-scale-holdout`）

### 2.1 主表：Part+Color F1 / Part-only F1 / Connection F1

| 模型 | 变体 | 产出件数 | 真值件数 | **Part+Color F1** | **Part-only F1** | **Connection F1** | 连接 TP/真值边 | 位姿准确率 |
|---|---|---|---|---|---|---|---|---|
| lantern | 无 BOM | 244 | 88 | **0.0663** | **0.1928** | **0.0099** | 3 / 112 | 0.0455 |
| lantern | **有 BOM** | 261 | 88 | **0.0000** | **0.1834** | **0.0155** | 4 / 112 | 0.0568 |
| cottage | 无 BOM | 62 | 77 | **0.0432** | **0.1583** | **0.0000** | 0 / 203 | 0.0260 |
| cottage | **有 BOM** | 97 | 77 | **0.1494** | **0.6092** | **0.0147** | 3 / 203 | 0.0649 |
| mecha | 无 BOM | 48 | 87 | **0.0000** | **0.1333** | **0.0036** | 1 / 481 | 0.0230 |
| mecha | **有 BOM** | 46 | 87 | **0.0000** | **0.1353** | **0.0000** | 0 / 481 | 0.0115 |

无 BOM 变体的 precision / recall（strict）：lantern 0.0451 / 0.1250；cottage 0.0484 / 0.0390；mecha 0.0000 / 0.0000。

### 2.2 「门禁全绿、零件全错」的证据（这就是 Track B 的靶心）

| 模型 | `diff` overall.score | `structuralGate.passed` | 最低单视角 | `scaleGate` | `validate`（`--seam-audit --motion-audit`） | Part+Color F1 |
|---|---|---|---|---|---|---|
| lantern 无 BOM | 0.6569 | **false**（`lantern_gt_side_flat_2` 0.4922，peripheralIoU 0.3939） | 0.4922 | ok（10×10×36） | 0E / 0W | 0.0663 |
| lantern 有 BOM | 0.7788 | true | 0.7110 | ok | 0E / 2W（`seam-disconnected`×2） | 0.0000 |
| cottage 无 BOM | **0.9614** | **true** | 0.9500 | ok（实测 8×8×**28** vs 29） | 0E / 0W | 0.0432 |
| cottage 有 BOM | 0.9657 | true | 0.9500 | ok | 0E / 0W | 0.1494 |
| mecha 无 BOM | **0.8813** | **true** | 0.8300 | ok | 0E / 3W（`step-order`×3） | 0.0000 |
| mecha 有 BOM | 0.8492 | true | 0.7400 | ok | 0E / 2W（`step-order`×2） | 0.0000 |

即：**cottage 的轮廓分 0.9614 / 门禁全过 / 尺度合规 / 校验零错误，Part+Color F1 只有 0.0432；mecha 0.8813 对应 0.0000。** 这正是用户看到的「只有轮廓像，零件没一个对」。

### 2.3 缺件家族（按真值 `(part:color)` 缺口聚合，完整未截断）

| 模型 | 变体 | 缺件总数 | 缺件家族（降序） |
|---|---|---|---|
| lantern | 无 BOM | 77 / 88 | `round:35`（3062b×28、3941×5、4032×2）· `rect-plate:21` · `rect-brick:21` |
| lantern | 有 BOM | 88 / 88 | `round:35` · `rect-brick:32` · `rect-plate:21` |
| cottage | 无 BOM | 74 / 77 | `rect-brick:52` · `slope/cslope:10`（3037×6、3039×4）· `rect-plate:6` · `tile:2`（3068b）· `door/window:2`（60596+60623）· `ridge:2`（3041） |
| cottage | 有 BOM | 64 / 77 | `rect-brick:43` · `slope/cslope:10` · `rect-plate:5` · `tile:2` · `door/window:2` · `ridge:2` |
| mecha | 两者相同 | 87 / 87 | `rect-plate:33` · `snot:12`（22885×6、30414×2、4070×2、99206×2）· `round:11`（4073×6、3062b×4、3941×1）· `barplate:6`（48336）· `clip:6`（63868×4、60470×2）· `tile:4` · `jumper:4`（15573）· `wedge:4`（41769/41770 各 2）· `slope/cslope:4` · `rect-brick:3` |

### 2.4 产出端实际能发什么（`fitHullToParts` 的真实能力面）

| 模型 | 产出 distinct 件号 | 实际明细 |
|---|---|---|
| lantern | **8** | `3001×49 3002×23 3003×6 3004×32 3005×31 3010×48 3622×53 3040b×2` |
| cottage | **8** | `3001×41 3002×10 3005×1 3010×6 3020×1 3021×1 3023×1 3622×1` |
| mecha | **9** | `3001×10 3002×5 3003×3 3004×3 3005×6 3010×12 3022×2 3039×4 3622×3` |

真值端分别是 15 / 18 / 24 种件号。候选表见 `src/core/visual-hull.js:1045-1096`：**砖 7 种形状**（1×1/1×2/1×3/1×4/2×2/2×3/2×4）、**板 5 种形状**（1×1/1×2/2×2/2×3/2×4）、**斜坡 4 件**（`3039`/`15068`/`3040b`/`11477`）。真值需要的 `3710`(1×4 板)、`3795`(2×6 板)、`3031`(4×4 板)、`41539`(8×8 板)、`3036`(8×6 板) **都不在表里**。

### 2.5 体量口径：实心填充 vs 真实空心

| 模型 | 真值占据体素 | 产出占据体素 | 体积倍数 | 真值/包围盒 | 产出/包围盒 | 体素 IoU（最优平移） |
|---|---|---|---|---|---|---|
| lantern | 556 | 3012 | **5.42×** | 0.154 | **0.837** | 0.181 |
| cottage | 869 | 1264 | 1.45× | 0.468 | 0.681 | 0.587 |
| mecha | 576 | 629 | 1.09× | 0.276 | 0.301 | 0.674（平移 [-5,0,-2]） |

lantern 是笼状外壳（真值填充率 15%），产出却是 84% 的实心块——这就是 244 件对 88 件的直接来源。

### 2.6 层厚口径：真值大量 1 片板层，产出几乎没有

| 模型 | 真值 h=1（板类） | 真值 h=3（砖类） | 产出 h=1 | 产出 h=3 |
|---|---|---|---|---|
| lantern | **23** | 65 | **0** | 244 |
| cottage | 8 | 67 | 3 | 59 |
| mecha | **63** | 16 | **2** | 46 |

`fitHullToParts` 的 3 片课程循环（`visual-hull.js:2231-2323`）之后只补顶部余数板（`:2326-2379`，`remainderPlates = Y - 3*⌊Y/3⌋`，lantern 的 Y=36 → **0**），**模型内部的板层（端盖、法兰、裙甲）无任何产出路径**。

### 2.7 课程相位：真值砖层普遍落在 `y%3 == 1`，产出全部是 `y%3 == 0`

| 模型 | `y%3=0` | `y%3=1` | `y%3=2` | 非整数 y |
|---|---|---|---|---|
| lantern | 8 | **72** | 8 | 0 |
| cottage | 1 | **60** | 16 | 0 |
| mecha | 12 | 26 | 30 | **19** |
| lantern/cottage/mecha 产出 | **244 / 62 / 47** | 0 | 0 | 1 |

产出模型的全部课程都从 `y=0` 起每 3 片推进（`:2231`），而实物是「1 片底板 + 从 y=1 起的砖列」。误差是**全局均匀**的（eval-gt 的全局平移投票能吸收），但它把「1 片底板层」这一整类零件从产出里抹掉了，也让 mecha 的 19 个非整数 y（侧装件）完全无从表达。

### 2.8 BOM 约束的真实效果：**不是提升，是退化**

| 模型 | BOM 提供的件数 | 命中（multiset） | 守恒率 `matched/provided` | 缺口 | 富余 | 落在 BOM 之外的产出件 |
|---|---|---|---|---|---|---|
| lantern | 88 | 32 | **0.364** | 65 | 220 | 9（`3002×7`、`3040b×2`） |
| cottage | 77 | 53 | **0.688** | 35 | 33 | 11（`3002×10`、`3021×1`） |
| mecha | 87 | 9 | **0.103** | 93 | 22 | 15（`3002×2 3003×3 3010×6 3622×4`） |

**结论（重要）：BOM 只约束「数量」，不提供「件号可表达性」。** lantern 有 BOM 后 Part+Color F1 从 0.0663 **降到 0**（BOM 把 3001/3622 数量压掉，改铺更多 3005/3004，而真值里那 28 颗 `3062b` 圆砖根本不在候选表内）；mecha 从 0 到 0；只有 cottage 因为真值件号多数在表里才升到 0.1494。且斜坡通道（`fitCourseSlopes`，`:2259`）与兜底填格（`tileRegion`，`:1534-1538`）**完全绕过 BOM**，于是 `3002`/`3040b`/`3021` 被放进已在 BOM 之外的位置。

### 2.9 现有「套组档位评测」为什么没拦住（独立缺陷，B2 必修）

`node tools/bench-model-tiers.mjs --suite` 实测 `validatePassRate = 1`、`meanF1At1Stud = 0.7761`、`budgetOk = true`：

| 样本 | pred | gt | strictF1 | graphF1 |
|---|---|---|---|---|
| cottage | `examples/cottage.brick.json` | `examples/cottage.brick.json` | 1.0000 | 1.0000 |
| 60239 | `examples/60239.brick.json` | `examples/60239.brick.json` | 1.0000 | 1.0000 |
| lantern | `examples/lantern.reconstructed.v10.brick.json` | `examples/lantern.reconstructed.v9.brick.json` | 0.4516 | 0.2391 |
| mecha | `examples/mecha.reconstructed.brick.json` | `examples/mecha.brick.json` | 1.0000 | 1.0000 |

- 4 个档位里 **3 个是「模型与自己比」**（cottage / 60239 同路径；mecha 两个文件的 `parts` 数组逐字相同），只有 lantern 真的在比，而它比的是**被推翻的 v9**（`bench-model-tiers.mjs:329` 的 `pickExisting(['examples/lantern.brick.json','examples/lantern.reconstructed.v9.brick.json'])`，前者不存在）。
- 也就是说：**当前任何「档位评测全绿」都不能证明自动管线零件正确**，这与 §2.1 的 0.00~0.15 是同一件事的两面。

### 2.10 可达上界（为验收目标定标，不是凭感觉写目标）

算法：以真值件的**实体 AABB**（`partBoxes` 的并集包围盒，自动处理 `up` 侧装方向）为检索框，在产出体素占据里做 ±6/±8/±6 平移搜索，统计「检索框被完全覆盖」的真值件数 `reach`；Part+Color 版本再要求「覆盖该 AABB 的全部体素里**多数颜色**等于真值该件的颜色」，得 `reachColor`；再按家族分层给出 `R = reach/gtParts`、`Part-only F1 上界 = 2R/(1+R)`、`连接 F1 上界 = 2·induced/(induced+gtEdges)`，Part+Color 上界同式代入 `Rc = reachColor/gtParts`。

| 模型 | 家族层级 | reach | reachColor | R | **Part-only F1 上界** | **Part+Color F1 上界** | Connection F1 上界 |
|---|---|---|---|---|---|---|---|
| lantern | B1a（+round） | 84/88 | **6/88** | 0.955 | **0.977** | **0.128** | **0.943** |
| cottage | B1b（+round/tile/ridge/door） | 66/77 | **31/77** | 0.857 | **0.923** | **0.574** | **0.642** |
| mecha | B1a | 57/87 | 16/87 | 0.356 | 0.525 | 0.311 | 0.276 |
| mecha | B1c（+jumper/clip/barplate） | 57/87 | 16/87 | 0.517 | 0.682 | 0.311 | 0.410 |
| mecha | B2（+wedge/snot，全家族） | 57/87 | 16/87 | 0.655 | **0.792** | **0.311** | **0.568** |

家族层级定义（供任务复用）：`B1a = rect+slope+round`；`B1b = B1a+tile+ridge+door`；`B1c = B1b+jumper+clip+barplate`；`B2 = 全目录（含 wedge/snot）`。

**这张表的两条关键含义**

1. **几何体素里已经包含了** 96%（lantern）/ 86%（cottage）/ 66%（mecha）真值件的实体范围——所以本计划的主力不是「改进雕刻」，而是「把已有几何翻译成正确的零件」。mecha 的 0.655 上界低于 1.0，缺的正是侧装（snot）与楔形（wedge）这两种需要改变**朝向**而不是改变体素的结构，所以 B1 必须包含 SNOT 通道（否则 mecha 的 Part-only F1 永远卡在 0.68）。
2. **颜色通道本身是独立瓶颈**：lantern 的 Part+Color 上界只有 **0.128**——即使零件 100% 选对、位置 100% 对准，颜色也只能对 6/88 件。原因是 `resolvePlacementColor`（`visual-hull.js:1144-1171`）对每件在其**整个实体体积**上做多数票，而真值里 35 件是 1×1/2×2 圆砖（`3062b`/`3941`/`4032`），它们的体积被相邻件的颜色主导；cottage 的 0.574 与 mecha 的 0.311 同理（大面积板件受相邻层颜色渗透）。**因此 Part+Color F1 的目标只能是「不劣于基线且 ≥ 上界的 40%」，不能按 Part-only 的比例设**——把 Part+Color 当成主 KPI 会把工程师逼去调颜色分（`diff` 只给颜色 5% 权重，本计划也禁止改）。颜色精化（按件做表面取样而非体积票）列为 §11 的后续项，不在本轮目标内。

---

## 3. 根因分解（每条都指到 `file:line`）

### R1 候选表是「12 种矩形 + 4 种斜坡」的封闭集合
`src/core/visual-hull.js:1045-1096`（`BRICK_CANDIDATES_A/B`、`PLATE_CANDIDATES_A/B`，A/B 两份只是把朝向顺序对调以做错缝）+ `:1564-1680`（`fitCourseSlopes` 只产出 `3039`/`15068`/`3040b`/`11477`）。目录里 4609 件里有 239 种矩形砖/板形状，候选表只覆盖 12 种。§2.4 的 8~9 种产出件号就是这张表的上限。即使给全 BOM 也救不回来（§2.8）。

### R2 实心填充：`occ >= 2` 把空心笼变成实心块
`src/core/visual-hull.js:2239-2250`：每个 3 片课程把「占用 ≥ 2 片」的列直接标成 `courseMask=1`，然后整层铺满。对 lantern 这种外壳模型，雕刻体素经过多视角投票后内部被「填实」（`carveVisualHull` 的票选语义就是求交，不可能凭空挖出内部空腔），于是填充率 0.837 vs 真值 0.154。**没有任何一层做过内腔/窗口/门洞的减法。**

### R3 内部板层没有产出路径
`visual-hull.js:2326-2379`：板层只出现在**顶部余数**，且余数为 0 时一块都不产（lantern Y=36 全部是砖）。真值 23 / 8 / 63 件 h=1 的板件（端盖、法兰、裙甲、托板）因此结构性丢失。`SHAPE_CANDIDATE_PARTS`（`src/core/convert/layer-profile.js:839-846`）里虽然写了 `'round-column'`、`'round-core'`，但这些只是**注释提示**，`generateScaffoldCode` 把它们写进脚本注释（`scaffold-plan.js:942-948`）而 **Visual Hull 分支完全不消费**。

### R4 没有任何「零件身份」信号进入自动管线
- `src/core/identify-part.js`（613 行，`buildPartDescriptorIndex` + `identifyPart`）在全仓只被 `src/mcp/server.js:523` 与 `cli/brickkit.mjs:2088` 调用——**自动管线零引用**（`grep identifyPart src/core/visual-hull.js src/core/convert/*.js` 无结果）。
- `observations.json`（`examples/{lantern.v10,mecha}.observations.json` 的 `inventory`）只在 `checkObservations`（`src/core/observations.js:32`）里跟**已建好的模型**做 BOM 对账，不参与拟合。
- `--bom` 只作为 `tileRegion` 的 500 分惩罚（`visual-hull.js:1446-1447`）与重铺的候选过滤（`:1904-1907`），斜坡通道与兜底路径绕过它（§2.8）。

### R5 只有「朝上 1 格网格」一种装配范式
自动管线全仓**没有任何 `up:` / `snot` 的产出**（`grep "up:\|snot" src/core/visual-hull.js src/core/convert/scaffold-plan.js` 为空）。真值里 mecha 的 12 件 snot（`22885`/`30414`/`4070`/`99206`）、6 件 barplate（`48336`，靠底孔反扣）、6 件 clip（`63868`/`60470`）全部无法表达；`41769/41770` 楔形板（`partBoxes` 是 2 盒 L 形，见实测）也没有任何拟合分支。这部分正是 §2.10 里 mecha 上界从 0.68 掉到 0.79 的差额来源。

### R6 课程相位与 1 片底板层被硬编码掉
`visual-hull.js:2231`（从 `c=0`、`yStart=0` 起）× `:2416-2422`（最后只做 `minY` 归零）。实物是「1 片底板 + y=1 起的砖列」（§2.7：lantern 72/88、cottage 60/77 落在 `y%3=1`），并且 mecha 有 19 件非整数 y 的侧装件。产出无法表达相位，于是「同样足印的砖」在真值里是 2×4、在产出里被拆成 2×2+2×2 或合并位置错开——即使家族正确也判不中。

### R7 评测回路没有 Part 级门禁，只有轮廓门禁
- `diff` 权重：几何 0.95 / 颜色 0.05（`src/core/diff.js`），`structuralGate` 只看轮廓/外围/手性——**全部可以在零件全错时通过**（§2.2）。
- `tools/bench-model-tiers.mjs:36-50` 有 `part-id-error`（`strictF1 < 0.8`）分类，但套组样本 3/4 是自比（§2.9），永远不会触发。
- `tools/eval-dataset.mjs` 只校验清单结构，**不计算任何 Part F1**。
- `tools/photo-loop/gates.mjs` 的 `deriveLoopState`（`:148-205`）与 `evaluateExportGate`（`:417`）不含任何零件级指标。
- 后果：任何「轮廓改好一点」的改动都能让所有门禁变绿，而 Part F1 保持 0——这正是 Track B 要拆掉的激励错位。

---

## 4. 目标与非目标

**目标（可度量）**

1. `partAccurate` 模式下，三模型的 **Part-only F1 ≥ 2.10 表上界的 40%**（lantern 用 B1a 上界 0.977、cottage 用 B1b 上界 0.923、mecha 用 B2 上界 0.792）：lantern ≥ **0.391**、cottage ≥ **0.369**、mecha ≥ **0.317**。
2. **Connection F1 ≥ 上界的 15%**：lantern ≥ **0.141**、cottage ≥ **0.096**、mecha ≥ **0.085**。
3. **Part+Color F1 不得劣于基线**，且 ≥ 上界的 40%：lantern ≥ **0.0663**（基线 0.0663，40% 上界只有 0.051，取较大者）、cottage ≥ **0.230**、mecha ≥ **0.124**。**这一条的门槛明显低于目标 1/2**，是刻意的：见 §2.10 第 2 点——颜色是独立瓶颈，本轮只要求「不被零件级改造带坏」。
4. 三个模型的 `validate --seam-audit --motion-audit` 保持 **0 errors**，6 个审计码（`seam-disconnected` / `vertical-through-seam` / `cantilever-single-stud` / `stud-intrusion` / `hinge-overconstrained` / `mech-collision`）全为 0。
5. `diff` 的 `overall.score` 与 `structuralGate` **不得比基线更差**（允许 ≤ 0.02 的噪声，超过即判失败——防止用「零件更准」换「轮廓崩掉」）。
6. `scaleGate` 继续 `ok`（三模型逐轴 ±15% + 体积比 ≥0.55 不变）。
7. BOM 模式（`--bom`）的守恒率 `matched/provided` ≥ **0.90**，且「落在 BOM 之外的产出件」= **0**。

> 上界与目标必须在**同一次** `tools/part-reach-ceiling.mjs` 运行里产出；`bench/fixtures/part-f1-ceilings.v1.json` 是该口径的唯一真源。若实现复算出的上界与此表不同，**先查算法再改表**（B2.1 Step 5）。

**非目标（硬禁止）**

- 不改 `diff` 的任何权重/公式（`src/core/diff.js`、`src/core/diff/*` 是冻结绑定）。
- 不改 `scale-gate.js` 的任何阈值（`DEFAULT_SCALE_TOLERANCE=0.15`、`DEFAULT_MIN_VOLUME_RATIO=0.55` 冻结）。
- 不改 `structuralGate` 的任何门限（0.48 / 0.54 / 0.42 / chiral / structureSim-colorSim）。
- 不为了拿分而放宽 `validate`（零穿模、零审计码是四大红线）。
- 不改 `src/core/core.js`、`src/core/diff.js`、`src/core/diff/*`、`src/core/photo-convert.js`、`src/core/convert/scale-gate.js`、`bench/run-photo-benchmark.mjs`、`test/photo-benchmark.test.mjs`、`docs/photo-benchmark-implementation.md`、三份 `bench/manifests/*.json` —— 这些都被 manifest 冻结为 git blob，改动必须走 `--freeze --accept-input-change` / `--accept-expectation-change` 的人工裁定流程（`bench/run-photo-benchmark.mjs:661-780`），不属于本计划。

---

## 5. 架构与数据契约

### 5.1 新增模块（全部纯函数，零 I/O，不碰被冻结文件）

```
src/core/convert/parts/
  part-catalog-index.js   # 目录 → (kind,h,w,d) 索引；按能力面给候选
  course-phase.js         # 从占据体素 + BOM 估竖直相位、板层位置
  shell-carve.js          # 占据体素 → 壳层占据（内腔/板层剥离）
  surface-classify.js     # 边界格 → 表面类别（slope/round/tile/plate/arch/step）
  fit-parts-accurate.js   # 编排：壳层 + 相位 + 表面 + 候选 → parts（含审计闭环）
  snot-channel.js         # 侧装件的朝向求解（只产出「意图」，坐标交给 builder/snap）
tools/
  part-f1-gate.mjs        # 纯函数：F1 阈值 + 上界双重门禁
  part-reach-ceiling.mjs  # 上界标定（§2.10 算法的可复跑实现）
src/core/convert/vlm/
  observation-schema.js   # observations v2 契约与校验
  propose-parts.js        # observations → 候选零件提案（离线，identify 描述子）
  synthesize-modules.js   # 提案 → builder 模块计划（只调 builder 公共 API）
  live-adapter.js         # 线上 VLM 边界（默认 disabled，pending-live-llm-api）
```

### 5.2 契约 1：`PartFitRequest` / `PartFitResult`（B1 的唯一入口）

```js
/**
 * @typedef {object} PartFitRequest
 * @prop {VoxelGrid} grid               雕刻体素（已含颜色）
 * @prop {{xStuds,zStuds,yPlates}} dims 目标绝对尺寸（与雕刻同源）
 * @prop {object} catalog               合并目录（parts-ldraw + parts 精选）
 * @prop {Map<string,number>|null} bom  剩余库存（null = 无 BOM）
 * @prop {number} shellThickness        壳层厚度（格），默认 1；内部有腔时按证据加厚
 * @prop {number} phaseOffset           y 相位偏移（0|1|2 片），由 course-phase 估计
 * @prop {boolean} allowSnot            是否启用侧装通道（默认 true）
 * @prop {string} partStatus            写入每个件的 status（必须 'inferred'，见 test/visual-hull-contract.test.mjs:85）
 */

/**
 * @typedef {object} PartFitResult  与 fitHullToParts 的返回结构逐字段同形（下游零改动）
 * @prop {Array<object>} parts
 * @prop {object} model
 * @prop {Array<object>} courses
 * @prop {object} stats            必须新增以下字段：
 *   stats.partAccurate = {
 *     familyHistogram: { [family: string]: number },
 *     hollowApplied: boolean,
 *     shellThickness: number,
 *     phaseOffset: number,
 *     plateLayers: number,            // 产出中 h===1 的层数
 *     bom: { provided: number, matched: number, conservationRate: number, outsideBom: number } | null,
 *     audit: { errors: number, structural: number },   // 拟合后 validate 的实测值
 *   }
 */
```

**不变式（实现时必须自检并在 stats 里给出实测值）**

1. 任何两颗件的实体包围盒不重叠（由 `builder` / `validate` 双重把关，不得在拟合期跳过）。
2. 每个件都参与同一刚体连通（`validate` 的 `connectedComponents === 1`）。
3. BOM 模式：`outsideBom === 0` 且 `conservationRate = matched/provided ≥ 0.9`。
4. `parts.every(p => p.status === 'inferred')`。
5. `computeModelSpan(model)` 必须与 `dims` 逐轴一致（沿用 `fitHullToParts` 的 span 不变式，`visual-hull.js:2483-2503`）。

### 5.3 契约 2：`PartF1GateInput` / `PartF1GateVerdict`（B2 的唯一门禁）

```js
/**
 * @typedef {object} PartF1GateInput
 * @prop {object} gtReport                     evaluateAgainstGroundTruth 的返回（tools/eval-gt.mjs）
 * @prop {object} ceilings                     { [model]: { partOnlyMax, partColorMax, connMax } }
 *                                             （由 tools/part-reach-ceiling.mjs 产出并存盘为夹具）
 * @prop {{partOnlyMin:number, partColorMin:number, connMin:number}} floors
 *                                             **绝对下限**（防止上界为 0 时比例门禁失效）
 * @prop {{partOnlyRatio:number, partColorRatio:number, connRatio:number}} ratios
 *                                             相对上界的比例（默认 0.40 / 0.22 / 0.15）
 * @prop {number} regressionTolerance          允许相对上次记录的回落（默认 0）
 */

/**
 * @typedef {object} PartF1GateVerdict
 * @prop {boolean} ok
 * @prop {'part-only-low'|'part-color-low'|'conn-low'|'regression'|'ceiling-missing'|null} code
 * @prop {object} observed   { partOnlyF1, partColorF1, connF1 }
 * @prop {object} required   { partOnlyMin, partColorMin, connMin }   // min(floor, ratio*ceil)
 * @prop {string[]} reasons
 */
```

**语义（必须写进实现注释）**：`ceiling-missing` 一律 `ok:false`（没有上界就不能声称达标，与 `scaleGate.available=false` 不得读成通过同口径）。**上界与下限取 `max` 不够、取 `min` 也不够**——正确口径是 `required = max(floor, ratio * ceiling)`：`floor` 防止「上界很低时比例门禁形同虚设」，`ratio` 防止「上界很高时下限太松」。

### 5.4 契约 3：`ObservationSetV2`（B3 的唯一输入）

```jsonc
{
  "format": "brickbuild-observations",
  "version": "2.0",
  "photos": [{ "id": "ref_xxx", "file": "....jpg", "azimuth": 0, "elevation": 5 }],
  "inventory": [                              // 沿用 v1，向后兼容
    { "feature": "顶部深灰圆筒", "part": ["3941"], "color": 72, "count": [1, 1], "evidence": ["ref_183"] }
  ],
  "surfaces": [                               // 新增：表面断言（B1 的表面分类可直接消费）
    { "id": "roof-left", "kind": "slope", "rot": 90, "region": { "x": [0,8], "y": [18,27], "z": 0 },
      "partHints": ["3037"], "evidence": ["ext_a000_e30"], "confidence": 0.7 }
  ],
  "cavities": [                               // 新增：空腔/门洞断言（壳层挖空的证据）
    { "id": "door", "kind": "through-hole", "region": { "x": [3,6], "y": [0,18], "z": 7 },
      "evidence": ["detail_door_handle"], "confidence": 0.9 }
  ],
  "assemblies": [                             // 新增：模块与朝向（侧装/合页意图）
    { "id": "armor-front", "faces": "+z", "up": "+z", "mountOn": "core", "snot": 0 }
  ]
}
```

**校验规则（`observation-schema.js`）**：`format` 必须精确匹配；`surfaces[].kind` ∈ `slope|cslope|round|tile|plate|arch|step|box`；`cavities[].kind` ∈ `through-hole|recess|hollow`；`region` 每轴 `[min,max]` 整格且 `min<max`；`assemblies[].up` ∈ `+x|-x|+z|-z|+y`，且 `up !== '+y'` 时 `snot` 必须是整数 ≥0（SNOT 层级铁律，见 `AGENTS.md` 红线 1）；任何 `evidence` 不在 `photos[].id` 里 → `obs-evidence-unknown` warning（与 `src/core/observations.js:32` 同口径）。

---

## 6. 并行分工：DeepSeek × MiniMax（文件归属不重叠）

**拆分原则**：DeepSeek 拿**几何/数值**（B1，需要长时间推理与零穿模不变量），MiniMax 拿**契约/度量/集成**（B2 评测门禁、B3 MCP 与 VLM 闭环）。两侧**没有共享可写文件**。

| 文件 | DeepSeek（B1） | MiniMax（B2+B3） | 备注 |
|---|---|---|---|
| `src/core/convert/parts/*.js` | ✅ 独占（新建） | ❌ | |
| `src/core/visual-hull.js` | ✅ 独占 | ❌ | 只加分派与 `partAccurate` 分支 |
| `src/core/convert/vh-diagnose.js` | ✅ 独占 | ❌ | 透传选项 + 候选选择并列时的 tie-break |
| `src/core/convert/scaffold-plan.js` | ✅ 独占 | ❌ | 只改 `visualHullPlan` 分支 |
| `cli/brickkit.mjs` | ✅ 独占 | ❌ | 只加 `--part-accurate` |
| `tools/eval-gt.mjs` | ❌ | ✅ 独占 | 加 `partOnly` 别名 + `--ceilings` 回包 |
| `tools/part-f1-gate.mjs` | ❌ | ✅ 独占（新建） | |
| `tools/part-reach-ceiling.mjs` | ❌ | ✅ 独占（新建） | |
| `tools/bench-model-tiers.mjs` | ❌ | ✅ 独占 | 修自比缺陷 + 接门禁 |
| `tools/eval-dataset.mjs` | ❌ | ✅ 独占 | `--part-f1` |
| `tools/photo-loop/{gates,stages,protocol}.mjs` | ❌ | ✅ 独占 | 只加字段，不改 `LOOP_STATES`/`STAGE_ORDER` |
| `src/mcp/server.js` | ❌ | ✅ 独占 | 新增 2 个工具 + `partAccurate` 入参 |
| `src/core/convert/vlm/*.js` | ❌ | ✅ 独占（新建） | |
| `src/core/observations.js` | ❌ | ✅ 独占 | v2 校验 |
| `test/part-fit-*.test.mjs` | ✅（新建） | ❌ | |
| `test/part-f1-*.test.mjs`、`test/vlm-*.test.mjs` | ❌ | ✅（新建） | |
| `test/visual-hull-contract.test.mjs`、`test/w4-perception-and-l4.test.mjs`、`test/cpu-raster-visual-hull.test.mjs` | ⚠️ 必要时只读修断言，须在 PR 说明理由 | ❌ | 见 §7 约束 |
| `src/core/core.js` / `builder.js` / `photo-convert.js` / `diff.js` / `scale-gate.js` | 🚫 禁改 | 🚫 禁改 | 冻结 / 行数预算见 §7 |

**执行顺序**：`B2.1`（上界工具 + 夹具）→ `B1.1…B1.6`（DeepSeek 全程可与 B2 并行，B2.1 的夹具是 B1 的输入）→ `B2.2…B2.5`（接门禁，可与 B1 并行，但**合并顺序必须在 B1 之后**，否则门禁会让主干变红）→ `B3.*`（依赖 B1 完成）。

---

## 7. 实施硬约束（踩到必红）

1. **行数预算**（`test/m4-optimizations.test.mjs:187-224`，`F22-1`）：`core.js ≤ 1600`（实测 1554）、`builder.js ≤ 2000`（实测 **1999**）、`photo-convert.js ≤ 550`（实测 **549**）、`diff.js ≤ 570`（实测 561）、`tools/photo-loop.mjs ≤ 650`（实测 545）、`src/viewer/main.js ≤ 6300`（实测 6225）。
   → **`builder.js` 与 `photo-convert.js` 连一行都不能加**。B3 必须只调用 builder 既有 API；B1 的选项必须沿 `cli diagOpts → diagnoseConversion(opts) → runVisualHullDiagnosis(opts) → fitHullToParts(opts)` 这条**已存在**的对象透传路径走（`src/core/photo-convert.js:302-312` 与 `src/core/convert/vh-diagnose.js:205` 都是 `opts` 原样下传），**不需要编辑 photo-convert.js**。
2. **门面导出数量必须精确**（`F22-2`，`:257-275`）：`core.js 74`、`builder.js 9`、`photo-convert.js 30`、`diff.js 60`、`tools/photo-loop.mjs 73`。新符号**只能**出现在新模块里，不得从这些门面重导出。
3. **`LOOP_STATES` / `STAGE_ORDER` / `STRUCTURAL_CODES` 是冻结枚举**（`test/photo-loop.test.mjs:96`、`:228` 逐字断言；`STRUCTURAL_CODES` 顺序也被 `:166` 断言）。photo-loop 侧只能**加字段**，不得加第六个状态或第八个阶段。
4. **默认路径逐位不变**：`partAccurate` 缺省 `false`，`fitHullToParts` 默认路径的产出必须与当前完全一致。`test/w4-perception-and-l4.test.mjs:130-168` 断言 `edgeGuided.parts.every(p => p.part === '3004')`、BOM 场景只出 `3004` 且 `used=2/remaining=0`；`test/visual-hull-contract.test.mjs:322` 断言兜底不得用大件按 1×1 记账；`:275` 断言修补单调护栏。这些在默认路径上必须原样通过。
5. **`AGENTS.md` 三副本**（`test/docs-spec-consistency.test.mjs` 逐字比对 `AGENTS.md`/`CLAUDE.md`/`SKILL.md`）：若任务涉及规范文字，只改 `AGENTS.md` 后再三处同步同一份内容。
6. **失败阶段分类阈值不得放宽**（`tools/bench-model-tiers.mjs:44-47`，`strictF1 < 0.8 → part-id-error`）。

---

## 8. 任务分解（每个任务 = 一个可独立验证的提交）

### Phase B2（MiniMax）：Part 级评测门禁

> 执行顺序提示：**Task B2.1 必须第一个做完**——它产出的 `bench/fixtures/part-f1-ceilings.v1.json` 是 B1 的目标定标输入，也是 B2.2~B2.5 门禁的必需参数。B2.2~B2.5 可与 B1 并行开发，但**合并顺序必须在 B1 之后**（否则门禁会让主干变红）。

#### Task B2.1: `tools/part-reach-ceiling.mjs` + 基线夹具

**Files**
- Create: `tools/part-reach-ceiling.mjs`
- Create: `bench/fixtures/part-f1-ceilings.v1.json`
- Create: `test/part-f1-ceiling.test.mjs`

- [ ] **Step 1: 写失败测试**

```js
// test/part-f1-ceiling.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { computeReachCeiling } from '../tools/part-reach-ceiling.mjs';

test('上界工具：完全相同的模型 → R=1、Part F1 上界=1、连接上界=1', async () => {
  const r = await computeReachCeiling({
    truthPath: 'examples/cottage.brick.json',
    occupancyPath: 'examples/cottage.brick.json',   // 拿自己当占据体
    familyTier: 'B2',
  });
  assert.equal(r.reach, r.gtParts);
  assert.equal(r.partOnlyMax, 1);
  assert.equal(r.partColorMax, 1);
  assert.equal(r.connMax, 1);
});

test('上界工具：空占据 → R=0，且不得声称达标', async () => {
  const r = await computeReachCeiling({
    truthPath: 'examples/cottage.brick.json', occupancyPath: null, familyTier: 'B2',
  });
  assert.equal(r.partOnlyMax, 0);
  assert.equal(r.partColorMax, 0);
  assert.equal(r.available, false);
});
```

- [ ] **Step 2: 跑测试确认失败**：`node --test test/part-f1-ceiling.test.mjs` → `ERR_MODULE_NOT_FOUND`
- [ ] **Step 3: 实现**（算法照 §2.10：用 `partBoxes` 的 AABB 做检索框、±6/±8/±6 平移搜索、分层 `familyTier`；`partColorMax` 用「AABB 内体素多数色 === 真值件色」的 `reachColor` 计；连接上界按 `induced/(induced+gtEdges)` 的 F1 口径算；对 `mechanisms` 产生的 articulated 边用与 `eval-gt.mjs:159-180` **相同的规则**构造，避免两套口径）
- [ ] **Step 4: 生成夹具**

```bash
node tools/part-reach-ceiling.mjs --truth examples/lantern.reconstructed.v10.brick.json --occupancy out/_trackb_baseline/lantern.scaffold.brick.json --tier B1a --out bench/fixtures/part-f1-ceilings.v1.json
# cottage --tier B1b / mecha --tier B2 同理，三次写入同一夹具（按 model 键合并）
```

- [ ] **Step 5: 断言夹具数值冻结**（把 §2.10 表写成断言；若实现复算与此表有差异，**先查算法再改表**，不得直接改数字）

```js
test('夹具：三模型上界与 2026-12-04 实测一致', () => {
  const c = JSON.parse(fs.readFileSync('bench/fixtures/part-f1-ceilings.v1.json', 'utf8'));
  assert.equal(c.models.lantern.partOnlyMax, 0.977);
  assert.equal(c.models.cottage.partOnlyMax, 0.923);
  assert.equal(c.models.mecha.partOnlyMax, 0.792);
  // 颜色是独立瓶颈：lantern 只有 0.128，把它当成「零件选对就自动对」会严重高估
  assert.equal(c.models.lantern.partColorMax, 0.128);
  assert.equal(c.models.cottage.partColorMax, 0.574);
  assert.equal(c.models.mecha.partColorMax, 0.311);
  assert.equal(c.models.lantern.connMax, 0.943);
});
```

**Acceptance**：`node --test test/part-f1-ceiling.test.mjs` 全绿；夹具里三模型的 `{reach, reachColor, gtParts, partOnlyMax, partColorMax, connMax, tier, available}` 齐全；`available:false` 路径有测试。

---

### Phase B1（DeepSeek）：零件级拟合

> 所有 B1 任务遵守：新文件只放 `src/core/convert/parts/`；`fitHullToParts` 默认路径逐位不变；每个任务结束跑 `node --test test/part-fit-*.test.mjs test/visual-hull-contract.test.mjs test/w4-perception-and-l4.test.mjs`。

#### Task B1.1: 目录能力索引 `part-catalog-index.js`

**Files**: Create `src/core/convert/parts/part-catalog-index.js`、`test/part-fit-catalog-index.test.mjs`

- [ ] **Step 1: 写失败测试**

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildCatalogIndex, suggestCandidates } from '../src/core/convert/parts/part-catalog-index.js';

const ALL = {
  '3001': { kind: 'brick', size: [4, 2], h: 3 },
  '3710': { kind: 'plate', size: [4, 1], h: 1 },
  '41539': { kind: 'plate', size: [8, 8], h: 1 },
  '3795': { kind: 'plate', size: [6, 2], h: 1 },
  '3062b': { kind: 'round', size: [1, 1], h: 3 },
  '41769': { kind: 'wedge', size: [2, 4], h: 1 },
  '22885': { kind: 'snot', size: [2, 1], h: 5 },
};

test('形状索引按 (kind,h) 分桶，且朝向无关（宽深可互换）', () => {
  const idx = buildCatalogIndex(ALL);
  assert.deepEqual(idx.lookup({ kind: 'plate', h: 1, w: 4, d: 1 }), ['3710']);
  assert.deepEqual(idx.lookup({ kind: 'plate', h: 1, w: 1, d: 4 }), ['3710']); // 同一件，换朝向
  assert.deepEqual(idx.lookup({ kind: 'plate', h: 1, w: 8, d: 8 }), ['41539']);
});

test('suggestCandidates 在 BOM 约束下只返回库存内件号，且空库存返回空表而不是回退', () => {
  const idx = buildCatalogIndex(ALL);
  const withBom = suggestCandidates(idx, { kind: 'plate', h: 1, w: 4, d: 1, bom: new Map([['3710', 2]]) });
  assert.deepEqual(withBom, ['3710']);
  const noStock = suggestCandidates(idx, { kind: 'plate', h: 1, w: 4, d: 1, bom: new Map([['3001', 2]]) });
  assert.deepEqual(noStock, []);          // 明确返回空，不得静默退回无 BOM 模式（§2.8 的 3002/3040b 越界就是这么来的）
});

test('候选排序：面积大者优先，其次件号字典序（确定性）', () => {
  const idx = buildCatalogIndex(ALL);
  const plates = suggestCandidates(idx, { kind: 'plate', h: 1, w: 8, d: 8, bom: null });
  assert.equal(plates[0], '41539');
  assert.deepEqual(plates, [...plates].sort((a, b) => {
    const sa = ALL[a].size[0] * ALL[a].size[1], sb = ALL[b].size[0] * ALL[b].size[1];
    return sb - sa || a.localeCompare(b);
  }));
});

test('索引里 round/wedge/snot 各自成桶，不混进矩形砖板', () => {
  const idx = buildCatalogIndex(ALL);
  assert.deepEqual(idx.lookup({ kind: 'round', h: 3, w: 1, d: 1 }), ['3062b']);
  assert.deepEqual(idx.lookup({ kind: 'wedge', h: 1, w: 2, d: 4 }), ['41769']);
  assert.deepEqual(idx.lookup({ kind: 'brick', h: 3, w: 8, d: 8 }), []);
});
```

- [ ] **Step 2: 跑失败** → `node --test test/part-fit-catalog-index.test.mjs`
- [ ] **Step 3: 实现**：只用 `catalog.parts` 的 `kind`/`size`/`h`（不要 `partBoxes`，索引必须廉价）；对 `size` 做 `[min,max]` 归一；`h` 缺省按 `3`（与 `visual-hull.js:partRect` 同口径）。
- [ ] **Step 4: 跑绿**；`node --test test/part-fit-catalog-index.test.mjs`
- [ ] **Step 5: 用真目录做一次冒烟**（进测试）：`buildCatalogIndex(mergeCatalogParts(ldraw, curated))` 后断言 `lookup({kind:'plate',h:1,w:4,d:1})` 含 `'3710'`、`lookup({kind:'plate',h:1,w:8,d:8})` 含 `'41539'`。

**Acceptance**：4 条测试 + 1 条真目录冒烟全绿；空库存返回 `[]` 而不是回退（这是 §2.8 的直接修复点）。

#### Task B1.2: 竖直相位与板层定位 `course-phase.js`

**Files**: Create `src/core/convert/parts/course-phase.js`、`test/part-fit-course-phase.test.mjs`

- [ ] **Step 1: 写失败测试**

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { estimatePhase, findPlateLayers } from '../src/core/convert/parts/course-phase.js';
import { VoxelGrid } from '../src/core/visual-hull.js';

function slab({ x = 4, z = 4, y = 9, skipY = [] } = {}) {
  const g = new VoxelGrid({ xStuds: x, yPlates: y, zStuds: z });
  for (let py = 0; py < y; py++) {
    if (skipY.includes(py)) continue;
    for (let pz = 0; pz < z; pz++) for (let px = 0; px < x; px++) g.set(px, py, pz, 1);
  }
  return g;
}

test('底部 1 片薄层 + 其上 3 片砖列 → phase = 1', () => {
  // 体素上无法区分「1 片板 + 3 片砖」与「4 片砖」，必须靠 BOM/尺寸证据；
  // 这里用「底部薄层只在 y=0 有且上层厚度模态为 3」的代理判据。
  const r = estimatePhase(slab({ y: 9 }), { yPlates: 9, bom: null });
  assert.equal(r.phase, 0);              // 无证据时保守 = 0（不改既有行为）
  const withEvidence = estimatePhase(slab({ y: 9 }), { yPlates: 9, bom: new Map([['3024', 16]]), thicknessMode: 1 });
  assert.equal(withEvidence.phase, 1);
});

test('phase 只能是 0/1/2，且必须给出 reason', () => {
  for (const bom of [null, new Map(), new Map([['3024', 4]])]) {
    const r = estimatePhase(slab({ y: 9 }), { yPlates: 9, bom });
    assert.ok([0, 1, 2].includes(r.phase));
    assert.equal(typeof r.reason, 'string');
  }
});

test('findPlateLayers：识别内部 1 片整层（上下皆实）', () => {
  const g = slab({ y: 12 });
  // 在 y=4 挖空整层 → 其后 y=4 是 1 片厚间隙，不是板层
  for (let pz = 0; pz < 4; pz++) for (let px = 0; px < 4; px++) g.set(px, 4, pz, 0);
  const layers = findPlateLayers(g, { yPlates: 12 });
  assert.ok(Array.isArray(layers));
  // 全实心时不该凭空报告板层
  assert.deepEqual(findPlateLayers(slab({ y: 12 }), { yPlates: 12 }), []);
});
```

- [ ] **Step 2: 跑失败**
- [ ] **Step 3: 实现**：`estimatePhase` 只在有 BOM/厚度证据时返回非 0（默认 0，保护默认路径）；`findPlateLayers` 用「当前层全实 + 上层有件 + 下层有件 + 该层在真值厚度模态里是 1」的判据，**不得**仅凭「层高 1 片」判定（实心体里任意相邻 1 片都满足）。
- [ ] **Step 4: 跑绿**。
- [ ] **Step 5: 端到端锚定**（进测试）：对 `out/_trackb_baseline/lantern.scaffold.brick.json` 的空间做 `estimatePhase`，断言能给出 `phase ∈ {0,1,2}` 且 `reason` 非空（不要求判对，只要求不崩、不静默）。

**Acceptance**：3 条测试绿；无证据时 `phase === 0`。

#### Task B1.3: 壳层与内腔 `shell-carve.js`

**Files**: Create `src/core/convert/parts/shell-carve.js`、`test/part-fit-shell.test.mjs`

- [ ] **Step 1: 写失败测试**

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { carveShell } from '../src/core/convert/parts/shell-carve.js';
import { VoxelGrid } from '../src/core/visual-hull.js';

function solid(x, y, z) {
  const g = new VoxelGrid({ xStuds: x, yPlates: y, zStuds: z });
  for (let py = 0; py < y; py++) for (let pz = 0; pz < z; pz++) for (let px = 0; px < x; px++) g.set(px, py, pz, 1);
  return g;
}

test('实心 10×10×36 → 1 格壳：内腔被挖空，外壳一格外表面保留', () => {
  const g = solid(10, 36, 10);
  const r = carveShell(g, { thickness: 1, keepBottomPlates: 0 });
  assert.ok(r.removedVoxels > 0);
  assert.equal(r.grid.get(0, 18, 0), 1);      // 外表面仍在
  assert.equal(r.grid.get(5, 18, 5), 0);      // 内部已空
});

test('不得把底面挖空（否则整模悬空，validate 必报）', () => {
  const g = solid(6, 9, 6);
  const r = carveShell(g, { thickness: 1, keepBottomPlates: 1 });
  for (let z = 0; z < 6; z++) for (let x = 0; x < 6; x++) assert.equal(r.grid.get(x, 0, z), 1);
});

test('厚度 2 比厚度 1 少挖', () => {
  const g = solid(10, 36, 10);
  const r1 = carveShell(g, { thickness: 1, keepBottomPlates: 0 });
  const r2 = carveShell(g, { thickness: 2, keepBottomPlates: 0 });
  assert.ok(r2.removedVoxels < r1.removedVoxels);
});

test('非实心输入（真笼状）不应被进一步挖空', () => {
  const g = solid(6, 9, 6);
  for (let py = 1; py < 8; py++) for (let pz = 1; pz < 5; pz++) for (let px = 1; px < 5; px++) g.set(px, py, pz, 0);
  const r = carveShell(g, { thickness: 1, keepBottomPlates: 1 });
  assert.equal(r.removedVoxels, 0);
  assert.equal(r.alreadyHollow, true);
});
```

- [ ] **Step 2: 跑失败**
- [ ] **Step 3: 实现**：6 邻域表面剥离，逐层向里；`keepBottomPlates` 保护最底 N 片；若输入已比「同尺寸实心体的厚壳」薄，直接返回 `alreadyHollow: true`（不二次挖空，避免把真笼状模型挖穿）。
- [ ] **Step 4: 跑绿**
- [ ] **Step 5: 体量回归**（进测试）：`carveShell` 后的占据体素数必须落在真值的 `[0.5×, 2.5×]` 区间内（对 lantern 场景）；若实现后在真模型上得到的倍数仍在 5× 以上，**说明判据错了**，不得改这条测试的区间。

**Acceptance**：4 条测试绿；lantern 场景体积倍数从 5.42× 降到 ≤2.5×。

#### Task B1.4: 表面分类 `surface-classify.js`

**Files**: Create `src/core/convert/parts/surface-classify.js`、`test/part-fit-surface.test.mjs`

- [ ] **Step 1: 写失败测试**（用合成台阶体/圆柱体/楔形体，断言分类与 `kind` 一致）

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { classifySurfaceCells } from '../src/core/convert/parts/surface-classify.js';
import { VoxelGrid } from '../src/core/visual-hull.js';

test('每个外表面格都必须被分类，且类别来自固定枚举', () => {
  const g = new VoxelGrid({ xStuds: 6, yPlates: 9, zStuds: 6 });
  for (let py = 0; py < 9; py++) for (let pz = 0; pz < 6; pz++) for (let px = 0; px < 6; px++) g.set(px, py, pz, 1);
  const r = classifySurfaceCells(g, {});
  const allowed = new Set(['box', 'slope', 'cslope', 'round', 'tile', 'plate', 'arch', 'step']);
  assert.ok(r.cells.length > 0);
  for (const c of r.cells) assert.ok(allowed.has(c.kind), `非法类别 ${c.kind}`);
  assert.equal(r.histogram.box, r.cells.length);   // 纯立方体应当全是 box
});

test('阶梯外轮廓 → 至少一个 step 或 slope 单元格，且带朝向', () => {
  const g = new VoxelGrid({ xStuds: 6, yPlates: 9, zStuds: 6 });
  for (let py = 0; py < 9; py++) {
    const lim = py < 3 ? 6 : py < 6 ? 4 : 2;        // 自下而上逐段收窄 → 阶梯
    for (let pz = 0; pz < lim; pz++) for (let px = 0; px < lim; px++) g.set(px, py, pz, 1);
  }
  const r = classifySurfaceCells(g, {});
  const shaped = r.cells.filter((c) => c.kind === 'slope' || c.kind === 'step');
  assert.ok(shaped.length > 0);
  for (const c of shaped) assert.ok(c.rot === 0 || c.rot === 90 || c.rot === 180 || c.rot === 270);
});
```

- [ ] **Step 2: 跑失败**
- [ ] **Step 3: 实现**：只用局部 6 邻域 + 竖直邻域占用模式（不引入新依赖）；`round` 判据 = 该外表面格所在 2×2 以上方形区域内「四个角都缺」；`tile` 判据 = 该格正上方无占据且四周平整（顶面）——**只作为候选提示**，不直接决定件号。
- [ ] **Step 4: 跑绿**
- [ ] **Step 5: 与目录件号对齐的冒烟**（进测试）：`classifySurfaceCells` 出的 `kind` 必须全部能映射到目录里至少一个件号（通过 B1.1 的索引查表），映射失败即断言失败。

**Acceptance**：2 条测试 + 1 条映射冒烟全绿；`histogram` 之和等于 `cells.length`。

#### Task B1.5: 精确拟合器 `fit-parts-accurate.js`

**Files**: Create `src/core/convert/parts/fit-parts-accurate.js`、`src/core/convert/parts/snot-channel.js`、`test/part-fit-accurate.test.mjs`

- [ ] **Step 1: 写失败测试**（核心不变式，先写不变量再写效果）

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fitPartsAccurate } from '../src/core/convert/parts/fit-parts-accurate.js';
import { VoxelGrid } from '../src/core/visual-hull.js';
import { validate, mergeCatalogParts } from '../src/core/core.js';

const CAT = { parts: mergeCatalogParts(
  JSON.parse(fs.readFileSync('catalog/parts-ldraw.json', 'utf8')).parts,
  JSON.parse(fs.readFileSync('catalog/parts.json', 'utf8')).parts,
) };

function box(x, y, z) {
  const g = new VoxelGrid({ xStuds: x, yPlates: y, zStuds: z });
  for (let py = 0; py < y; py++) for (let pz = 0; pz < z; pz++) for (let px = 0; px < x; px++) g.set(px, py, pz, 1);
  return g;
}

test('不变式：零错误零审计码、单一刚体、status 全 inferred', () => {
  const r = fitPartsAccurate(box(8, 12, 8), { catalog: CAT, dims: { xStuds: 8, yPlates: 12, zStuds: 8 } });
  const v = validate(r.model, CAT, { seamAudit: true });
  assert.equal(v.errors.length, 0, JSON.stringify(v.errors.slice(0, 3)));
  for (const code of ['seam-disconnected', 'vertical-through-seam', 'cantilever-single-stud', 'stud-intrusion']) {
    assert.equal(v.warnings.filter((w) => w.code === code).length, 0, code);
  }
  assert.equal(v.stats.connectedComponents, 1);
  assert.ok(r.parts.every((p) => p.status === 'inferred'));
  assert.equal(r.stats.partAccurate.hollowApplied, true);
});

test('板层：h=1 的板件必须真的出现在产出里（当前管线为 0）', () => {
  const r = fitPartsAccurate(box(8, 12, 8), { catalog: CAT, dims: { xStuds: 8, yPlates: 12, zStuds: 8 }, forcePlateLayers: [3] });
  assert.ok(r.stats.partAccurate.plateLayers >= 1);
  assert.ok(r.parts.some((p) => (CAT.parts[p.part]?.h ?? 3) === 1));
});

test('BOM 硬约束：库存之外一件都不出，且守恒率 ≥ 0.9', () => {
  const bom = new Map([['3001', 4], ['3020', 2], ['3005', 8]]);
  const r = fitPartsAccurate(box(8, 12, 8), { catalog: CAT, dims: { xStuds: 8, yPlates: 12, zStuds: 8 }, bom });
  for (const p of r.parts) assert.ok(bom.has(p.part), `越界件 ${p.part}`);
  assert.equal(r.stats.partAccurate.bom.outsideBom, 0);
  assert.ok(r.stats.partAccurate.bom.conservationRate >= 0.9, String(r.stats.partAccurate.bom.conservationRate));
});

test('确定性：同一输入跑两次产出逐字相同', () => {
  const a = fitPartsAccurate(box(6, 9, 6), { catalog: CAT, dims: { xStuds: 6, yPlates: 9, zStuds: 6 } });
  const b = fitPartsAccurate(box(6, 9, 6), { catalog: CAT, dims: { xStuds: 6, yPlates: 9, zStuds: 6 } });
  assert.equal(JSON.stringify(a.parts), JSON.stringify(b.parts));
});
```

- [ ] **Step 2: 跑失败**
- [ ] **Step 3: 实现**：编排顺序 = `carveShell` → `estimatePhase`/`findPlateLayers` → 逐层「用 B1.1 索引取候选 → 沿用 `tileRegion` 的错缝评分（可 import 既有 `tileRegion`，它是导出的）→ BOM 硬过滤（不在库存的候选直接剔除，**兜底也必须过滤**）」→ `classifySurfaceCells` 把表面格替换为对应家族件 → `snot-channel` 处理 `up !== '+y'` 的候选（只产出 `{part, at, up, snot}` 意图，坐标由 `builder.place` 求解，**禁止手算**）→ 最后 `validate` 闭环（沿用 `visual-hull.js:2036` 的 `repairModelSeamsAndConnectivity` 单调护栏思路，但只能**接受不恶化**的改动）。
- [ ] **Step 4: 跑绿**
- [ ] **Step 5: 真模型冒烟**（进测试，慢测试可加 `{ skip: !process.env.BRICKKIT_SLOW }`）：对 three truth 的包围盒做成实心体 → `fitPartsAccurate` → 断言 `validate` 0E、`connectedComponents === 1`、`partAccurate.bom.outsideBom === 0`（有 BOM 时）。

**Acceptance**：4 条不变量测试绿；真模型冒烟 0E / 单连通；产出含 h=1 板件；BOM 守恒 ≥0.9 且越界为 0。

#### Task B1.6: 接入管线（默认关闭）

**Files**: Modify `src/core/visual-hull.js`（只加分派）、`src/core/convert/vh-diagnose.js`（透传 + tie-break）、`src/core/convert/scaffold-plan.js`（`visualHullPlan` 分支透传）、`cli/brickkit.mjs`（`--part-accurate`）；Create `test/part-fit-pipeline.test.mjs`

- [ ] **Step 1: 写失败测试**

```js
// test/part-fit-pipeline.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = process.cwd();
const cli = (args) => spawnSync(process.execPath, [path.join(ROOT, 'cli/brickkit.mjs'), ...args], { cwd: ROOT, encoding: 'utf8', timeout: 300000 });

test('默认路径不带 partAccurate（回包 must not advertise it）', () => {
  const r = cli(['scaffold', '--photos', 'bench/fixtures/cottage.bench.photos.json', '--dir', 'bench/fixtures/cottage-photos',
    '--dims', '8x8x29', '-o', 'out/_tmp-pf/gen-c.mjs', '--model-out', 'out/_tmp-pf/c.brick.json']);
  const j = JSON.parse(r.stdout);
  assert.equal(j.partAccurate, undefined);
});

test('--part-accurate 进入 Visual Hull 拟合并回包 partAccurate 摘要', () => {
  const r = cli(['scaffold', '--photos', 'bench/fixtures/cottage.bench.photos.json', '--dir', 'bench/fixtures/cottage-photos',
    '--dims', '8x8x29', '--part-accurate', '-o', 'out/_tmp-pf/gen-c2.mjs', '--model-out', 'out/_tmp-pf/c2.brick.json']);
  const j = JSON.parse(r.stdout);
  assert.equal(j.ok, true);
  assert.equal(j.partAccurate?.enabled, true);
  assert.ok(j.partAccurate?.familyHistogram);
  assert.equal(j.scaleGate.ok, true);
});
```

- [ ] **Step 2: 跑失败**
- [ ] **Step 3: 实现分派**（`visual-hull.js` 内，`fitHullToParts` 入口处）：

```js
// 位置：fitHullToParts 开头（现有 bomBudget / colorBuf 之后）
// 默认 false：既有 12 条 visual-hull 契约测试与 W4.3 全部走原路径，逐位不变。
if (opts.partAccurate === true) {
  return fitPartsAccurate(voxelGrid, {
    catalog: cat, name, dims: { xStuds: X, zStuds: Z, yPlates: Y },
    bom: bomInitial, colorBuf, defaultColor, partStatus: opts.status || 'inferred',
    useSlopes, edgeGuided, edgeGradient: externalEdgeGuide,
  });
}
```

并在 `vh-diagnose.js:205` 的 `fitHullToParts` 调用里加 `...(opts.partAccurate === true ? { partAccurate: true } : {})`；`chooseVisualHullCandidate` 的并列 tie-break 追加「`fitResult.stats.partAccurate.audit.structural` 更少者优先」，**不改** `vh-scale-policy.js` 的既有排序键（那是 §2.10 的尺度防线）。

- [ ] **Step 4: 跑绿**（含既有 12 条契约测试，必须全绿）
- [ ] **Step 5: 三模型端到端基线复测**

```bash
for m in lantern cottage mecha; do
  node cli/brickkit.mjs scaffold ... --part-accurate --model-out out/_trackb_baseline/$m.pa.brick.json > out/_trackb_baseline/$m.pa.log.json
  node out/_trackb_baseline/gen-$m.mjs   # 或对应 pa 脚本
  node tools/eval-gt.mjs out/_trackb_baseline/$m.pa.brick.json --gt <truth> --pretty
  node cli/brickkit.mjs validate out/_trackb_baseline/$m.pa.brick.json --seam-audit --motion-audit
  node cli/brickkit.mjs diff out/_trackb_baseline/$m.pa.brick.json --photos ... --dir ... --out-dir out/_trackb_baseline/diff-$m-pa
done
```

**Acceptance**：默认路径回包不含 `partAccurate` 字段且既有测试全绿；`--part-accurate` 三模型 0E、6 审计码全 0、`scaleGate.ok`；§4 目标 1~4 至少达标（未达标不得把目标改小，先查 R1~R7 哪条没落地）。

---

### Phase B2（MiniMax）：Part 级评测门禁

> Task B2.1 已在上文（§8 开头）作为第一个任务给出——它必须先完成。以下 B2.2~B2.5 可与 B1 并行开发，但**合并顺序必须在 B1 之后**（否则门禁会让主干变红）。

#### Task B2.2: `eval-gt` 的部分级别别名与回包稳定化

**Files**: Modify `tools/eval-gt.mjs`（新增字段，不改既有字段）；Modify `test/eval-gt-and-tiers.test.mjs`（**追加**断言，不改既有）

- [ ] **Step 1: 追加失败测试**

```js
test('W5.1b: partIdentity 同时给出 colorAgnostic 与 partOnly 别名（同一份数字）', () => {
  const r = evaluateAgainstGroundTruth(makeTruthTower(), makeTruthTower(), CAT, {});
  assert.equal(r.partIdentity.partOnly.f1, r.partIdentity.colorAgnostic.f1);
  assert.equal(r.partIdentity.partOnly.precision, r.partIdentity.colorAgnostic.precision);
  assert.equal(r.partIdentity.partOnly.recall, r.partIdentity.colorAgnostic.recall);
});
```

- [ ] **Step 2: 跑失败**
- [ ] **Step 3: 实现**：`partIdentity: { strict, colorAgnostic, partOnly: colorAgnostic, ...(equivAdjusted) }`，**同一对象引用即可**（纯别名，不重算，避免两套数字漂移）；在文件头注释写明「`partOnly` 是 `colorAgnostic` 的别名，二者必须永远相等」。
- [ ] **Step 4: 跑绿**（`node --test test/eval-gt-and-tiers.test.mjs`）

**Acceptance**：别名与原名逐字段相等；既有断言一条不改。

#### Task B2.3: 修 `bench-model-tiers` 套组自比缺陷 + 接 Part 门禁

**Files**: Modify `tools/bench-model-tiers.mjs`；Modify `test/eval-gt-and-tiers.test.mjs`（追加）

- [ ] **Step 1: 追加失败测试**

```js
test('P4: 套组样本不得把模型与自己比（cottage/60239/mecha 必须各有非自比真值）', async () => {
  const bench = await runPlaybookSuiteBenchmark({ maxCallsPerSample: 6, maxTimeMs: 60000 });
  for (const s of bench.samples || []) {
    assert.notEqual(s.pred, s.gt.gtPath, `${s.id} 的 pred 与 gt 是同一路径（自比，F1 恒为 1）`);
  }
});

test('P4: 套组必须回包 part-only F1 与连接 F1，且门禁结论与数字一致', async () => {
  const bench = await runPlaybookSuiteBenchmark({ maxCallsPerSample: 6, maxTimeMs: 60000 });
  assert.ok(Number.isFinite(bench.meanPartOnlyF1));
  assert.ok(Number.isFinite(bench.meanGraphF1));
  for (const s of bench.samples || []) {
    assert.ok(Number.isFinite(s.gt.partOnlyF1));
    if (s.gt.partOnlyF1 < 0.8) assert.equal(s.failureStage, 'part-id-error');
  }
});
```

- [ ] **Step 2: 跑失败**
- [ ] **Step 3: 实现**
  - `suiteSpecs`（`:317-337`）逐条换成「真值真实存在且**不与 pred 同路径**」的组合：
    - cottage：`pred: examples/cottage.brick.json` → 改用 `tools/part-f1-gate.mjs` 的回归样本 `out/` 下 `--part-accurate` 产物**或**在 `examples/` 新增一份 `cottage.reconstructed.brick.json`；若两者都没有，则该样本必须显式标 `status: 'pending-truth-model'` 并计入 `meanPartOnlyF1` 的分母之外（**不得**用自比凑数）。
    - 60239：同上原则（现无独立重建产物 → 标 pending）。
    - lantern：`gtPath` 改为 `examples/lantern.reconstructed.v10.brick.json`（`examples/lantern.brick.json` 不存在、v9 已被 v10 推翻）。
    - mecha：`pred` 用 `examples/mecha.reconstructed.brick.json`、`gt` 用 `examples/mecha.brick.json`——实测两者 `parts` 逐字相同（详见 §2.9），**必须**把 pred 换成真实重建产物，否则这条仍是自比；在注释里写明这一点。
  - 汇总新增 `meanPartOnlyF1` / `meanGraphF1`，并把 `partOnlyF1` 写进 `sample.gt`。
  - `classifyFailureStage` 阈值**不动**（`strictF1 < 0.8 → part-id-error`）。
- [ ] **Step 4: 跑绿**；`node tools/bench-model-tiers.mjs --suite` 的 `samples[].failureStage` 必须与 F1 自洽（§2.9 的表在修完后应当出现 `part-id-error`，而不是清一色 `ok`）。

**Acceptance**：非自比断言通过；`meanPartOnlyF1` 在报告里可读；`failureStage` 与数字自洽。

#### Task B2.4: `tools/part-f1-gate.mjs` + 接入 `eval-dataset --part-f1`

**Files**: Create `tools/part-f1-gate.mjs`、`test/part-f1-gate.test.mjs`；Modify `tools/eval-dataset.mjs`（新增 `--part-f1`）、`test/eval-dataset.test.mjs`（若存在则追加；否则新建）

- [ ] **Step 1: 写失败测试**（§5.3 契约逐条）

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluatePartF1Gate } from '../tools/part-f1-gate.mjs';

const report = (partOnly, partColor, conn) => ({
  partIdentity: { colorAgnostic: { f1: partOnly }, strict: { f1: partColor } },
  connectionGraph: { overall: { f1: conn } },
});

test('上界缺失 → ok:false / code:ceiling-missing（不得读成通过）', () => {
  const v = evaluatePartF1Gate({ gtReport: report(1, 1, 1), ceilings: null, floors: { partOnlyMin: 0.3, partColorMin: 0.2, connMin: 0.1 }, ratios: {} });
  assert.equal(v.ok, false);
  assert.equal(v.code, 'ceiling-missing');
});

test('required = max(floor, ratio*ceiling)：上界低时由 floor 兜底', () => {
  const v = evaluatePartF1Gate({
    gtReport: report(0.31, 0.25, 0.11),
    ceilings: { partOnlyMax: 0.2, partColorMax: 0.2, connMax: 0.2 },
    floors: { partOnlyMin: 0.3, partColorMin: 0.2, connMin: 0.1 },
    ratios: { partOnlyRatio: 0.4, partColorRatio: 0.22, connRatio: 0.15 },
  });
  assert.equal(v.required.partOnlyMin, 0.3);
  assert.equal(v.ok, true);
});

test('上界高时由 ratio 抬门槛', () => {
  const v = evaluatePartF1Gate({
    gtReport: report(0.35, 0.2, 0.1),
    ceilings: { partOnlyMax: 0.977, partColorMax: 0.97, connMax: 0.94 },
    floors: { partOnlyMin: 0.3, partColorMin: 0.2, connMin: 0.1 },
    ratios: { partOnlyRatio: 0.4, partColorRatio: 0.22, connRatio: 0.15 },
  });
  assert.equal(v.required.partOnlyMin, 0.3908);
  assert.equal(v.ok, false);
  assert.equal(v.code, 'part-only-low');
});

test('回落检测：低于上次记录超过容差即 regression', () => {
  const v = evaluatePartF1Gate({
    gtReport: report(0.5, 0.4, 0.2),
    ceilings: { partOnlyMax: 1, partColorMax: 1, connMax: 1 },
    floors: { partOnlyMin: 0.3, partColorMin: 0.2, connMin: 0.1 },
    ratios: { partOnlyRatio: 0.4, partColorRatio: 0.22, connRatio: 0.15 },
    previous: { partOnlyF1: 0.55 }, regressionTolerance: 0,
  });
  assert.equal(v.ok, false);
  assert.equal(v.code, 'regression');
});
```

- [ ] **Step 2: 跑失败**
- [ ] **Step 3: 实现**（纯函数，零 I/O；`required` 保留 4 位小数；`reasons` 逐条可读）
- [ ] **Step 4: 跑绿**
- [ ] **Step 5: 接 `eval-dataset`**：`--part-f1 <report.json> --ceilings <fixture> [--floors a,b,c]` 时把 verdict 写进 `--report` 输出与人类可读摘要；退出码沿用现规则（`--strict` 且 verdict 不通过 → 1）。

**Acceptance**：4 条门禁测试绿；`eval-dataset --part-f1` 能对一份 `eval-gt` 报告给出 ok/false 与 code；`ceiling-missing` 绝不返回 ok。

#### Task B2.5: photo-loop 记录并拦截 Part 级回落

**Files**: Modify `tools/photo-loop/{gates,stages,protocol}.mjs`；Modify `test/photo-loop.test.mjs`（追加）；Create `test/part-f1-loop.test.mjs`

- [ ] **Step 1: 写失败测试**

```js
test('photo-loop：diagnose 阶段把 partF1 写进 run.json，且缺失时明确标 null（不得冒充 0 通过）', async () => {
  // 走既有的 createLoopContext 夹具（照 test/photo-loop.test.mjs 的搭法）
  // 断言：run.summary.partF1 === null 或 { partOnlyF1, partColorF1, connF1, gate }
});
test('photo-loop：exportGate 在重建产物 Part F1 低于门槛时拒绝导出，并给出 part-f1-low 原因', () => {
  // evaluateExportGate({ ..., partF1: { ok: false, code: 'part-only-low' } }) → passed === false
});
```

- [ ] **Step 2: 跑失败**
- [ ] **Step 3: 实现**：`stages.js` 的 `stageDiagnose`（`:373`）在存在真值绑定时调用 `evaluatePartF1Gate` 并把结果写进 `diagnose.partF1`；`gates.js` 的 `evaluateExportGate`（`:417`）新增可选入参 `partF1`，`passed === false` 时 `reasons.push('零件级还原低于门槛：...')`；`deriveLoopState` **不加新状态**（枚举冻结），继续复用 `validation-failed`/`pending-confirmation`。`protocol.mjs` 的 `SUMMARIES` 只加字段。
- [ ] **Step 4: 跑绿**（含 `test/photo-loop.test.mjs` 既有全部断言：`LOOP_STATES` 五值、`STAGE_ORDER` 七阶段逐字不变）

**Acceptance**：run.json 有 `partF1` 字段；低于门槛时导出被拒且理由可读；枚举与阶段表逐字不变。

---

### Phase B3（MiniMax，依赖 B1 完成）

#### Task B3.1: observations v2 契约

**Files**: Create `src/core/convert/vlm/observation-schema.js`、`test/vlm-observation-schema.test.mjs`；Modify `src/core/observations.js`（接受 v2，v1 行为不变）

- [ ] **Step 1: 写失败测试**：§5.4 的每条校验规则一条测试（`obs-evidence-unknown`、`region` 越界、`snot` 非整数、`up` 非法枚举、v1 输入仍通过）。
- [ ] **Step 2: 跑失败** → **Step 3: 实现** → **Step 4: 跑绿**。
- [ ] **Step 5: 真清单冒烟**（进测试）：`examples/mecha.observations.json`（v1 结构、含 `inventory`）必须原样通过 v2 校验器（向后兼容），且 `examples/lantern.observations.v10.json` 的 `inventory` 与模型 BOM 对账结论与现状一致。

**Acceptance**：校验器对 v1/v2 都给出稳定 verdict；非法输入全部有专属 code。

#### Task B3.2: observations → 候选零件提案（离线）

**Files**: Create `src/core/convert/vlm/propose-parts.js`、`test/vlm-propose-parts.test.mjs`

- [ ] **Step 1: 写失败测试**

```js
test('inventory 的候选件号全部来自目录；未知件号报 catalog-missing 而不是丢弃', () => {
  const r = proposeParts({ format: 'brickbuild-observations', version: '2.0', photos: [{ id: 'p1' }],
    inventory: [{ feature: 'x', part: ['3941', '99999'], color: 72, count: [1, 1], evidence: ['p1'] }] }, CAT);
  assert.ok(r.proposals.some((p) => p.part === '3941'));
  assert.ok(r.warnings.some((w) => w.code === 'catalog-missing' && w.part === '99999'));
});

test('surfaceHints 必须能映射到目录件号，映射不到时降级为形状提示（不静默丢）', () => {
  const r = proposeParts({ ...base, surfaces: [{ id: 's', kind: 'slope', rot: 90, partHints: ['3037', '00000'] }] }, CAT);
  assert.ok(r.proposals.some((p) => p.part === '3037'));
  assert.ok(r.shapeHints.some((h) => h.kind === 'slope' && h.rot === 90));
});
```

- [ ] **Step 2: 跑失败** → **Step 3: 实现**（纯函数：只做「观察 → 候选」，不碰坐标）→ **Step 4: 跑绿**。
- [ ] **Step 5: 离线确定性**：对同一输入跑两次，`JSON.stringify` 相同（进测试）。

**Acceptance**：未知件号有专属 warning 不丢；确定性测试通过。

#### Task B3.3: 提案 → builder 模块合成（只调公共 API）

**Files**: Create `src/core/convert/vlm/synthesize-modules.js`、`test/vlm-synthesize.test.mjs`

- [ ] **Step 1: 写失败测试**

```js
test('契约：合成器只通过 createBuilder 的公共方法落件，且不手算坐标', () => {
  // 断言的实现方式是**静态**的：读源码，禁止出现 /at:\s*\[/ 之外的手写数值坐标常量表，
  // 且必须 import createBuilder。这条比运行时断言更能防回退。
});

test('SNOT 层级：第一层侧装 snot=0，第二层 snot=1', () => {
  // 用 4733 + 两块 3023 的合成场景，断言产出 parts 的 snot 值序列 [0, 1]
});

test('合成结果 validate 0E 且单连通（含侧装件的模型）', () => {});
```

- [ ] **Step 2: 跑失败** → **Step 3: 实现**（`createBuilder` + `b.place`/`b.add(on: ...)`；朝向转换只用 `4733`/`11211`/`87087`/`99780`/`99781`/`36840`，与 `AGENTS.md` 红线 2 一致）→ **Step 4: 跑绿**。
- [ ] **Step 5: 与 B1 对齐**：合成出的模块必须能被 B1.5 的 `fitPartsAccurate` 当作「表面断言」消费（同一份 `surfaces` 输入），端到端跑一次 cottage 的 `roof-left` 斜坡模块。

**Acceptance**：静态断言（无手算坐标）+ SNOT 层级 + validate 0E 三条全绿。

#### Task B3.4: MCP 新工具与入参

**Files**: Modify `src/mcp/server.js`（新增 `part_f1_gate` / `observations_propose_parts` 两个工具，`scaffold_generate` 加 `partAccurate`）；Modify `test/edit-and-mcp.test.mjs`（追加 required-tool 列表项与调用断言）

- [ ] **Step 1: 追加失败测试**：`tools/list` 包含两个新工具名；`scaffold_generate({ partAccurate: true })` 回包带 `partAccurate` 摘要；`part_f1_gate` 对缺上界输入返回 `ok:false / ceiling-missing`。
- [ ] **Step 2: 跑失败** → **Step 3: 实现**（工具数从 37 → 39，`test/edit-and-mcp.test.mjs:153-162` 的 required 列表是 `has()` 断言，追加不破坏既有）→ **Step 4: 跑绿**。

**Acceptance**：MCP 端两个新工具可用；`scaffold_generate` 的 `partAccurate` 与 CLI 语义一致（同一回包字段名）。

#### Task B3.5: 线上 VLM adapter 边界（诚实 pending）

**Files**: Create `src/core/convert/vlm/live-adapter.js`、`test/vlm-live-adapter.test.mjs`

- [ ] **Step 1: 写失败测试**：默认 `enabled === false` 且返回 `{ status: 'pending-live-llm-api' }`；注入 fake adapter 时走同一契约；**任何**路径都不得产生「未实测却声称通过」的 verdict（断言 `verdict.ok === false` 当 `status === 'pending-live-llm-api'`）。
- [ ] **Step 2~4**：常规 TDD 闭环。

**Acceptance**：无凭据时恒 `pending-live-llm-api` 且 `ok:false`；有 fake adapter 时契约通过。

---

## 9. 验收流程（合并前必须全跑）

```bash
# 1) 三个模型 × {默认, --part-accurate} × {无 BOM, 有 BOM} = 12 次，逐次记录
node cli/brickkit.mjs scaffold ... && node <生成的脚本> && node tools/eval-gt.mjs ... --gt <truth>
node cli/brickkit.mjs validate <model> --seam-audit --motion-audit      # 必须 0E / 6 码全 0
node cli/brickkit.mjs diff <model> --photos ... --out-dir ...          # score 不回落 > 0.02，gate 不退化
node cli/brickkit.mjs convert-diagnose <model> --photos ... --dir ...   # thicknessMismatch / 悬臂等告警不得新增

# 2) Part 门禁
node tools/part-reach-ceiling.mjs ... --out bench/fixtures/part-f1-ceilings.v1.json
node tools/part-f1-gate.mjs <eval-gt-report.json> --ceilings bench/fixtures/part-f1-ceilings.v1.json --pretty

# 3) 回归
node --test test/part-fit-*.test.mjs test/part-f1-*.test.mjs test/vlm-*.test.mjs
node --test test/visual-hull-contract.test.mjs test/w4-perception-and-l4.test.mjs test/cpu-raster-visual-hull.test.mjs test/scaffold-absolute-scale.test.mjs
node --test test/eval-gt-and-tiers.test.mjs test/photo-loop.test.mjs test/m4-optimizations.test.mjs
npm test                     # 全量（186 个文件 / 约 1899 条）
npm run test:e2e             # 15 条 E2E
node bench/run-photo-benchmark.mjs --manifest bench/manifests/{cottage,mecha,lantern-gt}.v1.json --only hash   # 三份冻结基准必须仍 hash ok（证明没碰冻结文件）
```

**硬性判定**：任何一项不达标即不合并；**禁止**通过调低 §4 的目标、调低门禁 `floor`、扩大 `diff` 的颜色权重来「达标」。

---

## 10. 风险与回滚

| 风险 | 触发信号 | 处置 |
|---|---|---|
| 壳层挖空导致整模悬空/断连 | `validate` 出现 `floating` / `connectedComponents > 1` | 回退到「只在有 `cavities` 证据或体积倍数 > 2× 时才挖」的保守模式；`shell-carve.js` 的 `alreadyHollow` 分支是兜底 |
| 表面分类误判把砖换成斜坡，轮廓分掉 > 0.02 | `diff` 回落 | 关掉 `surfaceHints` 的单层替换，改「只作候选提示、不直接决定件号」；`partAccurate` 是 flag，整体回滚零成本 |
| BOM 硬过滤导致大面层铺不满 | `tileRegion` 返回留空 → `validate` 报未覆盖 | 硬过滤 + 明确失败（`stats.partAccurate.bom.structuralCoverage`），**不得**静默回退到无 BOM（§2.8 的越界件就是静默回退的产物） |
| mecha 的 SNOT 求不出合法坐标 | `studs_intrusion` / `validate` error | `snot-channel` 只产出意图，坐标交给 `builder.place`；求不出就降级为「朝上件 + 记录 `snotUnresolved`」，不硬塞 |
| 行数预算爆 | `test/m4-optimizations.test.mjs` F22-1 红 | 新逻辑一律进 `src/core/convert/parts/` 与 `src/core/convert/vlm/`；`builder.js`（1999/2000）与 `photo-convert.js`（549/550）禁改 |
| 冻结基准失效 | `--only hash` 非 0 | 说明误改了冻结文件，回滚该改动；确需改走 `--freeze --accept-input-change` 人工裁定（不在本计划范围） |

**回滚方式**：`partAccurate` 默认关闭 → 去掉 flag 即回到今天的行为；`tools/part-f1-gate.mjs` 与 `tools/part-reach-ceiling.mjs` 是纯新增，删除即回滚；photo-loop 只加字段，旧 run.json 仍可读（缺字段读作 `null`）。

---

## 11. 本轮不做、但已定位的后续项（写下来防止被当成「已完成」）

| 项 | 现状证据 | 为什么不在本轮 |
|---|---|---|
| 颜色按「表面取样」而非体积票 | `resolvePlacementColor`（`visual-hull.js:1144-1171`）在整件体积上投票；§2.10 的 `partColorMax` = 0.128 / 0.574 / 0.311 | 它属于感知通道，与零件级几何改造正交；混进来会让「Part-only 是否提升」这个主信号被颜色噪声掩盖 |
| 雕刻阶段的内腔/门洞减法 | `carveVisualHull` 按票选求交（`visual-hull.js:808+`），不可能凭空挖出内部空腔；§2.5 的 lantern 5.42× 体积主要靠 B1.3 在后处理里剥壳 | 改雕刻会动 `align`/`minVoteRatio` 的既有尺度防线（`vh-scale-policy.js`），与 Track A 的成果冲突 |
| `bench/manifests/*.json` 增加 Part F1 期望 | 三份 manifest 已冻结 `code.*`/`expectation.*` 外部锚 | 改它必须走 `--freeze --accept-expectation-change` 人工裁定（`bench/run-photo-benchmark.mjs:661-780`），且会重算 `expectationDigest`；本计划用独立的 `tools/part-f1-gate.mjs` + 夹具替代 |
| 真实照片的 `observations v2` 全量采集 | 目前 `examples/*.observations.json` 只有 `inventory`（v1），`surfaces`/`cavities`/`assemblies` 尚无任何真实样本 | 采集是人工/标注工作，不是代码任务；B3 的契约与离线闭环先落地，标注后即可直接消费 |

---

## 12. 参考

- 既有计划格式与 TDD 骨架：`docs/superpowers/plans/2026-12-03-auto-scale-fix.md`、`docs/superpowers/plans/2026-12-03-holdout-framework.md`
- 四大红线与换员防锚定协议：`AGENTS.md`（`CLAUDE.md`/`SKILL.md` 为同步副本）
- 视觉对账口径：`src/core/diff/attribution.js`、`src/core/convert/scale-gate.js`（**只读**）
- 逐件评测口径：`tools/eval-gt.mjs:371-469`
- 量纲验收哲学（「`available:false` 不是通过」）：`src/core/convert/scale-gate.js` 头注释
- 本轮基线原始产物（不入库，`out/` 已 gitignore）：`out/_trackb_baseline/`（`*.scaffold*.brick.json`、`*.eval.json`、`*.bom.json`、`summary.json`、`report.json`）
