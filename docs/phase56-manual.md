# Phase 56D — LEGO 11001「Easy Building」小洋房 官方图纸独立样本

> 目标：从 LEGO 官网公开说明书里选一套**此前未纳入开发基准**的小套装，逐页按图转录一个**完整独立小模型**，
> 用 BrickKit 的 builder + 目录 + 验证重新搭出来，并把转录结果作为可离线核对的图纸真值
> （`brickkit-instructions-gt/1`）交给通用核对器 `tools/bench-instructions.mjs` 核对。
> 本样本不碰 31099 / 31100 / 60239 等旧例，也不修改通用核对器。
>
> **本次（协调消息后）按独立复核 `out/phase56/review-11001/report.md` 与 `.tmp/p56-lead-11001.png` 修正**：
> 窗框、第 7 层斜面朝向、烟囱、底板花四处结构错位；步骤 1 的「板/砖」措辞；页码与元素号统计口径。
>
> **56F 颜色更正**：此前底板/绿锥记 `288`、花记 `26` 是把 **LDraw 同名色当成 LEGO 颜色名**的拼接误判。
> 官方 `LDConfig.ldr` 的**数字**对照是 **LEGO Colour ID 28（Dark Green）→ LDraw CODE 2（Green）**、
> **LEGO 221（Bright Purple）→ LDraw CODE 5（Dark_Pink）**；CODE 288 属于 LEGO 141（Earth Green）。
> 现把底板/绿锥改回 `2`、花改 `5`；**烟囱保留建模代色 `19`**（官方 297 Pearl_Gold 不在本地色表，实际色号已单列登记）。
> 本样本**不是完整原色还原**——12 条官方精确色 + 1 条建模代色。

## 1. 资料来源核验（不信任文件名，全部实测）

| 项 | 值 | 核验方式 |
|---|---|---|
| 套装号 | **11001**（LEGO Classic — Bricks and Ideas，2020） | 官网套装页 HTML `"name":"Bricks and Ideas"`；PDF 第 1 页文本层 `11001` |
| 官方下载页 | `https://www.lego.com/en-us/service/building-instructions/11001` | 官网页面内嵌 PDF 链接 |
| 官方 PDF 直链 | `https://assets.prod.dbix.i.lego.com/pdf/11001/6262053.pdf` | 从套装页 HTML 中取出（同目录有 `products/pdf/11001/6262053.png` 封面图） |
| 文件摘要 | `sha256 = 65c0c00d05cbf8700a211f69dca3091785cae84335d2a3fb9a2bd89a5eb7fbf6`（23,692,963 字节） | `crypto.createHash('sha256')` 实测 |
| 总页数 | 40（`doc.numPages` + PDF 页树 `/Count` 一致） | `tools/manual-pages.mjs` 输出 |
| 文号 | 6262053 | PDF 文件名与官网链接 |
| 册序号 | **未标注，不臆断**（fixture `booklet: null`） | 第 1 页只有「11001」与样式标记，无册号 |
| 内容 | 第 4 页预览「Easy Building … p./pag. 6」；第 5 页预览 Medium（p12）/ Advanced（p18,p26）；第 6 页 = 步骤 1 页（**不是封面/预览页**）；第 6–11 页 = Easy Building 小洋房 步骤 1–9；第 12 页起为下一个子模型 | 逐页 200dpi PNG 渲染 + 文本层核对 |
| 零件清单 | 第 39 页 Customer Service 零件清单（**59 个唯一 element 号** + 数量，独立复核实测；旧稿写 65 有误），逐 element 经 brickset.com 公共零件页解析 design 号 | 见 §3 |

工作副本缓存于 `.tmp/p56-newset/`（本机 `.tmp`，**不入库、不分发** PDF 与渲染图）。仓库内只保留摘要与转录结果。
独立复核的临时工作区在 `.tmp/p56-check11001/`（同样不入库）。

## 2. 交付物

| 文件 | 说明 |
|---|---|
| `scripts/gen-phase56-manual.mjs` | 生成器（builder 搭建 + `--out` 独立临时目录 + 三项审计自检并落盘） |
| `examples/phase56-manual.brick.json` | 模型：17 件、9 步、`instructionsVariant=easy-house`（`validate ok:true / errors:0 / warnings:0`） |
| `bench/fixtures/instructions/new-set-11001-easy-house.json` | 独立转录的图纸真值（`brickkit-instructions-gt/1`，步骤 1–9、页 6–11、**13 条 expects / 18 件**，含 `s3-glass` 未装、`set.variant=easy-house`；**56F 已改**：绿件 288→2、花 26→5、烟囱单列官方色号 297 + `colorMatch:"proxy"`，新增 `evidence.colourMapping`） |
| `test/phase56-manual.test.mjs` | 16 项回归：生成器临时目录复现、三项审计 0/0、步骤/变体、fixture 合法、17 件子集正例、反例、不内嵌 PDF、关键坐标/朝向、真实扣合支撑、2×2 屋脊组、旧错位负例、**真实夹具直读硬断言 8/9 步·17/18 件·step3 玻璃缺 1 件**、玻璃 35315/60601 不伪造、**官方 LDConfig 数字色号映射（28→2 / 221→5 / 297→297，代色单列）**、**错色负例（旧的 288/26 必须判 color-mismatch）**、**报告颜色依据透出与原色/代色统计（16 原色 + 1 代色 + 1 玻璃缺失）** |
| `out/phase56/newset/check-new-set.json` | `tools/bench-instructions.mjs` 实跑报告（含 `--pdf` 来源核验；**56F 已重生成**：配色更正后仍为 8/9 步 PASS、12/13 hit、17/18 件，0 conflict / 0 unexpected） |
| `out/phase56/newset/phase56-manual.{viewer.html,booklet.pdf,mpd}` + `renders/az{0,90,180,270}.png` + `renders/el{88,-88}.png` + `renders/iso-lead.png` + `renders/same-camera-comparison.png` | 必要导出（查看器 / 图纸 / MPD / 四向正交 + 顶底六视图 / 等轴视图 / **同机位 az≈−35 el≈26 三联对照**：① 首版转录（结构错 + 旧 288/26）② 结构修正（+ 旧 288/26）③ 现行（结构修正 + 配色 2/5）。三张**全部为模型渲染**，不含官方原图） |

## 3. 独立转录（先记录，后搭建）

**原则**：先按 PDF 页图逐页记录「步骤 → 新增件（element→design 号、颜色、数量、形状、连接关系）」，
再按 AGENTS.md 用 `createBuilder` + 目录 + `validate` 搭出来；**不从模型反推真值**。

### 3.1 页 → 步骤映射

| 步骤 | PDF 页 | 清单（element 号 → design 号） | 新增件 |
|---|---|---|---|
| 1 | 6 | 300124 → 3001；4243821 → 3031 | 黄 2×4 **砖** ×1、绿 4×4 板 ×1 |
| 2 | 7 左 | 300424 → 3004（2x） | 黄 1×2 砖 ×2 |
| 3 | 7 右 | 4595814 → 60592（1x）；6254552 → 玻璃（1x；本仓库目录**无 35315**，扩展目录只有同件别名 60601 且扣合为 assumed） | 红棕窗框 1×2×2 ×1（+ 玻璃 1×，未装） |
| 4 | 8 | 300424 → 3004（2x） | 黄 1×2 砖 ×2 |
| 5 | 9 左 | 302024 → 3020（1x） | 黄 2×4 板 ×1 |
| 6 | 9 右 | 300324 → 3003（1x）；4118828 → 3039（2x） | 黄 2×2 砖 ×1、橙 45° 2×2 斜面 ×2 |
| 7 | 10 | 4118828 → 3039（2x） | 橙 45° 2×2 斜面 ×2 |
| 8 | 11 左 | 4529247 → 59900（1x）；4529239 → 59900（1x） | 金 1×1 锥 ×1、绿 1×1 锥 ×1 |
| 9 | 11 右 | 6209679 → 24866（2x） | 品红 1×1 五瓣花 ×2 |

### 3.2 独立记录的连接关系（来自页图，不是来自模型）

- 步骤 1：黄色 2×4 **砖**扣在绿色 4×4 板**后半部** 8 凸点上，绿板前 2 行 8 凸点外露（p6 图：红箭头从黄件指向绿板后两行）。
- 步骤 2：两片 1×2 黄砖**平放（1 格宽 × 2 格深），沿进深方向**分别扣在黄砖**左端**与**右端**，中间留 2 格宽空位。
- 步骤 3：红棕窗框 1×2×2 插在左右两片 1×2 立柱之间（宽 2 格沿房子长轴、1 格沿进深；框口朝**花园侧**），与立柱同高 3 片 → 框高 6 片。窗框落位 `at=[1,4,1]`（旧稿 `[1,4,0]` 把它镜像到了背墙，已按复核修正）。
- 步骤 4：再叠两片 1×2 黄砖于左右立柱**正上方**（不错缝，第 2 层），中间仍空 2 格。
- 步骤 5：黄 2×4 **板**横跨在左右立柱 + 窗框顶面，压住整排，边界与墙齐平（不外挑）。
- 步骤 6：中央放黄 2×2 砖（屋脊）；左右各 1 片橙 45° 斜面在**长轴两端**、各外挑≈1 格、凸点行贴内侧、朝外下倾（`rot270/90`，复核确认正确，未改）。
- 步骤 7：屋顶再加 2 片橙斜面形成第 2 层屋坡，**朝两端下倾成双层挑檐**，屋脊顶为**一组 2×2 橙凸点**（金锥压住其一）。按 p10/p11 改为 `rot270/90`（旧稿 `rot0/180` 使斜面朝前后、不形成 2×2 屋脊组，已按复核修正）。
- 步骤 8：金锥立在**屋脊 2×2 凸点组**的一格上做烟囱（落位 `at=[1,17,0]`，旧稿 `[0,17,0]` 是旧错误屋面的支撑位，已修正）；绿锥立在绿底板**花园带靠墙一端**外露凸点上（`[3,1,3]`）。
- 步骤 9：2 朵品红花 —— 一朵顶在绿锥上（`[3,4,3]`），一朵扣在**花园外排、树旁**的底板凸点上（`[2,1,3]`；旧稿 `[2,1,2]` 已修正）。

### 3.3 格点反解（辅助，用于验证落位）

先把 9 张步骤图按**绿凸点**配准到同一参考系，再拟合等距基向量
`u = (-27.496, 11.132)`、`v = (19.058, 15.910)`、`dy = 10.95 像素/片`，则任意凸点重心可反解出
`(a, b, h)`（格、格、片）。关键量测与结论：

- 绿板 16 凸点 = `(a,b) ∈ 0..3 × 0..3, h=0`（误差 0.3 px RMS）。
- 步骤 2 黄砖顶面 `h=6` ⇒ 砖高 3 片，底面 `h=3` ⇒ 坐在**砖**（顶面高 3+1=4 片）而非板上；
  由此确认步骤 1 的黄件是**砖 3001**（不是板 3020）——页图侧壁厚度也约 3 片。
- 步骤 5 黄板 `h=10`，步骤 6 屋脊/斜面 `h=13`，步骤 7 第 2 层 `h=16`，步骤 8 金锥 `h=23`（锥底在 17-20 片，
  即第 2 层斜面顶）。
- 绿锥/品红花在 `(a,b) ≈ (3,3) / (2,3)`（花园带靠墙一端 / 外排树旁），与模型
  `treeCone@[3,1,3]`、`flowerBase@[2,1,3]`、`flowerTop@[3,4,3]` 一致；±1 格不确定 → 夹具只断言 1×1 脚印、不断言连接位置。

## 4. 模型（`examples/phase56-manual.brick.json`）

17 件、9 步、`instructionsVariant=easy-house`，全部 `at/rot` 整数格显式放置（无 `allowFloat`、无 `mount`）：

```
step 1: base 3031 green(色2) 4x4 @[0,0,0];  floorBrick 3001 yellow 2x4 @[0,1,0]
step 2: wallLeft1/wallRight1 3004 yellow @[0,4,0]/[3,4,0] rot90
step 3: windowFrame 60592 reddish brown @[1,4,1]   ← 花园侧墙线（修正）
step 4: wallLeft2/wallRight2 3004 yellow @[0,7,0]/[3,7,0] rot90
step 5: topPlate 3020 yellow 2x4 @[0,10,0]
step 6: roofLeft1/roofRight1 3039 orange @[-1,11,0] rot270 / [3,11,0] rot90;  roofCrown 3003 yellow 2x2 @[1,11,0]
step 7: roofLeft2/roofRight2 3039 orange @[0,14,0] rot270 / [2,14,0] rot90   ← 2×2 屋脊组（修正）
step 8: chimneyCone 59900 tan(色19，官方297的**建模代色**) @[1,17,0]  ← 屋脊（修正）;  treeCone 59900 green(色2) @[3,1,3]
step 9: flowerTop 24866 dark pink(色5) @[3,4,3];  flowerBase 24866 dark pink(色5) @[2,1,3]  ← 外排树旁（修正）
```

验证结果（`node cli/brickkit.mjs validate examples/phase56-manual.brick.json --seam-audit --motion-audit --assembly-audit --pretty`）：
`ok: true`，`errors: []`，`warnings: []`（6 个结构审计 code 全 0；`connectedComponents: 1`）。
真实扣合支撑由 `partsConnected` 在测试 56D-9 逐对核对（窗框↔房基砖、两层屋面↔下层/屋脊、烟囱↔屋脊、花园件↔底板/树）。

## 5. 通用核对器实跑（基线）

```bash
node tools/bench-instructions.mjs examples/phase56-manual.brick.json \
  --fixture bench/fixtures/instructions/new-set-11001-easy-house.json \
  --pdf .tmp/p56-newset/11001.pdf --out out/phase56/newset/check-new-set.json --pretty
```

实测（**直接用真实完整夹具 13 ref / 18 件；56F 配色更正后重生成，结论不变**）：
`来源：已核验 sha256=65c0c00d05cb… 页数=40`；**当前 8/9 步 PASS**（仅步骤 3 因玻璃缺件 FAIL）；
ref 级 **12/13 hit、1 miss（`s3-glass`）**、0 conflict / 0 unexpected；件级 **17/18 精确命中、1 缺失**；
`overall=null`（`scope=partial-steps`，不输出整机准确率）。
`tools/bench-instructions.mjs` 未由本次修改。

> 变体：夹具已声明 `set.variant=easy-house`、模型声明 `meta.instructionsVariant=easy-house`，核对器报「变体对照：一致」，
> **无 `variant-missing` 告警**（旧稿的 variant-missing 口径已过时）。
>
> **玻璃缺失的明确口径**：真实夹具把玻璃列为第 18 件（`s3-glass`，`part=35315`，`installed:false`），
> 按图纸比较显示 **1 件缺失**（测试 56D-12 直接读真实夹具硬断言：expectedPieces=18 / matchedPieces=17 /
> unfoundPieces=1、step 3 FAIL、miss=`s3-glass`、当前 8/9 步）。**禁止在测试中内存追加玻璃**——若夹具将来被误删玻璃，
> 56D-12 的 13 ref / 18 件硬断言会立即失败。原正向断言（12/12 ref、17/17 件）保留为**已建 17 件子集正例**
> （测试 56D-5 从真实夹具中剔除玻璃期望，不新增任何期望），不被削弱。
>
> `out/phase56/newset/check-new-set.json` 已由 56C placements 任务用同一命令重生成（新增 `--variant easy-house --pretty`；
> 报告含逐槽位置校验与变体/跨步诊断字段）；以上 8/9 步、17/18 件
> 是当前真实夹具直读的实测结论，以测试 56D-12 与该报告为准。

> **颜色证据统计（56F 报告改进，向后兼容）**：核对器现在把夹具里已有的颜色依据字段原样透出到每条
> `expected`（`colorMatch` / `legoColorId` / `legoColorName` / `ldrawColorName` / `officialColor` / `colorBasis`），
> 并**独立统计已匹配件**的颜色证据：`totals.colourEvidence = { exact: 16, proxy: 1, unconfirmed: 0, 'no-colour': 0, matchedPieces: 17 }`
> —— 即 **16 件颜色符合所记原色**、**1 件（烟囱）为建模代色**（官方 297 Pearl_Gold / 落位 19 Tan，命中项里可直接看到
> `colorMatch:"proxy"` 与 `officialColor.ldrawCode:297`）、**第 18 件玻璃缺失不计入任何颜色桶**。
> 该统计只数**已精确匹配**的件：缺失与冲突件既不计匹配、也不进颜色桶；**没有颜色依据的件一律不算「原色」**；
> 逐件匹配、`overall`、跨步诊断与退出码均未改变（增量字段）。分级只看期望自身携带的依据字段，不硬编码型号/套装。
>
> 说明：`--pdf` 路径只在本机存在（`.tmp/p56-newset/11001.pdf`），测试与日常核对可完全离线运行。

## 6. 范围声明与未验证项（诚实披露）

- **范围**：PDF 第 6–11 页「Easy Building」完整独立小模型（步骤 1–9）；**模型已建 17 件，图纸 18 件（玻璃 `s3-glass` 未装）**。
  `scope: partial-steps`：这是 40 页说明书中的一个完整模型，不是整套 11001 的全部搭建；本样本只覆盖 Easy 的第 1 个。
  核对器按「部分步骤真值」处理，`overall = null`，**不给整机还原率**。
- **件号来源**：不是按外形猜，而是官方第 39 页零件清单 element 号 → brickset 公共零件页 design 号。
- **颜色来源**：官方 `LDConfig.ldr` 的**数字**映射（LEGO Colour ID → LDraw CODE），逐条见
  `docs/phase56-11001-evidence.md` §5 与夹具 `evidence.colourMapping`（含官方文件 sha256 与逐字摘录）。
  **不做同名拼接**：LEGO Dark Green(28) → CODE 2（名 Green），CODE 288（名 Dark_Green）属于 LEGO 141（Earth Green）。
  **本样本不是完整原色还原**：12 条官方精确色 + 烟囱 1 条建模代色（官方 297 / 落位 19）。
- **未验证 / 代用**（已写入模型 `meta.provenance.unverified` 与 fixture `confidenceNotes`）：
  1. 窗玻璃官方 element 6254552 → design **35315**（Trans Clear），目录（`catalog/parts.json` + `parts-ldraw.json`）无此件，
     **未装入**（模型 17 件；真实夹具列玻璃共 18 件，明确 1 件缺失）。
  2. 目录玻璃板 **60601**（Glass for Window 1×2×2）在**扩展目录**（`catalog/parts-ldraw.json`，合并入 `catalog.parts`）中**存在**，
     但其 `antistudSource=assumed`（扣合接口为假设、未验证），且与官方 35315 **是否同形未验证**；故**未装入、未伪造扣合接口**。
     （本仓库目录**没有 35315**，扩展目录**有 60601**；此前文档里「目录无 60601」的说法是错的，已更正。）
  3. 金锥官方 **Warm Gold** = LEGO Colour ID 297 → LDraw CODE **297 Pearl_Gold**；本地 `catalog/colors.json` **没有 297**，
     以目录 `19 Tan` 作**建模代色**落位（代色匹配，**非官方精确色**）。夹具 `s8-goldcone` 已单列
     `officialColor.ldrawCode=297` 与 `colorMatch:"proxy"`，模型 `meta.provenance.unverified` 亦写明。
  4. 花 24866 官方 **Bright Purple** = LEGO 221 → LDraw CODE **5 Dark_Pink**，本地色表已有 5 ⇒ 按官方数字映射**精确**落位
     （此前「目录无 Bright Purple、以 26 Magenta 代用」的说法是错的，已更正）。
  5. 花园摆件（绿锥、品红花）格位由色块重心反解，±1 格不确定 → 夹具只断言 1×1 脚印；本次按复核改为
     `treeCone@[3,1,3]`、`flowerBase@[2,1,3]`、`flowerTop@[3,4,3]`。
  6. **无实物验证**：只按官方 PDF 页图转录与独立复核，未接触实物、未声称实物复拼。
- **独立复核修正（本次落实）**：窗框 `[1,4,0]→[1,4,1]`（花园侧）、第 7 层斜面 `rot0/180→270/90`（2×2 屋脊组）、
  烟囱 `[0,17,0]→[1,17,0]`（屋脊）、底板花 `[2,1,2]→[2,1,3]`（外排树旁）、步骤 1 标题「板→砖」、
  页码口径（p6 是步骤 1 页、预览在 p4/p5）、元素号统计 65→59。证据见 `out/phase56/review-11001/report.md`。
  修正前后同机位对照（`renders/same-camera-comparison.png`，左=修正前、右=修正后，同一相机 az≈−35 el≈26）
  复核确认：修后窗框在花园侧、屋顶 2×2 屋脊组、烟囱落屋脊、底板花在树旁外排，与原图纸的花园侧成品视角一致。
- **旧例披露**：本样本（11001）此前不在仓库任何基准/样例/夹具中。

## 7. 复现命令

```bash
# 1) 生成模型并自检（默认写 examples/phase56-manual.brick.json；测试用 --out 写临时目录）
node scripts/gen-phase56-manual.mjs

# 2) 三项审计
node cli/brickkit.mjs validate examples/phase56-manual.brick.json --seam-audit --motion-audit --assembly-audit --pretty

# 3) 离线核对（不需要 PDF）
node tools/bench-instructions.mjs examples/phase56-manual.brick.json \
  --fixture bench/fixtures/instructions/new-set-11001-easy-house.json \
  --out out/phase56/newset/check-new-set.json --pretty

# 4) 带来源核验的核对（本机有缓存 PDF 时）
node tools/bench-instructions.mjs examples/phase56-manual.brick.json \
  --fixture bench/fixtures/instructions/new-set-11001-easy-house.json \
  --pdf .tmp/p56-newset/11001.pdf --out out/phase56/newset/check-new-set.json --pretty

# 5) 回归测试（13 项）
node --test test/phase56-manual.test.mjs

# 6) 导出（输出限 out/phase56/newset/）
node cli/brickkit.mjs export examples/phase56-manual.brick.json -o out/phase56/newset/phase56-manual.viewer.html
node cli/brickkit.mjs booklet examples/phase56-manual.brick.json -o out/phase56/newset/phase56-manual.booklet.pdf
node cli/brickkit.mjs export-ldraw examples/phase56-manual.brick.json -o out/phase56/newset/phase56-manual.mpd
# 六视图（四向 + 顶/底）与等轴视图
node cli/brickkit.mjs render examples/phase56-manual.brick.json -o out/phase56/newset/renders/az0.png --az 0 --el 5
node cli/brickkit.mjs render examples/phase56-manual.brick.json -o out/phase56/newset/renders/az90.png --az 90 --el 5
node cli/brickkit.mjs render examples/phase56-manual.brick.json -o out/phase56/newset/renders/az180.png --az 180 --el 5
node cli/brickkit.mjs render examples/phase56-manual.brick.json -o out/phase56/newset/renders/az270.png --az 270 --el 5
node cli/brickkit.mjs render examples/phase56-manual.brick.json -o out/phase56/newset/renders/el88.png --az 0 --el 88
node cli/brickkit.mjs render examples/phase56-manual.brick.json -o out/phase56/newset/renders/el-88.png --az 0 --el -88
node cli/brickkit.mjs render examples/phase56-manual.brick.json -o out/phase56/newset/renders/iso-lead.png --az 35 --el 26

# 同机位三联对照（同一相机 az≈−35 el≈26；三张均为模型渲染，不含官方原图）
#   ① 首版转录：windowFrame[1,4,0]、roofLeft2 rot0、roofRight2 rot180、chimneyCone[0,17,0]、flowerBase[2,1,2] + 旧配色 288/26
#   ② 结构修正：结构归位、配色仍为旧的 288/26
#   ③ 现行：结构修正 + 配色按官方 LDConfig 数字映射（底板/绿锥 2、花 5）
#   → out/phase56/newset/renders/same-camera-comparison.png

# 颜色数字映射复核（官方 LDConfig.ldr；只读本地缓存，离线可跑）
node -e "const fs=require('fs');const L=fs.readFileSync('.tmp/p57-crossref/LDConfig.ldr','utf8').split(/\r?\n/);let p=null;for(const l of L){const m=l.match(/LEGOID\s+(\d+)\s+-\s+(.+?)\s*$/);if(m){p=m[1]+' '+m[2];continue}const c=l.match(/^0\s+!COLOUR\s+(\S+)\s+CODE\s+(\d+)/);if(c){if(p&&['28','221','297','141','24','106','192','40'].includes(p.split(' ')[0]))console.log(p,'->',c[1],'CODE',c[2]);p=null;}}"
```
