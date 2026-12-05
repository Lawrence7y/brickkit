# 评测数据人工采集清单（S03）

本清单是**可执行的操作单**：照着拍、照着记、照着登记，产出的样本才能进
[`bench/fixtures/dataset.dev.v1.json`](../bench/fixtures/dataset.dev.v1.json) 这类评测清单。
字段含义见 [`eval-dataset-schema.md`](eval-dataset-schema.md)。

> **当前状态（2026-11-17）：没有真实实拍的逐件真值。**
> 现有的真实实拍只有 `lantern-real-gt4`（4 张，`truth.level: appearance-only`）：
> 没有件号/颜色/数量记录，没有连接图，没有拼搭步骤，掩膜也没有逐张人工确认。
> 下面的「真值记录表」「掩膜审核」「留出集采集」都是**待采集项**，不是已完成项。
> 不要把「有照片」当成「有真值」。

## 0. 每条样本的产出物（缺一不可）

| 产出 | 内容 | 落到哪 |
|---|---|---|
| 照片 | 见 §1 机位表 | `<实物目录>/` |
| 照片清单 | 每张的 `id / kind / azimuth / elevation / roll / poseSource / sha256 / role` | 清单 JSON |
| 掩膜审核记录 | 逐张 `maskReviewed: true` + 审核人/日期 | 清单 JSON + 审核日志 |
| 真值记录表 | 见 §4（件号/颜色/数量/连接图/步骤） | 实物目录下的 `truth.*.json` 或表格 |
| 分组登记 | `objectId / familyId / split / capturedAt` | 清单 JSON |

一条样本如果没有真值记录表，`truth.level` 只能写 `appearance-only` 或 `none`，并在 `truth.source` 里写明原因。

## 1. 拍摄机位

### 1.1 外观（必拍，最少 5 张）

| 编号 | 机位 | 要求 |
|---|---|---|
| `flat_0` | 正面平视，方位 0° | 相机与模型中心同高（`elevation` 记实测值，不要默认 0） |
| `flat_90` | 右侧平视，方位 90° | 同上 |
| `flat_180` | 背面平视，方位 180° | 同上 |
| `flat_270` | 左侧平视，方位 270° | 同上 |
| `top` | 顶视，`elevation` ≥ 70° | 正上方俯拍，四边留白均匀 |
| `bottom` | 底视，`elevation` ≈ -90° | **翻过来拍**。不能翻就在清单 `missing` 里写明原因，不要拿一张斜视图顶替 |

要求：
- 四个平视方位**用同一个距离和同一档焦距**（模型占画面比例一致），否则侧向厚度与悬臂长度对不上。
- 每张都要能看见模型完整轮廓：翼尖/立柱顶到画面边可以，但**不能被切出画面**。
- 竖构图可以用，但必须在清单里记 `roll`（实测最佳滚转），不要留空让下游猜。

### 1.2 机关全开（有可开合结构的模型必拍）

- 每个机关**至少 2 张**：完全闭合、完全打开。
- 打开状态要拍到行程末端，且能看清铰链/滑轨的接触面。
- 记 `kind: detail`、`role: detail`；如果是分模块拆解，用 `role: exploded`。
- 机关越多越要逐组单独拍，不要一张图里全开——看不出一组动作的边界。

### 1.3 拆解步骤（做逐件真值必拍）

- 按**从外到内、从上到下**的顺序拆，每拆一层拍一张，文件名带步骤号：`explode_01.png`、`explode_02.png`…
- 每张都保留上一层的空间参照（至少一件未拆零件入画），否则无法判断这一层原来装在哪个位置。
- 拆到单件层时，把同件号同颜色的零件**成组平铺**再拍一张，便于点数。
- `kind: detail`、`role: exploded`。

### 1.4 说明书页（`sourceType: real-manual` 才需要）

- 每一页一张，正面压平拍，避免反光与卷边。
- 页面顺序与文件名顺序一致；页码写进 `id`（如 `manual_p03`）。

## 2. 光照、背景与尺度参考物

| 项目 | 要求 | 为什么 |
|---|---|---|
| 光照 | 均匀室内光（两盏柔光灯 45° 对称，或阴天窗光）。**禁止**单侧强光/闪光灯直打 | 单侧强光会把同一颜色拍成深浅两色，颜色指标全线失真；硬阴影还会被掩膜当成零件 |
| 背景 | 纯色哑光背景（白/浅灰纸或布），与零件主色对比明显 | 背景杂物会让掩膜退化成椭圆保底，分数不可信 |
| 反光 | 避免镜面桌面；必要时用哑光纸垫底 | 镜面倒影会在掩膜里多出一块「幽灵零件」 |
| 尺度参考物 | 每张图（或每组第一张）同框放一块 **1×2 砖**作标尺 | 提供绝对尺寸与 5:2 比例基准，能把「焦距不一致」和「几何错误」分开 |
| 标尺位置 | 与模型同一平面、不被遮挡、不要贴在模型上 | 贴上去会挡件，等于自己制造错检 |
| 白平衡 | 一次采集内固定，全部照片同一设置 | 混用白平衡会让同一颜色跨图不一致 |
| 分辨率 | 建议长边 ≥ 1600 px；同组照片分辨率一致 | 分辨率不一致会让边缘梯度统计不可比 |

拍完先自查三件事：**有没有切边、背景干不干净、标尺在不在**。这三项占掩膜失败原因的绝大多数。

## 3. 掩膜审核要求

对每一张参与打分（`kind ∈ exterior / bottom / detail / manual`）的照片：

1. 用 `node tools/probe-photo-mask.mjs <照片目录> <photos.json>` 逐张确认掩膜路径不是
   `ellipse-fallback`（椭圆保底 = 掩膜失败，分数不可信）。
2. 主体框（`subject`）必须完整框住模型：翼尖顶到框边可以，切掉不行。
   框建议用 `node tools/photo-subject-propose.mjs` 出候选，再用 `tools/photo-subject-preview.mjs` 叠框核对。
3. 目视检查掩膜：**背景未混入**（桌布/阴影/标尺）、**零件未被吃掉**（细立柱、深色件最容易被吞）。
4. 四项都过，才能在清单里写 `maskReviewed: true`，并在审核日志里记 `{ photoId, reviewer, date, 备注 }`。
5. 任何一项没过：`maskReviewed` 保持 `false`（校验会报 `mask-not-reviewed` 警告），**不要**为了清单好看改成 `true`。
   现状：`lantern-real-gt4` 的 4 张照片就是 `maskReviewed: false`——subject 框是实测值，但没有逐张人工确认记录。

## 4. 真值记录表字段

每件实物一份，建议 `truth.parts.json` + `truth.graph.json` + `truth.steps.json`，或用等价表格。
**件号必须查目录确认，不许凭印象写**（`node cli/brickkit.mjs catalog <尺寸/关键词>`）。

### 4.1 件号 / 颜色 / 数量（BOM）

| 字段 | 说明 |
|---|---|
| `partNo` | 乐高件号（如 `3001`），必须能在 `catalog/parts.json` 里查到 |
| `color` | LDraw 颜色代码 + 色名（如 `4` = Red），用 `node cli/brickkit.mjs colors` 核对 |
| `count` | 实数。**数不清就写区间下限并标注 `countUncertain: true`**，不要猜一个精确值 |
| `size` | 标称尺寸（如 `2x4`、`1x2x5p`），与件号一致 |
| `note` | 特殊件说明（手性、印刷、缺件顶替） |

### 4.2 连接图（`connection-graph` 才需要）

| 字段 | 说明 |
|---|---|
| `edges[]` | `{ from, to, interface }`：哪两件相连、通过什么接口（凸点/侧凸点/夹/销/铰链） |
| `subAssembly` | 所属子组件（机关、模块）标识 |
| `movable` | 是否为可动件（铰链/滑轨），可动件要写行程范围 |

### 4.3 步骤与机关

| 字段 | 说明 |
|---|---|
| `steps[]` | 每步 `{ step, addParts[], note }`，与拆解照片的步骤号一一对应 |
| `mechanism[]` | 每个机关：`{ id, type: hinge/slide, axis, travel, blocks[] }` |
| `verified` | 是否**真的按图纸拼过一遍**。只有真的拼过，`truth.level` 才能写 `physical-build` |

### 4.4 真值等级怎么定

- 只有照片 → `appearance-only`
- 照片 + BOM（件号/颜色/数量） → `part-bom`
- 再加连接图 → `connection-graph`
- 再加「人工按图纸实际拼搭通过」 → `physical-build`
- 什么都没有 → `none`（并在 `truth.source` 写明「无逐件真值（待采集）」）

## 5. 编号与分组登记流程

1. **给实物编 familyId**：`familyId = <外形族>-<实物序号>`，如 `lantern-01`。
   同一实物的所有重拍（换颜色、换机位、换光照、补拍、拆解、说明书）**共用同一个 familyId**。
2. **给每次采集编 objectId**：`objectId = <familyId>-<采集轮次>`，如 `lantern-01-r2`。
   objectId 全局唯一，且一旦进入评测分母就**不得替换内容**（要换就新增 objectId 并另存清单版本）。
3. **定 split**：`dev` 或 `holdout`。规则：
   - **同一 familyId 的对象只能整体落在一个集合**。要留出，就得整族留出（包括换色重拍、拆解图、说明书页）。
   - 划分时按 familyId 分批，不要按照片分批——按照片分必踩 `duplicate-photo-hash-across-splits` /
     `object-split-conflict`。
   - 留出集在调参期间**不得打开**（见 §6）。
4. **登记照片**：算 `sha256`（`node -e "…"` 或工具），填 `id / file / kind / azimuth / elevation / roll / poseSource / role`。
5. **跑闸门**：
   ```bash
   node tools/eval-dataset.mjs bench/fixtures/dataset.dev.v1.json --strict
   node tools/eval-dataset.mjs bench/fixtures/dataset.dev.v1.json --optimizer-view <objectId> --split dev
   ```
   有 error 或泄漏必须当场修，**不要**为了过闸门放宽字段（例如把 `split` 改回 dev）。
6. **提交时同时说明**：新增了哪些 objectId、属于哪个 familyId、进了哪个集合、真值等级是什么。

### 5.1 每条待采集项写到哪个文件

采集产出的东西分四类存放，**不要混**（混了就会出现「改了 plan 以为采集完了」）：

| 采集内容 | 写入文件 | 字段 | 可机器验证的闸门 |
|---|---|---|---|
| familyId / 计划对象 id / 来源类型 / 真值等级 / 封存人 / 封存时间 | `bench/fixtures/holdout.plan.v1.json`（或新建 `holdout.plan.v2.json`） | `families[].familyId` / `plannedObjectIds` / `plannedSourceType` / `plannedTruthLevel` / `sealedBy` / `sealedAt`，以及顶层 `status` | `node tools/eval-dataset.mjs <ds> --holdout-status <plan>` → `readiness.state` / `verdict` |
| objectId / photos / truth（件号、连接、modelPath） | **独立的** holdout 清单（如 `bench/fixtures/dataset.holdout.v1.json`），或 dev 清单里新增 dev 对象 | dataset/1 的对象字段 | `validateDataset` + `detectGroupLeakage` |
| 绝对尺度（标尺同框照 / 真值模型实测） | **同一份** dataset 的对象上 | `expectedDims` + `scaleReferenceNote` | `validateDataset`（形状）+ `evaluateScaleGate`（逐轴 ±15% / 体积比 0.55） |
| 一次性评估的结果与消耗记录 | `bench/fixtures/holdout.run.v1.ledger.jsonl`（append-only） | `runId` / `familyIds` / `verdict` / `rubricDigest` / `modelDigest` | `tools/eval-holdout.mjs` 的消费检查（同 runId / family 二次运行 exit 2） |
| 每次评估的完整报告 | `out/holdout-report.json`（或 `--report` 指定路径） | `verdict` / `readiness` / `scaleAnchors` / `results` | 报告 `verdict=holdout-not-collected` 时**不得**含任何分数 |

`bench/fixtures/holdout.run.v1.ledger.jsonl` 由 `tools/eval-holdout.mjs` 追加写入，**人工不得编辑**：
它的全部价值在于「一行 = 一次已完成的评估」，手改等于伪造盲测记录。

## 6. 哪些内容不能「先当留出、后拿来调参」

以下任何一项被优化器/调参过程看过，**这个样本就不能再当留出**：

| 不能做的事 | 后果 | 正确做法 |
|---|---|---|
| 看留出集的 diff 分数再改权重/阈值 | 留出集变成了第二个开发集 | 只在 dev 上调；留出只在里程碑节点跑一次并留证 |
| 用留出集照片调掩膜参数（subject 框、阈值） | 掩膜参数对留出过拟合 | 掩膜参数只用 dev 校准；留出集只做「按既定参数跑」 |
| 把留出集的真值 BOM 拿去限定候选零件 | 等于把答案当先验 | 优化器只能拿 dev 真值；留出真值只在评分脚本里读 |
| 拿留出集的 familyId 做「同族相似」检索 | 同族相似等于知道答案 | familyId 只用于泄漏检查，不进优化器的检索特征 |
| 用留出集的渲染图对账来改模型 | 同上 | 对账只用于 dev |
| 把留出集照片文件复制进 dev 目录（哪怕改了名） | `duplicate-photo-hash-across-splits` 会抓到 | 不要复制；真要重采就重新拍，产生新文件 |
| 挑掉「留出集里表现差的样本」 | 分母被悄悄改写 | 分母固定，失败如实保留；要剔除必须在跑之前、按预定规则、留书面理由 |

判断标准一句话：**如果看这个信息之后你改了任何代码或参数，它就属于 dev。**
拿不准时按更严格的算（当作已污染，重采或换族）。

## 7. 待采集项（当前明确缺的）

按优先级排列，前四项直接决定能不能对外报「真实照片还原」：

- [ ] **真实实拍 + 逐件真值**：现有 `lantern-real-gt4` 只有 4 张照片、`appearance-only`；需补 BOM、连接图、拼搭步骤，
      并在真的拼过一遍后升到 `physical-build`。
- [ ] **留出集（holdout）**：当前 0 个 holdout 对象，`bench/fixtures/holdout.plan.v1.json` 是空 `families` 的
      `declared` 方案，`bench/fixtures/holdout.run.v1.ledger.jsonl` 是空账本——两个文件只证明协议可跑，
      **不证明采集过任何留出数据**。需要至少一整个 familyId 从采集起就封存，采集者以外的角色不参与调参；
      采集后按 §5.1 写 plan（`status: collected`）+ 独立 holdout 清单，再跑 `node tools/eval-holdout.mjs`。
- [ ] **留出集的绝对尺度锚**：留出对象要能判 `scale-passed` 就必须有 `expectedDims`（同框 1×2 标尺照或人工测量）；
      没有锚时 `evaluationView` 返回 `expectedDims: null`，评估脚本会标 `expected-dims-missing` 而不是假装通过。
- [ ] **`physical-build` 级真值**：当前 0 个。需要人工按图纸实际拼搭验证的样本。
- [ ] **`real-manual` 样本**：当前 0 个。需要真实说明书页作为输入的样本。
- [ ] **掩膜逐张审核**：现有真实实拍 4 张全部 `maskReviewed: false`，需按 §3 逐张确认并留审核记录。
- [ ] **尺度参考物**：现有真实实拍未同框放 1×2 标尺，补拍时同框。补到之后才在对象上写
      `expectedDims` + `scaleReferenceNote`（当前 `lantern-real-gt4` 故意留空，见 §5.1）。
- [ ] **机关/拆解照片**：现有真实实拍只有外观，无 `exploded` / `detail` 角色照片。
- [ ] **`examples/31062-bird.brick.json` 实物手册重核（pending）**：2026-11-18 复核确认该模型 `errors: 0`，保留 3 条既定警告：
      `stud-intrusion`×2（`p002`/`p006` 踝夹板压在 `p001`/`p005` 顶凸点，受整数格约束无法靠微调坐标修复，见 `examples/README.md`）与 `vertical-through-seam`×1（`z=1.5` 胸前 `+z` SNOT 层界面，缺 `31062_book3of3_p25` 原始照片前不编造跨接修改）。需补充 31062 原版分步实拍与手册页后复核。
- [ ] **L4 分层拆解真实实物采集（pending）**：现有 `test/w4-perception-and-l4.test.mjs` 使用合成层图验证了 `reconstructFromL4Layers` 闭环，尚缺真实实物自上而下拆解照片序列（`kind: "interior"` + 统一白平衡色卡）。
- [ ] **线上多档位 VLM 实测轨迹（pending-live-llm-api）**：`tools/bench-model-tiers.mjs` 已具备固定预算 CLI/MCP 追踪与 `pending-live-llm-api` 槽位；需在真实凭据环境中采集 small/mid/frontier 档位轨迹。

每完成一项，同步更新清单与 `summarizeCoverage` 的 `realDataPendingReasons`（缺项消失即从理由里消失），
不要只在文档里打勾而清单没改。

## 8. 2026-11-18 成品示例核查档案（`validate --seam-audit --motion-audit` 实测）

| 模型 | validate | 结论 |
|---|---|---|
| `examples/60239.brick.json` | ✅ `ok: true` / 0 error / 0 warning | 结构与机关零警告通过 |
| `examples/lantern.reconstructed.v10.brick.json` | ✅ `ok: true` / 0 error / 0 warning | 零警告通过 |
| `examples/mecha.reconstructed.brick.json` | ✅ `ok: true` / 0 error / 0 warning | 零警告通过 |
| `examples/trex.reconstructed.brick.json` | ✅ `ok: true` / 0 error / 0 warning | 零警告通过 |
| `examples/cottage.brick.json` | ✅ `ok: true` / 0 error / 1 warning (`collision-incomplete`) | 门销剩余 0.05 格保守代理提示，不改动 |
| `examples/31062-bird.brick.json` | ✅ `ok: true` / 0 error / 3 warnings (`vertical-through-seam`, `stud-intrusion`×2) | 待补充 `31062_book3of3_p25` 实物资料重核，禁止盲改破坏原构型 |
