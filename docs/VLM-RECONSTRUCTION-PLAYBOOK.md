# BrickKit VLM 视觉大模型多角度实拍重建编排指南

本指南面向通过 MCP（Model Context Protocol）接入 BrickKit 的**视觉大模型（VLM）与多智能体（Agent）**，定义从真实乐高模型多角度照片到 3D `.brick.json`、可交互 `.viewer.html`、LDraw 与 A4 拼装图纸 `.booklet.pdf` 的标准人机协同作业规程。

---

## 一、核心分工架构：VLM 大脑 × BrickKit 确定性手眼与物理裁判

BrickKit 不做无约束“端到端黑盒网格生成”，而是把多角度重建拆为两类明确职责：

| 职责主体 | 负责什么 | 严禁越界做什么 |
|---|---|---|
| **VLM（大脑 · 语义与结构推理）** | 1. 读实拍图与裁切图，识别外观零件大类、色彩、装饰纹理与模块边界<br>2. 把整车/建筑拆分为合理模块与可先行拼装的子组件（`subassembly`）<br>3. 推理看不见的内部支撑、空腔预留（驾驶室/舱室/机关活动区）与错缝走线<br>4. 解读对账差异图与局部砖缝诊断，决定增删/替换零件或向用户追问 | **严禁**心算 3D 扣合坐标或盲背冷门 LDraw 件号<br>**严禁**忽略 `seam-audit` / `motion-audit` 告警<br>**严禁**捏造不确定的内部事实 |
| **BrickKit MCP（手与眼 · 几何/物理/渲染裁判）** | 1. 生成标定垫、抠图预检与抗反光/双色颗粒底板前景掩膜<br>2. 渲染 `3/4 + TOP` 选件图版、6 视角正交图与开关双态图供 VLM 直接看图<br>3. 按凸点↔底孔/杆↔夹/销↔孔精确计算零穿模坐标（`snap_compute`）<br>4. 强制拦截穿模、悬空、单点悬臂、≥6 片垂直通缝、刚性锁死与扫掠碰撞<br>5. 执行 `overall.score >= 0.6` 且 `structuralGate.passed === true` 数值对账与导出 | 不替 VLM 做零件语义猜测，也不放松物理约束去迎合外轮廓分数 |

### 五大铁律（绝不违反）

1. **严禁手猜 3D 坐标与 LDraw 件号**：找件先调 `catalog_search(includeImage: true)` 或 `identify_part(includeImage: true)` 看图选型；安放零件优先调 `snap_compute`、`candidates_enumerate` 与 `model_edit(on: ..., rejectOnNewError: true)`，不许凭空写小数 `at` 或 SNOT 偏移。
2. **严禁盲信纯轮廓 IoU**：外轮廓重合 100% 仍可能正面条纹/窗框上下错层或内部中空错误；每次调型后必须用 `model_render` 看图并配合 `region_diagnose` 看面内梯度与 `estimatedShiftY`。
3. **严禁在无支撑/假连通骨架上微调外表**：每搭完一个模块立刻执行 `model_validate(seamAudit: true, motionAudit: true)`，确保零 `errors` 且无 `seam-disconnected` / `vertical-through-seam` / `cantilever-single-stud` / `stud-intrusion`。
4. **严禁手填机构转轴或忽略刚性锁死**：凡带可开合门窗、翻盖、尾翼、可拆屋顶的模型，必须先调 `mechanism_discover` 查真实连接器轴线与 `rigidLocks`，再用 `mechanism_manage(autoAxis: true, includeImage: true)` 跑扫掠验证并亲眼看合/开对比图。
5. **严禁隐瞒不确定件与未验证假设**：照片看不到的内部支撑件必须标 `status: "inferred"`，外观模糊存疑件标 `status: "uncertain"`；出现跨视角几何矛盾或隐藏空腔歧义时，调 `grill_scan` / `grill_apply` 向用户发结构化追问并锁定真值。

---

## 二、全量 40 个 MCP 工具角色速查表（按阶段分组）

> 说明：以下工具名均与 `src/mcp/server.js` 注册清单逐字一致。多数视觉辅助工具支持可选 `includeImage: true` / `includeImages: true` 直接回传标准 MCP `image` 块。

### 阶段 0 · 拍摄建档、标定与前景抠图

| 工具名 | 关键入参 | 何时调用 |
|---|---|---|
| `photo_plan` | `modelPath` / `model` | 拍前或补拍前生成完整机位槽清单（含可开合机关开放态） |
| `photo_init` | `dir`, `outPath`, `reference` | 扫描实拍目录，生成带 SHA-256、主体框 `proposeSubject` 与初始方位角的 `photos.json` |
| `check_photos` | `photosPath`, `dir`, `preset`, `bomPath` | 校验环绕/顶底/机关照片覆盖率与分辨率是否达标 |
| `calibration_mat` | `theme`, `outPath`, `studCols`, `studRows` | 输出 A4 横版实寸标定垫 SVG（`neutral-gray` / `chroma-green` / `chroma-blue`） |
| `calibration_mat_detect` | `photoPath`, `theme` | 自动识别照片中 A4 标定垫的四角标靶、单应矩阵、真实 `px/stud` 与 8 格参考白平衡 |
| `mask_preflight` | `photosPath`, `dir`, `photoIds`, `minMain` | 对照片掩膜做碎片化预检，提前揪出高反光/杂乱背景导致的烂掩膜 |
| `mask_gen` | `photosPath`, `dir`, `outDir`, `strategy`, `chromaColor` | 生成可审阅 `.mask.png`（`mat` 用于 A4 垫；`chroma-baseplate` + `chromaColor: "auto"` 用于亮面双色/单色颗粒板；`whiteRescue` 场景配合下游对账使用） |

### 阶段 1 · 全局观测、尺度反解与模块拆分

| 工具名 | 关键入参 | 何时调用 |
|---|---|---|
| `photo_slice` | `photosPath`, `dir`, `bands`, `photoId` | 纯照片阶段提取自底向上各层带宽高轮廓、主色与俯视旋转对称度 |
| `photo_crop` | `photoPath`, `rect` / `rectNorm`, `showGrid`, `gridStep` | 局部裁切放大实拍图并叠加原图像素网格尺，用于手数凸点数、砖缝层厚与细节 |
| `photo_choices` | `photosPath`, `dir`, `dims`, `maxTasks`, `includeImages`，答题时加 `setId`, `answers` | 已知尺寸时看局部照片选择表面形状，由引擎生成 observations v2，见第八节 |
| `convert_diagnose` | `modelPath`, `photosPath`, `dir`, `visualHull`, `l4` | 对照照片反解三向格数、诊断对称群（防风车偏置）、层厚过满/以板代砖与接缝窗口可达性 |
| `scaffold_generate` | `photosPath`, `dir`, `outPath`, `dims`, `symmetry`, `archetype`, `whiteRescue`, `partAccurate`, `observations` / `observationsPath`, `multiHypothesis` | 当主体是规则堆叠或机身-机翼结构时，生成天然无穿模的错缝初稿脚手架脚本（`partAccurate: true` 启用零件级拟合与摘要；可选 observations v2 软先验见第七节，多套骨架假设见第八节） |
| `grill_scan` | `photosPath`, `modelPath`, `diffReportPath`, `observationsPath` | 按信息增益挑出最值得问用户的 Top 歧义问题（限轮次与题数预算） |
| `grill_apply` | `observationsPath`, `modelPath`, `answers`, `outObservationsPath` | 将用户回答固化为 `user-confirmed` 真值锁，避免后续迭代推翻已确认事实 |

### 阶段 2 · 视觉选件、取色与现实可买性

| 工具名 | 关键入参 | 何时调用 |
|---|---|---|
| `catalog_search` | `query`, `all`, `hasClips`/`hasBars`/`hasSideStuds`/`hasPins`/`hasHoles`/`hasBalls`/`hasSockets`, `includeImage`, `previewLimit`, `previewColor`, `colorAvailabilityPath`, `colorFilter`, `strictAvailability` | 按尺寸/接口检索件号；**务必常用 `includeImage: true`** 查看 `3/4 + TOP` 双视角选件图版与接口标签；可联动离线可买性过滤 |
| `identify_part` | `imagePath`, `wbRect`, `topK`, `includeImage`, `previewColor`, `colorAvailabilityPath` | 把裁剪单零件图交本地轮廓+色差索引匹配 Top-K 候选件，开启 `includeImage: true` 直接看候选图版确认 |
| `colors_list` | `filter` | 查 LDraw 色号与中英文色名/Hex |
| `sample_color` | `photoPath`, `rect`, `wbRect`, `topK` | 从照片选区按白平衡参考框做 CIELAB 主色提取并匹配 Top-3 LDraw 色号 |
| `color_availability_check` | `availabilityPath` / `availability` / `availabilityCsv`, `modelPath` / `part`, `color` | 校验整模型或单个 `(零件×色号)` 在离线 Rebrickable 表里是否买得到，买不到时给出 Lab 最接近 Top-3 可买色 |
| `bom_bag_check` | `modelPath`, `bagPath`, `format` | 导入 BrickLink XML / Rebrickable CSV / BrickKit JSON 零件袋，核对超用与剩余件 |
| `observations_propose_parts` | `observationsPath` / `observations` | 校验 observations v1/v2 并离线生成确定性的候选零件提案、形状提示与缺件告警 |

### 阶段 3 · 分模块搭骨架与物理约束组装

| 工具名 | 关键入参 | 何时调用 |
|---|---|---|
| `studs_inspect` | `modelPath`, `partId` | 查看模型零件的世界包围盒及全部凸点（`studs`）与受体（`receptors`）坐标与序号 |
| `snap_compute` | `modelPath`, `parentId`, `studIndex`, `part`, `rot`, `up`, `receptorIndex`, `under` | 根据父件凸点号与子件底孔号计算精确零穿模放置坐标 |
| `candidates_enumerate` | `modelPath`, `childPartId`, `parentNodeId`, `maxResults` | 枚举当前模型表面所有合法、零穿模且有真实支撑的落件候选位 |
| `model_edit` | `modelPath`, `outPath`, `op` (`add`/`move`/`remove`/`set`), `on`, `rejectOnNewError` | 增量增删改零件并即时输出 `before/after` 与 `addedErrors`/`resolvedErrors` 局部差异 |
| `actions_apply` | `modelPath`, `request`, `inventory`, `outPath` | 在带库存令牌（`inventory`）与 `stateHash` 防并发场景下事务性批量提交装配动作 |
| `module_manage` | `modelPath`, `outPath`, `op` (`upsert`/`remove`/`assign`), `id`, `label`, `parent`, `explode`, `subassembly`, `partIds`, `autoAttachStep`, `attachStep` | 定义或调整 `modules[]` 模块边界、批量归组零件、设置爆炸向量与子组件 `steps[].attach` |
| `auto_step` | `modelPath`, `outPath`, `force`, `maxPerStep` | 按物理支撑顺序重排 `parts[].step` 并补全说明书步骤元数据 |
| `model_validate` | `modelPath`, `photosPath`, `seamAudit`, `motionAudit`, `assemblyAudit`, `wheelGroundAudit`, `strictAssembly` | 全项物理与结构裁判：零穿模、全连通、步序合法、防局部假断连/通缝/单凸点悬臂、机构扫掠与装配可达性 |
| `observations_check` | `observationsPath`, `modelPath`, `diffReportPath` | 防锚定核对：验证观察清单件数区间与所引照片是否通过 `structuralGate` |
| `plan_check` | `planPath`, `bomPath`, `modelPath` | 守门员核对说明书步骤总和与 BOM/模型零件总数严格守恒 |

### 阶段 4 · 可开合机关发现、扫掠验证与开合预览

| 工具名 | 关键入参 | 何时调用 |
|---|---|---|
| `mechanism_discover` | `modelPath`, `partIds` / `module`, `range`, `id` | 自动扫描 `bar↔clip` / `pin↔hole` / `ball↔socket` 与目录 `hinge`，列出真实转轴、`rigidLocks` 凸点锁死点、正负最大无碰角与拔出净空 |
| `mechanism_manage` | `modelPath`, `outPath`, `op` (`test`/`upsert`/`remove`), `id`, `type`, `module` / `parts`, `autoAxis`, `includeImage`, `rejectOnNewError` | 试算或写入 `mechanisms[]`；开启 `autoAxis: true` 自动填轴与推荐行程，开启 `includeImage: true` 生成 `[Closed | Open]` 双格对比图 |

### 阶段 5 · 视觉闭环对账、面内砖缝诊断与最终交付

| 工具名 | 关键入参 | 何时调用 |
|---|---|---|
| `model_render` | `modelPath`, `preset` (`single`/`four-view`/`six-view`/`custom`), `module`, `partIds`, `mech`, `showGrid` | 渲染 LDraw 多视角或单模块/指定机关开度隔离图，让 VLM 直接目视对比实拍 |
| `diff_run` | `modelPath`, `photosPath`, `dir`, `mode`, `whiteRescue`, `includeImages`, `maxImages` | 多视角数值对账（须同时满足 `overall.score >= 0.6` 且 `structuralGate.passed === true`）；可附带最低分/否决视角图直传 VLM |
| `part_f1_gate` | `gtReport` / `gtReportPath`, `ceilings` / `ceilingsPath`, `floors`, `ratios`, `previous` | 执行 Part-only / Part+Color / Connection F1 与可达上界双门禁（缺上界时 fail-closed 返回 `ceiling-missing`） |
| `region_diagnose` | `modelPath`, `photoPath`, `az`, `el`, `regionNorm`, `whiteRescue`, `includeImage` | 突破外轮廓 IoU 盲区，分 3×3 网格+自定义框计算面内砖缝相似度 `internalEdgeSim` 与 1D 垂直位移 `estimatedShiftY` |
| `calibrate_pose` | `modelPath`, `photosPath`, `photoId`, `dir` | 单张照片机位反标定，判断实拍方位/俯仰与清单标注是否偏差 >15° |
| `optimize_run` | `sessionId`, `workRoot`, `maxRounds`, `assumeSymmetry` | 对会话目录执行预算受控的多轮自动试算与 CAS 原子采纳微调 |
| `export_bundle` | `modelPath`, `format` (`viewer`/`booklet`/`ldraw`), `outPath`, `geom` | 最终验收通过后导出单文件 3D 交互网页 `.viewer.html`、A4 拼装书 `.booklet.pdf` 或 `.ldr`/`.mpd` |

---

## 三、六阶段标准编排循环与验收门槛

### 阶段 0：照片建档、背景策略决策与掩膜预检
1. 先看用户提供的照片清单/实物背景类型，按以下规则选择掩膜策略：
   - **打印了 BrickKit A4 标定垫** → 先调 `calibration_mat_detect(photoPath)` 验证标靶解码与白平衡增益，随后 `mask_gen(strategy: "mat")`。
   - **放在单色或双色（如 16×16 绿+蓝）乐高颗粒底板上拍** → 调 `mask_gen(strategy: "chroma-baseplate", chromaColor: "auto")` 自动剥离双色底板与塑料高光反射，保留纯白积木主体。
   - **浅灰/纯色哑光背景** → `photo_init` 后运行 `mask_gen(strategy: "default")`；若模型含大面积白色零件在白/浅底上丢边，在 `scaffold_generate`、`diff_run`、`region_diagnose` 中显式传 `whiteRescue: true`。
2. 运行 `check_photos` 与 `mask_preflight`。
   - **验收门槛**：`check_photos` 无阻塞缺视角；`mask_preflight` 无大面积 `fragmented` 失败照片。若实拍视角残缺或反光烂掩膜无法修复，先让用户补拍（可调 `photo_plan` 输出清单）。

### 阶段 1：全局尺度反解、模块规划与内部空腔/支撑推导
1. 调用 `photo_slice(bands: 7)` 获取逐层宽度轮廓与俯视对称度；如怀疑局部细节看不清，调用 `photo_crop(showGrid: true)` 放大裁切并用网格数清凸点数与层厚。
2. 结合用户多角度照片与 `photo_slice` 结果，在工作计划中明确拆解出模型模块树：
   - 例如：`base`（底座/底盘）、`core_frame`（内部错缝骨架）、`shell_front` / `shell_sides`（SNOT 侧装与外观壳）、`subassembly`（独立屋顶/机翼/车头）以及 `mechanisms`（可开合门/盖/炮塔）。
   - **内部隐蔽支撑与空腔预留推理**：标出必须留空的位置（门内通道、驾驶室座椅、可动件扫掠空间、拱洞下方），以及外部大悬臂下方/高大侧墙后方所需加厚的错缝支撑砖柱（提前规划好这些内部砖设为 `status: "inferred"`）。
3. 若模型存在未确认的隐藏结构、双义对称或用户手中实物配袋可用，先调 `grill_scan` 生成高信息增益问题，通过对话由用户拍板后再调 `grill_apply` 写入 `observations.json`。
4. 对于主体块状/对称塔架或机身机翼模型，可先跑 `scaffold_generate` 生成初版无穿模脚手架，或直接创建最小底座 `.brick.json` 作为装配锚点。若已有一份合法 observations v2，可在同一次调用里带 `partAccurate: true` + `observationsPath`（或内联 `observations`）把内部空腔与表面类型作为软先验传入，门禁与回包核对见**第七节**。
   - **验收门槛**：确定三向主尺度 `[W, D, H(片)]`、模块清单与空腔位置。

### 阶段 2：视觉选件、精准取色与现实可买性核对
1. 对外观关键件（斜坡、支架、门框、把柄、夹板、特殊曲面件），**禁止盲背件号**：
   - 有局部特写图时：调 `identify_part(imagePath, includeImage: true, topK: 6)` 获取几何匹配候选与双视角图版，人/VLM 目视比对选出真件。
   - 按尺寸/连接器找件时：调 `catalog_search(query, hasClips/hasBars/hasSideStuds..., includeImage: true, previewLimit: 8)` 看图选型。
2. 颜色判断不能仅靠肉眼在偏色照片下猜：用 `sample_color(photoPath, rect, wbRect)` 取 CIELAB 主色（白平衡区取标定垫白/灰块或照片纯白参考区）后再对照 `colors_list`。
3. 若提供了零件库或需要保证现实可买：用 `color_availability_check` 核对单件或整模型，或在 `catalog_search` 中传 `colorAvailabilityPath` + `colorFilter` 自动跳过不可买组合并拿 Lab 近似替代色；若提供了零件袋，用 `bom_bag_check` 校核超用。
   - **验收门槛**：核心结构件与外观特征件均完成目录与色号确认（不存在库外幻觉件号）。

### 阶段 3：分模块搭建、物理防呆与阶段性静态验收
1. **先划分模块再装件**：用 `module_manage(op: "upsert", ...)` 建好模块目录；能拆开单独拼再整体安上的组件（屋顶、机翼、模块化上盖），设 `subassembly: true` 与 `autoAttachStep: true`。
2. **由下而上、由内向外精确扣合**：
   - 先铺底座与核心错缝骨架（避免 ≥6 片垂直通缝，内部不可见件显式设 `status: "inferred"`，存疑设 `status: "uncertain"`）。
   - 安装侧装件（SNOT/支架）或非明显对齐件时，先调 `studs_inspect` 查凸点序号，再用 `snap_compute` 或 `candidates_enumerate` 查可用落位，最后调用 `model_edit(op: "add", on: ..., stud: ..., receptor: ..., rejectOnNewError: true)`。
3. **每完成一个模块做两件事**：
   - 调 `model_validate(seamAudit: true, motionAudit: true)` 验证零穿模、零悬空、零 `seam-disconnected` / `vertical-through-seam` / `cantilever-single-stud` / `stud-intrusion`；
   - 调 `model_render(module: "<模块id>", preset: "four-view")` 看单模块多视图是否与照片对应区块吻合。
   - **验收门槛**：全模型拼接完毕后 `model_validate(seamAudit: true, motionAudit: true, assemblyAudit: true)` 必须 `"ok": true` 且 `errors.length === 0`。

### 阶段 4：可开合机关发现、扫掠试算与视觉开合复核
1. 对每个活动模块或零件调用 `mechanism_discover(modelPath, module / partIds)`：
   - 若 `rigidLocks` 非空 → 存在被顶/侧凸点扣死的刚性连接，必须先用 `model_edit` 将扣死砖换为光面砖/缩进支撑留出活动间隙。
   - 查看 `hingeAxes` 中各候选轴的 `offAxisConnectors`（必须为空，否则多轴承不同轴会报 `hinge-overconstrained`）、`maxPosDeg` / `maxNegDeg` 与 `blockers`。
   - 对整体可取下部件，检查 `removableClearance.liftUp.clear` 是否为 `true`。
2. 先用 `mechanism_manage(op: "test", autoAxis: true, includeImage: true)` 非破坏性试算，目视检查回传的 `[Closed | Open]` 双格对比图是否符合实拍打开姿态（`mech_*_open`）。
3. 确认无误后调用 `mechanism_manage(op: "upsert", autoAxis: true, outPath: ...)` 写入并附实拍 `evidence`。
   - **验收门槛**：零 `mech-axis`、`mech-locked`、`hinge-overconstrained`、`mech-clearance`、`mech-collision` 错误，且打开姿态视觉图与实拍打开照片一致。

### 阶段 5：多视角视觉对账、面内诊断与交付导出
1. 运行 `model_render(preset: "six-view")` 人工/VLM 审视四向+顶底；若存在偏斜，检查 `-x`（左）与 `+x`（右）方向约定及对称性。
2. 运行 `diff_run(modelPath, photosPath, dir, includeImages: true, maxImages: 4)`：
   - 优先排查 `structuralGate.failedViews` 与最低分视角附图；
   - 若疑似相机机位标注偏差 → 先调 `calibrate_pose`；偏差 >15° 时修正 `photos.json` 方位/俯仰后再重跑 `diff_run`；
   - 若外轮廓 IoU 已较高（例如 ≥ 0.7）但肉眼看内部砖缝/条纹/高度错位 → 对该角度调 `region_diagnose(includeImage: true)` 查看最差网格与 `estimatedShiftY`，精确按像素换算调整层高（1 片 = 3.2mm，1 砖 = 3 片）。
3. 对局部高度或比例微调后，复跑 `model_validate(seamAudit: true, motionAudit: true)` 与 `diff_run`。若出现 `step-order`，按第八节核对步序，保留用户自定步骤。
4. **双门槛达标后导出**：确认 `overall.score >= 0.6` 且 `structuralGate.passed === true`、且零静态错误后，依次调用 `export_bundle(format: "viewer")`、`export_bundle(format: "booklet")`、`export_bundle(format: "ldraw")`。

---

## 四、即拷即用的 VLM 提示词模板

### 模板 A：系统级常驻指令（System Prompt）

```text
你是 BrickKit 乐高实拍重建工程师，通过 MCP 工具读取照片、搜索目录、组装 3D 模型并完成物理与视觉双验收。必须严格遵守：
1. 找件必看图：禁止盲背 LDraw 编号；搜索或识别零件时开启 includeImage: true 查看 3/4+TOP 双视角图版再做决定。
2. 拼插必计算：禁止手算偏心/侧装/转接坐标；使用 studs_inspect + snap_compute / candidates_enumerate + model_edit(on:..., rejectOnNewError:true)。
3. 阶段必验真：每个模块完成后立刻运行 model_validate(seamAudit: true, motionAudit: true)，任何穿模/假断连/垂直通缝/凸点入侵/单点悬臂必须当场解决。
4. 机关必扫掠：声明可开合机构前先跑 mechanism_discover 检查 rigidLocks 与净空，再用 mechanism_manage(autoAxis:true, includeImage:true) 核对开关双态图。
5. 存疑不编造：不可见内部支撑标 status:"inferred"，不确定外观件标 status:"uncertain"，有关键歧义用 grill_scan 向用户核实。
6. 交付看双门：最终必须同时通过 model_validate(errors=0) 与 diff_run(overall.score>=0.6 且 structuralGate.passed=true)，并用 region_diagnose 与 model_render(six-view) 复核面内细节。
```

### 模板 B：多角度实拍从零重建指令（对应 MCP Prompt `reconstruct-from-photos`）

请通过 MCP 调用 `reconstruct-from-photos`，传入 `photosDir`、`modelName`，可选 `backgroundMode`（`auto`/`mat`/`chroma-baseplate`/`plain`）、`colorAvailabilityPath`、`bomPath`。已有 observations v2 时传 `observationsPath`（见第七节）。想看图选形时传字符串 `choiceDims`（如 `8x8x29`，见第八节）。两者都给时优先用清单，均省略则沿用原流程。

### 模板 C：局部砖缝与比例精修指令（对应 MCP Prompt `refine-model-regions`）

请通过 MCP 调用 `refine-model-regions`，传入参数：`modelPath`、`photosPath`、`photosDir`、可选 `focusArea`。核心思路：用 `diff_run(includeImages: true)` 定位最低分或 `structuralGate` 否决视角 → `region_diagnose(includeImage: true)` 检查面内 `estimatedShiftY` → `photo_crop(showGrid: true)` 放大数片高/凸点数 → `model_edit(rejectOnNewError: true)` 精准修改。

### 模板 D：可动机关发现与扫掠验收指令（对应 MCP Prompt `verify-and-rig-mechanisms`）

请通过 MCP 调用 `verify-and-rig-mechanisms`，传入参数：`modelPath`、可选 `module`、`outPath`。核心思路：`mechanism_discover` → 解除 `rigidLocks` → 调整妨碍扫掠的静件 → `mechanism_manage(op:"test", autoAxis:true, includeImage:true)` → 确认后 `op:"upsert"`。

### 模板 E：疑难零件看图选件指令（对应 MCP Prompt `pick-part-visually`）

请通过 MCP 调用 `pick-part-visually`，传入参数：`photoPath`、可选 `query`、`colorAvailabilityPath`、`colorFilter`。核心思路：`sample_color` 定 LDraw 主色 → `identify_part(includeImage: true)` 与 `catalog_search(includeImage: true)` 获取图版对比 → 需要现实可买性时调 `color_availability_check`。

---

## 五、常见失败模式与排障速查表

| 现象 / 报错 | 根因定位 | 标准处置动作 |
|---|---|---|
| **颗粒板底板把模型粘在一起、或高光打穿前景掩膜** | 亮面 ABS 颗粒板反光及双色拼缝破坏默认静态背景建模 | 调 `mask_gen(strategy: "chroma-baseplate", chromaColor: "auto")` 并跑 `mask_preflight` 确认主连通块占比正常 |
| **白色积木在浅灰/白底照片里边缘被吃掉** | 前景亮色与背景色差低导致轮廓内缩 | 在 `scaffold_generate`、`diff_run`、`region_diagnose` 显式开启 `whiteRescue: true` |
| **外轮廓 IoU ≥ 0.8，但正面窗格/花纹明显错层** | 纯轮廓对齐对内部水平线不敏感 | 对该视角调用 `region_diagnose(includeImage: true)` 查看 `estimatedShiftY` 符号与像素偏移量，换算成片高用 `model_edit` 上下微移对应砖层 |
| **单张照片 `diff_run` 得分畸低或触发 `structuralGate` 否决** | 多为 `photos.json` 方位/俯仰标反，或零件坐标偏置/风车歪斜 | 先跑 `calibrate_pose` 看 `best.az/el`：偏差 >15° 先修 `photos.json`；机位无误时调 `convert_diagnose` 看对称性与宽厚告警并看 `diff_run(includeImages: true)` 附图修正 |
| **接手半成品模型怎么调局部都过不了** | 被前序错误的零件断言或 `observations.json` 锚定 | 依次跑 `diff_run`、`observations_check`、`convert_diagnose`，一旦出现 `obs-poisoned-evidence` 或 `thicknessMismatch` / `seamDiagnosis.hasDetachedCantilevers`，**立即推翻旧模块重搭**，绝不缝补 |
| **报 `mech-axis` / `mech-locked` / `hinge-overconstrained`** | 转轴手填偏离连接器、被相邻凸点扣死，或多片合页不同轴 | 调 `mechanism_discover` 检查 `rigidLocks`（先拆锁死凸点）与 `offAxisConnectors`（保证同轴），再以 `mechanism_manage(autoAxis: true)` 替代手算 `pivot`/`axis` |
| **模型颜色或零件现实中买不到** | 选用了目录冷门色与非量产件号组合 | 对特定零件或整模型调 `color_availability_check`，或给 `catalog_search` 传 `colorAvailabilityPath` + `colorFilter` 采用 Top-3 ΔE 近似可买色 |
| **报 `floating` / `overlap` / `stud-intrusion` / `seam-disconnected`** | 手写非整格坐标、上下层未错缝跨接或板底吞入侧凸点 | 停用裸 `at` 坐标，改用 `studs_inspect` + `snap_compute`；侧装多层件核对 `snot` 递增；长墙体相邻层交替 90° 错缝压住竖缝 |

---

## 六、MCP 服务端接入速查

```json
{
  "mcpServers": {
    "brickkit": {
      "command": "node",
      "args": ["cli/brickkit.mjs", "mcp"]
    }
  }
}
```

- **可用只读资源（Resources）**：
  - `brickkit://docs/vlm-playbook`（本编排指南）
  - `brickkit://docs/workflow`（[AGENTS.md](file:///d:/Project/brickkit/AGENTS.md) 工程红线与 CLI/Builder SOP）
  - `brickkit://schemas/brickbuild`（`.brick.json` Schema 规范）
  - `brickkit://catalog/summary`（精选与扩展目录摘要）
- **可用参数化工作流提示词（Prompts）**：
  - `reconstruct-from-photos`
  - `refine-model-regions`
  - `verify-and-rig-mechanisms`
  - `pick-part-visually`

---

## 七、observations v2 软先验输入（`scaffold_generate`）

`observations` 是**从照片中可见、或用户已确认**的证据整理成的几何意图清单。把它传给 `scaffold_generate`，内部空腔与表面类型就由拟合器按软先验落地，VLM 不必手算这些位置。

| 入参 | 含义 |
|---|---|
| `observations` | 内联 observations v2 对象（整份清单） |
| `observationsPath` | observations v2 文件路径；与 `observations` 二选一，走同一套路径安全解析 |

使用条件：

1. 两个参数只能给一个；都不给时 `scaffold_generate` 的行为、脚本与回包保持原样。
2. 必须显式 `partAccurate: true`：先验只由零件级拟合器消费，工具不会替你打开。
3. 不能与 `l4: true`、`noVisualHull: true` 同时用（这两条路径不消费先验）。
4. 清单要合法且能编译出可用先验：`format: "brickbuild-observations"`、`version: 2.x`，且 `surfaces` / `cavities` / `assemblies` / `inventory` 至少有一段。
5. `photos[].id` 与各段 `evidence` 必须来自本次 `photosPath` 的照片集。
6. 全部先验无效 → 返回 `ok:false`（`obs-priors-unusable`）；部分无效 → 仍然成功，问题记在 `warnings`。

### 示例

```json
{
  "format": "brickbuild-observations",
  "version": "2.0",
  "photos": [{ "id": "front" }, { "id": "side" }],
  "surfaces": [
    {
      "id": "roof-slope",
      "kind": "slope",
      "region": { "x": [2, 4], "y": [12, 14], "z": 0 },
      "evidence": ["front"]
    }
  ],
  "cavities": [
    {
      "id": "cabin",
      "kind": "hollow",
      "region": { "x": [2, 7], "y": [1, 6], "z": [2, 5] },
      "evidence": ["front", "side"]
    }
  ]
}
```

- `region` 用格子数 / 片数（`x`、`z` 为格，`y` 为片）：整数表示单层或单格，`[min, max]` 为闭区间，缺省某轴表示该轴不设限；空腔至少要有一个有界轴。
- `surfaces[].kind` 取 `slope` / `cslope` / `round` / `tile` / `plate` / `arch` / `step` / `box`；`cavities[].kind` 取 `through-hole` / `recess` / `hollow`。
- 与网格无交集、空腔无界、目录里没有的件号不会报错，只会不生效并记进 `warnings`。

### 回包怎么读

`partAccurate.observationPriors` 只记录拟合器的实测值：

| 字段 | 读法 |
|---|---|
| `enabled` | 先验通道是否打开；打开不代表命中 |
| `surfaceHints` / `surfaceHintHits` | 编译出的面先验条数 / 按 kind 记录的**命中格数**（`{}` 表示一条都没用上） |
| `cavityBoxes` / `cavityVoxels` / `cavities` | 空腔盒数 / 实际挖掉的体素数 / 生效空腔 |
| `cavitiesRejected` / `cavityRejections` | 空腔是否被硬不变量拒收，以及逐条原因 |
| `snotHints` / `preferredFamilies` / `inventoryHints` | 侧装意图条数 / 家族偏好数组（`[{ family, h, weight }]`）/ 件号软先验条数 |
| `warnings` | 编译期告警码（`obs-region-out-of-bounds`、`obs-priors-catalog-missing` 等）；非空即有几何没生效 |

回包顶层 `observations` 记录本次实际接受的清单：`source`（`inline` / `path`）、`sections`、`priors`（各段编译条数与 warning 码）。

### 失败处理

| `code` | 含义 | 处置 |
|---|---|---|
| `obs-source-conflict` | 两个参数都给了 | 只留一个 |
| `obs-requires-part-accurate` | 没显式 `partAccurate: true` | 补上 |
| `obs-mode-unsupported` | 与 `l4` / `noVisualHull` 组合 | 去掉其中一个 |
| `obs-invalid` / `obs-schema-invalid` | 不是对象、`format` 不对、`kind` 或 `region` 非法 | 按 `detail` 改清单，不要猜着改坐标 |
| `obs-v1-unsupported` | `version < 2` | 升级到 v2，或去掉参数 |
| `obs-empty` | v2 合法但四段全空 | 补真实几何，或去掉参数 |
| `obs-photo-mismatch` | 照片 id 未声明、`evidence` 引用了未声明的照片，或引用不在本次照片集 | 只用 `photos.json` 里真实存在的 id；必要时看 `detail`（其中可能含 `obs-evidence-unknown`） |
| `obs-priors-unusable` | 编译后一条可用先验都没有 | 看 `detail` 的告警码；照片确认不了的几何不要写 |
| `obs-fit-failed` | Visual Hull 未启用或拟合零零件 | 先修照片、掩膜与尺度（`check_photos`、`mask_preflight`、`dims`） |
| `obs-not-applied` | 计划或脚本没用上拟合结果（退回模板骨架） | 如实报先验未生效，改用纯照片路径 |

照片看不到、用户也没确认的几何不要写成 `region` 数字去凑先验：先 `grill_scan` 向用户确认，或去掉 `observationsPath` 走纯照片路径，并在模型里把该结构标 `status: "inferred"`。

---

## 八、看图选形（`photo_choices`）

先确认 `dims`（宽格 x 深格 x 高片），尺寸未知就先标定或询问用户。只判断各张照片中**角标框内的可见表面**。每题的 3–4 个目录代表件只示意形状，不能证明实物用了哪个件，也不能据此推断内部空腔。不要按字母顺序猜答案。不同角度的证据冲突或看不清时选 `?`。

用已连接的 MCP 客户端试一题。`maxTasks` 可取 1–12，默认 6。首次调用默认 `includeImages: true`，返回 `format: "brickkit-photo-choices"`、`version: "3.0"`，`content` 中的 PNG 按 `tasks` 顺序排列。每题只公开 `taskId`、`views`（原图 `photoId` 和归一化 `rectNorm`）及 `options`。

```js
const source = {
  photosPath: 'bench/fixtures/cottage.bench.photos.json',
  dir: 'bench/fixtures/cottage-photos', dims: '8x8x29',
};
const args = { ...source, maxTasks: 1 };
const { content, structuredContent: quiz } = await client.callTool({ name: 'photo_choices', arguments: args });
if (!quiz.ok) throw new Error(quiz.error);

const [image] = content.filter((block) => block.type === 'image');
if (!image) throw new Error('没有可供判断的图像，请核对照片与警告');
// 在客户端显示 image，对照 quiz.tasks[0].options。有把握才把 '?' 换成对应选项 ID。
const answers = [{ taskId: quiz.tasks[0].taskId, optionId: '?' }];
const { structuredContent: result } = await client.callTool({
  name: 'photo_choices', arguments: { ...args, setId: quiz.setId, answers },
});
if (!result.ok) throw new Error(result.error);
if (result.observations) {
  await client.callTool({
    name: 'scaffold_generate',
    arguments: { ...source, partAccurate: true, observations: result.observations, outPath: 'out/gen-cottage.mjs' },
  });
}
```

- 每个答案只提交 `taskId`、`optionId` 和可选的 `confidence`（默认 0.7）。`?` 或置信度低于 0.5 的题记入 `skipped`。答题时可加 `outPath` 保存 v2 清单。没有可采纳答案时返回 `observations: null`，不写文件。保留无提示基线，若需生成基线脚手架则省略 `observations`，不要传空值或空清单。
- 第二次调用不回图。保留首次参数和照片原件，遇到 `choice-set-mismatch` 就重新取图答题。`choice-answer-invalid` 时按本轮题目核对选项。非空的 v2 清单顶层标有 `scope: "local-surfaces"`，整份原样传给 `scaffold_generate`，不补写坐标或照片引用。按下面的回包字段核对 `partAccurate.observationPriors`。

### 只出物理可行题（`mode: "feasible"`，可选）

缺省模式（不给 `mode` 或显式 `mode: "surface"`，两者等价）的 A/B 只是形状示意，未必装得上。给同一次调用加 `mode: "feasible"` 就换一套题面：引擎先按真实无提示拟合出完整普通件，再跑 `searchLocalSurfaces` 预检，只把「当前原件」和「一种确实可执行的替换方案」配成 A/B，第三项固定 `?`。两项顺序在服务端确定性打散，题面不透露哪个是当前方案。只选择被照片支持的外露形状，无需用户或弱模型提供坐标。

题面仍只有 `taskId`、`views`（`photoId` 与原图未旋转画面的 `rectNorm`）和 `{id, kind, label}`，没有 `region`、三维坐标、件号、来源身份或基线标记；私有区域与两套渲染零件只留在服务端用于生成对照图。

```js
const args = { photosPath, dir, dims: '8x8x29', mode: 'feasible', maxTasks: 2 }; // 两次调用都传同一组
const { content, structuredContent: quiz } = await client.callTool({ name: 'photo_choices', arguments: args });
if (!quiz.ok) throw new Error(`${quiz.code}: ${quiz.error}`); // choice-no-feasible-options 即本轮没有合格题

// 先看出题回包 content 里的对照图（按 tasks 顺序），再把 '?' 换成 A 或 B；没把握就保留 ?
const answers = [{ taskId: quiz.tasks[0].taskId, optionId: '?' }];
const { structuredContent: result } = await client.callTool({
  name: 'photo_choices', arguments: { ...args, setId: quiz.setId, answers, outPath: 'out/feasible.observations.json' },
});
if (!result.ok) throw new Error(`${result.code}: ${result.error}`); // 先查 result.ok，再看 result.observations
if (result.observations) {
  const { structuredContent: scaffold } = await client.callTool({
    name: 'scaffold_generate',
    arguments: {
      photosPath, dir, dims: '8x8x29', // 与出题时同一照片集与同一 dims
      partAccurate: true, localSearch: true, outPath: '.tmp/gen-feasible.mjs',
      observations: result.observations, // 原样传，不补写坐标或照片引用
    },
  });
  if (!scaffold.ok) throw new Error(`${scaffold.code}: ${scaffold.error}`);
  for (const region of scaffold.partAccurate?.observationPriors?.search?.regions ?? []) {
    if (!region.applied) console.warn(region.id, region.reason); // 未采纳的区域照实报告
  }
} // result.observations 为 null（没有替换）时不要调用，也不写文件
```

- 只支持逐件、同层同高同颜色的 `box` / `round` / `plate` / `tile` 互换或拆分。出现新砖缝的替换必须先调用生产 `scoreBoundaryEvidence` 并通过才会展示，不把「多一条缝」当成自动正确。
- `stats` 是实测计数：`baselineParts`（无提示基线的零件数）、`probed`（预检过的区域数）、`feasible`（其中合格数）。合格题有多少出多少，没有则返回 `ok: false`、`code: "choice-no-feasible-options"`；不要改阈值、放宽视觉或物理门禁、也不要注入历史答案来凑题数。
- `kept` 是明确保留原件的 `taskId`，走原方案时 `observations: null` 且不写文件；`skipped` 是未答、选 `?` 或置信度低于 0.5（默认 0.7）的题。只有选了替换方案才生成 `scope: "local-surfaces"` 的 v2 清单。
- 真实预检只保证该题的替换在物理上站得住，**不保证更像**；交给 `scaffold_generate` 后仍要逐区看 `reason`，未采纳的区域如实报告，也不据此声称还原精度一定提升。
- 换照片、换尺寸或改 `maxTasks` 就重新出题：两次调用必须沿用同一 `mode` / `dims` / `maxTasks` 与同一照片集，否则按 `choice-set-mismatch` 拒绝。

### 双向复核（`verifyPair: true`，可选，仍属 `mode: "feasible"`）

还想确认「替换是否真的更像」时，用同一组参数出两次题：第一次加 `verifyPair: true`，第二次再加 `reverse: true`。引擎仍先跑同样的单题物理预检，再用独立评分比较「当前原件」与「替换方案」在真实照片上的差异，只留下两边图像确实可分的位置，并把「基线本身误差大、替换有正向照片证据、差异明显」的题排在前面；没有可测差异的候选直接不出。`stats.measurable` / `stats.improving` 按**探测所得候选池**计数（池里有可比较差异的、替换有正增益的候选各多少），不是本次展示的题数，也不含单题评分；题面仍无区域或基线身份。

```js
const pair = { photosPath, dir, dims: '8x8x29', mode: 'feasible', verifyPair: true, maxTasks: 2 };
const q1 = (await client.callTool({ name: 'photo_choices', arguments: pair })).structuredContent;
const q2 = (await client.callTool({ name: 'photo_choices', arguments: { ...pair, reverse: true } })).structuredContent;
const bad = [q1, q2].find((q) => !q.ok);
if (bad) throw new Error(`${bad.code}: ${bad.error}`); // choice-no-measurable-options：本轮没有可复核的题，保留原件
if (q1.setId !== q2.setId) throw new Error('两次题面不属于同一题集'); // taskId 也不变，只是 A/B 内容对换

// 两轮各自看图、互不参照：字母按眼前那份题面选，没把握就填 '?'，不要先预设成 A 或 B。
const answers = [{ taskId: q1.tasks[0].taskId, optionId: 'A', confidence: 0.8 }];
const reverseAnswers = [{ taskId: q2.tasks[0].taskId, optionId: 'B', confidence: 0.8 }]; // 同一实物方案在第二份里换了字母
const { structuredContent: result } = await client.callTool({
  name: 'photo_choices',
  arguments: { ...pair, setId: q1.setId, answers, reverseAnswers, outPath: 'out/paired.observations.json' },
});
```

- 答题时只用 `verifyPair: true`（`reverse` 只在出题可用），并同时提交 `answers` 与 `reverseAnswers`：两组按 `taskId` 一一对应，字母各按自己那份题面读，引擎把第二组反转回真实身份再比对。缺一组、重复 `taskId`、夹带越权字段、跨模式或过期 `setId` 都整批拒绝，不写盘。
- 两组都有效（非 `?`、置信度不低于 0.5，默认 0.7）且指向同一真实方案才算通过：都指向原件进 `kept`；都指向替换且该题照片证据有正增益才产出 `scope: "local-surfaces"` v2，`confidence` 取两组较小值；指向不同方案、任一组不确定或证据不支持都进 `skipped`。
- 答题后回包多一个按题序排列的 `review`：`{taskId, reason, baselineScore, alternativeScore, gain, views}`，`reason` 取 `replace`（产出 v2）、`keep`（保留原件）、`uncertain`（一组未答/选 `?`/置信度不足）、`disagree`（两组指向不同方案）、`no-visual-gain`（两组都选替换但照片证据不支持）。`baselineScore` / `alternativeScore` 在 [0,1]，`gain` 是两者之差，只说明这组对比的可比较程度，**不能**当成还原精度或采纳凭据。
- 没有采纳时仍然 `observations: null`、不写盘；配对清单与非配对的可行题清单不通用，别混传。两次出题要独立判断（别把第一次的答案告诉第二次），否则复核没有意义。视角不足或两边图像不可分时本轮可能不出题，保留原件即可，也不代表精度提升。

### 局部清单的回包字段

`photo_choices` 产出的清单顶层带 `scope: "local-surfaces"`，编译后只出现在 `partAccurate.observationPriors` 里。不传 `localSearch` 时按整批处理：

| 字段 | 读法 |
|---|---|
| `enabled` | 只表示拟合器执行了提示通道，是**尝试**，不代表采纳 |
| `applied` | `true` 才说明这份局部方案被采纳、且确有选件变化；`false` 时整批保留基线 |
| `attemptedSurfaceHintHits` | **尝试**命中的格数（按 kind），回退时仍记录实际试过的命中 |
| `surfaceHintHits` | **最终采纳**的命中格数；`applied: false` 时为 `{}` |
| `warnings` | `applied: false` 时带一条 `obs-local-*` 原因码 |

`applied: false` 的四个原因：

| `code` | 含义 | 处置 |
|---|---|---|
| `obs-local-no-hit` | 没有命中任何局部表面格 | 核对 `region` 是否落在模型内，看照片重新答题 |
| `obs-local-unchanged` | 命中了，但最终选件与基线一致 | 属正常结果，无需改清单 |
| `obs-local-outside-region` | 局部方案改动了提示区域之外的零件，已回退 | 提示与周围结构不相容，如实说明未生效 |
| `obs-local-unsafe` | 局部方案未通过结构或尺度检查，已回退 | 如实报告未生效，退回纯照片路径或请用户确认 |

`applied: true` 也只说明本轮选件按看图结果落地，**不能**据此声称还原率、相似度或诊断分数提升：这些字段只记录选件变化与回退原因。上述约定仅适用于 `photo_choices` 生成的局部清单；不带 `scope` 的普通 v2 清单仍按第七节的整模型家族偏好读法，默认提示词（既没有 `choiceDims` 也没有 `observationsPath`）保持原样。

### 逐区域试拼（`localSearch: true`，可选）

只有明确要按区域小范围试拼时才给 `scaffold_generate` 加 `localSearch: true`。开启时必须做到：

1. **显式沿用出题时的同一 `dims` 和同一照片集**（同一个 `photosPath` / `dir`）。清单本身不记录来源尺寸，引擎无法核验两者是否一致；尺寸或照片集变了就重新跑 `photo_choices`，不要复用旧清单。
2. `observations` 要是 `photo_choices` 生成、`scope: "local-surfaces"` 的非空 v2 清单：保留每条 `surfaces[]` 的唯一 `id` 和非空 `evidence`，不删改、不补写坐标或照片引用。
3. 必须同时 `partAccurate: true`；和 `bom` / `bomPath`、`l4`、`noVisualHull` 组合会被拒绝（`ok: false`、`code: "obs-local-search-invalid"`，写盘之前返回）。

```js
if (result.observations) {
  const { structuredContent: scaffold } = await client.callTool({
    name: 'scaffold_generate',
    arguments: {
      ...source, partAccurate: true, localSearch: true, // source 与出题时同一 photosPath / dir / dims
      observations: result.observations, outPath: 'out/gen-cottage-local.mjs',
    },
  });
  if (!scaffold.ok) throw new Error(`${scaffold.code}: ${scaffold.error}`);
  const search = scaffold.partAccurate?.observationPriors?.search;
  console.log(`试拼 ${search?.attempted ?? 0} 区，采纳 ${search?.accepted ?? 0}，验证 ${search?.examined ?? 0} 个候选`);
  for (const region of search?.regions ?? []) {
    if (!region.applied) console.warn(region.id, region.reason); // 逐区域保留原因
  }
} // result.observations 为 null（全部选 ?）时不要调用，保留无提示基线
```

不传 `localSearch` 时仍按原来的整批处理，回包字段也不变；传了才从未提示基线出发逐区域独立试拼，最多验证 64 个候选组合。

### 开启 `localSearch` 时的 `search` 字段

`partAccurate.observationPriors.search` 是逐区域试拼的原样记录，原有 `enabled`、`scope`、`applied`、`attemptedSurfaceHintHits`、`surfaceHintHits`、`warnings` 都保留：

| 字段 | 读法 |
|---|---|
| `attempted` | 发起试拼的区域数 |
| `accepted` | 采纳的区域数；`applied` 即 `accepted > 0` |
| `examined` | 实际验证过的候选组合数，全局上限 64 |
| `regions[].id` / `kind` | 与原始 `surfaces[]` 一一对应 |
| `regions[].applied` | 该区域是否采纳；`removedIds` / `addedIds` 是它实际删掉 / 新增的零件 id，未采纳时为空 |
| `regions[].reason` | 稳定原因字符串；成功固定为 `accepted` |
| `regions[].examined` / `hits` | 该区域验证过的组合数 / 基线可见表面格的实际命中数 |

失败区域的原因按类别阅读，不要拿单个字符串写死分支：

| `reason` | 含义 | 处置 |
|---|---|---|
| `invalid` | 输入本身不合法（清单不是纯 `local-surfaces` v2、网格或目录缺失），命中都无从谈起，整份清单原样退回 | 按上面的显式 `dims` / `scope` / `evidence` 重新出题 |
| `baseline-unsafe` | 基线自身存在结构问题（校验有错、非单一连通，或 `format` / `step-order` 之外的结构告警），仍如实保留实际 `hits`，但一件都不改 | 先修好基线结构再试拼 |
| `no-hit` | 区域内没有命中外露表面格 | 核对 `region` 是否落在模型内 |
| `already-matched` | 命中件的形状已与提示一致 | 正常结果 |
| `no-safe-candidate` | 没有能保持既有扣合且不新增告警的覆盖方案；区域不能完整覆盖同层原件（跨片高 / 跨层 / 跨步、超面积上限或原件伸出提示框外）时会在验证候选前直接放弃，`examined` 可能为 0 | 属正常回退，如实报告未生效 |
| `unsupported` | 该 `kind` 首版不支持（如斜面） | 如实报告未生效 |
| `protected` / `ambiguous` | 涉及锁定件，或同一零件被不同区域给了冲突形状 | 如实报告未生效 |
| `budget` | 达到全局 64 或单区域候选上限 | 收敛提示范围 |
| `low-confidence` | 该题置信度低于 0.5 | 重新看图答题 |

既有 `step-order` 允许继续试拼，但候选**不得新增**任何告警（包括新的 `step-order`）：既有的越序可留在基线上，新增越序的覆盖方案一律不采纳。`surfaceHintHits` 只汇总采纳区域的实际命中，`attemptedSurfaceHintHits` 保留所有试过的命中，未采纳区域的逐条原因留在 `warnings` 里。区域互相隔离：已采纳的不会再被后续改写，一个区域失败不影响其它区域；没有任何采纳时保留基线，未涉及的零件其 `id`、`step`、位置与颜色逐项不变。

试拼只覆盖外露的同层普通矩形薄板/砖、圆件与光面板的互换和拆分/合并；斜面等返回 `unsupported`。含挂载引用、侧装、活动或已确认件保守锁定，用户锁定的零件不会被改动；不把一件砖拆成三层板制造新的砖缝，也不改变总高轮廓、颜色格分布、对外已扣合连接点或外围零件。它只记录实际观测与几何校验结果，不保证提高准确率。

### 补齐整颗直接命中的原件（`expandToParts: true`，可选，更严格）

题目的 `region` 是清单里的**三维格范围**（`x`/`y`/`z` 区间），对应原观察范围；照片上的角标框只是这个范围里可见的那部分在该张照片上的二维投影。实物被框截到的普通砖/板常常只露出一部分，它的**可拆装足迹**（整颗件实际占的格）会伸出原框。默认路径（包括 17-C 的 `localSearch: true`）只在框内改件，伸出框外的原件按 `no-safe-candidate` 保守放弃。`expandToParts: true` 允许在这种情况下试拼**被该提示直接命中**的原件，必要时把占用补出原框。缺省为 `false`。

开启前提（缺一不可，否则写盘之前就返回 `ok: false`、`code: "obs-local-search-invalid"`）：

1. 同时给 `localSearch: true` 与 `partAccurate: true`；
2. `observations` 是 `photo_choices` 生成、`scope: "local-surfaces"` 的合法非空 v2 清单，保留每条 `surfaces[]` 的 `id` 与 `evidence`；
3. 由调用方沿用出题时的同一已标定 `dims` 与同一照片集（`photosPath` / `dir`）：清单不记录来源尺寸，引擎无法核验两者是否一致，复用错了只能自己排查；
4. 与 `bom` / `bomPath`、`l4`、`noVisualHull` 的组合按 17-C 既有规则继续拒绝。

补齐的边界只到直接命中的原件：

- 只补齐被提示直接命中的原件（其 `id` 记进 `expansion.sourceIds`，可以多件）；**不向邻件扩张**，也不沿邻接件连锁推导，不借相邻脚件把范围越推越大。
- 每侧最多扩 1 格；额外总格数最多 4，且不超过原框内已覆盖的格数。
- 扩出的格只允许同颜色、同原形状家族、同高度的补齐件，且与原框内件同层、同片高、同步（不跨层、不跨步），不引入新家族、不改总高轮廓。
- 原始 `region`、`evidence`、`hits` 逐项保持不变，扩出的格只出现在 `expansion` 里。

物理、预算与隔离沿用 17-C 全部规则：同样跑结构、扣合与尺度校验，全局 64 与单区域候选上限，用户锁与外围真实扣点，逐区域隔离与可重放，候选不得新增任何告警。这一步补齐是**可选且更严格的双重验证**：新增的接缝要由真实照片独立核对（只看清单里声明的原始照片 id），没有证据就不采纳。

```js
if (result.observations) { // 全部选 ? 时 observations 为 null，不调用，也不写文件
  const { structuredContent: scaffold } = await client.callTool({
    name: 'scaffold_generate',
    arguments: {
      ...source, partAccurate: true, localSearch: true, expandToParts: true, // source 与出题时同一 photosPath / dir / dims
      observations: result.observations, outPath: 'out/gen-cottage-parts.mjs',
    },
  });
  if (!scaffold.ok) throw new Error(`${scaffold.code}: ${scaffold.error}`); // 先看 ok 与 code/error，再读 search
  const search = scaffold.partAccurate?.observationPriors?.search;
  for (const region of search?.regions ?? []) {
    if (!region.expansion) continue; // 只有实际需要扩出原框的区域才带 expansion
    const { extraCells, sourceIds, visual } = region.expansion;
    console.log(region.id, region.reason, extraCells, sourceIds, visual?.supported ?? null);
  }
}
```

| 字段 | 读法 |
|---|---|
| `regions[].expansion.extraCells` | 超出原框（`region` 的 XZ 范围）的**占地格数**，按 XZ 计、不是体素片数；也不等于 `hits` |
| `regions[].expansion.sourceIds` | 仅被提示直接命中、且足迹确实被原框截到的原件 `id`（整个足迹都在框内的不算），可以多件；不含补齐出来的新件 |
| `regions[].expansion.visual` | `null`，或独立照片核对结果 `{ supported, reason, views, score }`，可能带少量 `diagnostics`；`score` 恒为有限数，`supported: false` 时其余字段照实保留 |
| `regions[].hits` | 仍是基线可见表面格的实际命中数，扩充格不计入 |
| `regions[].examined` | 该区域实际尝试的组合数；做过照片评分的一次也计入 |

只有实际需要扩出原框的区域才带 `expansion`；不需要扩的行、不传 `expandToParts` 的旧路径，以及已完全覆盖的区域，回包字段与 17-C 逐项一致。补齐失败新增一个原因：

| `reason` | 含义 | 处置 |
|---|---|---|
| `insufficient-visual-evidence` | 已有物理可行的补齐候选，但独立照片核对不支持这条新接缝 | 保留基线，`expansion.visual` 是实测的核对结果；**不要**据此说成视觉验证通过 |

没有任何候选通过物理校验时仍用原来的 `no-safe-candidate`、`budget` 等原因；通过物理校验又拿到照片支持的才记 `accepted`。

`expandToParts` 只是允许试拼被直接命中的原件，并为此多加一道照片核对，它不保证提高还原率或准确率，也不改变 `hits` 的读法；照片看不清、证据不足时保持缺省 `false`，让这些区域按 17-C 原样回退。

### 结构搜索（`structureSearch: true`，可选）

不需要用户观察、也不需要模型手算坐标时，用 `structureSearch: true`（缺省 `false`）。它从**无提示 Visual Hull 胜出模型**起步，自己枚举同层同类普通件的拆分、合并、重新铺排与单件一格伸缩，逐个核对物理可行性与真实照片证据，只采纳**一处**最高置信的改动，采纳后不重复搜索。第一批写法固定如下：

```js
const { structuredContent: scaffold } = await client.callTool({
  name: 'scaffold_generate',
  arguments: {
    photosPath, dir, dims: '8x8x29', // 纯照片参数 + 显式 dims（就是雕刻用的那个绝对尺寸）
    partAccurate: true, structureSearch: true,
    outPath: 'out/gen-cottage-structure.mjs',
  },
});
if (!scaffold.ok) throw new Error(`${scaffold.code}: ${scaffold.error}`); // 先看 ok，再读结构搜索记录
const search = scaffold.partAccurate.structureSearch; // 未启用时这个字段不出现
```

它**不需要** `observations` / `observationsPath`，`expandToParts` 只发生在 `localSearch` 里，不是它的子开关。要求全部不满足就在**写盘之前**拒绝：

| 情况 | 返回 | 处置 |
|---|---|---|
| 缺 `partAccurate: true`、缺显式 `dims`（各轴 2 至 256，体素至多 131072）、或与 `modelPath` / `bom` / `bomPath` / `observations` / `observationsPath` / `l4` / `noVisualHull` / `localSearch` / `expandToParts` 组合 | `ok: false`、`code: "structure-search-invalid"` | 按纯照片 + 显式尺寸的写法重发，不要试图用别的开关替代 |
| Visual Hull 没启用或已降级、零件级拟合失败、拟合没有产出零件、诊断里没有搜索记录、或脚手架计划没有实际采用这份拟合模型 | `ok: false`、`code: "structure-search-unavailable"` | 说明这次没有可用的真实基线（例如照片没有主体）；退回无提示基线，不要当成「搜索过但没改」 |

成功回包里的 `partAccurate.structureSearch` 与诊断的 `visualHull.fitStats.partAccurate.structureSearch` 是**同一份**记录（不是一个漂亮摘要）：

| 字段 | 读法 |
|---|---|
| `attempted` | 为打分生成并真的打过照片证据的候选数，全局上限 256 |
| `examined` | 真正跑过物理校验的候选数，全局上限 64 |
| `accepted` | 采纳数，只可能是 `0` 或 `1`（一轮只采纳一处） |
| `rejected` | 按原因计数的对象：`evidence`（照片不支持）、`unsafe`（物理校验不过）、`unchanged`（与原件同形）、`budget`、`no-candidate`、`baseline-unsafe`、`input-invalid` |
| `regions` | 无采纳时 `[]`；采纳时恰好一条 `{ id: 'structure-1', kind, applied: true, reason: 'accepted', removedIds, addedIds, evidence, score }`，`kind` 是 `split` / `merge` / `retile` / `grow` / `trim` 之一，`evidence` 是真正支持这条改动的照片 id |

边界（首版就这么多，别按未写明的自由度期待）：

1. **等占据**：只动同一步、同 Y 层、同片高、同色、同类的普通 `brick` / `plate`，把 1 件拆成多件、多件合成 1 件、或保持占据逐格不变地移缝重铺；圆件、斜面、SNOT、锁件和带挂载/侧装语义的零件一律不参与。
2. **占据变化**：只允许**单个普通长方形砖或板**在自由端沿 XZ 轴向增减一格（增减 1 个 XZ 格，Y 覆盖原件整片高）；新增格必须仍在模型原外形盒内、在网格内且不被别的件占着，缩掉后六个全局边界平面不得消失，改动的端部也不得碰上新邻件造成新接缝。
3. **物理**：零穿模、对外真实扣合逐键守恒、单一连通、双审计零错误且不得新增任何告警；外围零件的 id、颜色、位置与步序守恒，采纳件的 `step` 沿用被替换件。
4. **照片证据**：每条**独立新增接缝**都要自己有窄缝响应（两侧平行对照线不得同样有响应），至少两条非共线已标机位各自支持，并给出真实存在的照片 id；照片把新增缝测成「平」、把消失的真实缝测出来、或某条缝拿不到证据，这一处就不采纳，模型原样返回。大色块交界、持续色阶都不算缝。
5. **只采纳一处**：`accepted` 永不超过 1，也没有「继续搜下一处」的开关。物理合法或得分变化本身都不等于还原更准。

它不改变 `photo_choices` 题集、旧 `setId` 与任何默认路径；未开启时回包与生成脚本逐字不变。照片看不清、没有主体、或证据不足时保持缺省关闭，让这些情况按原来的无提示基线走。

### 多套骨架假设与二维差异图（`multiHypothesis: true`，可选）

同一个显式尺寸下，照片证据常常支持不止一种骨架。`multiHypothesis: true`（缺省 `false`）在无提示 Visual Hull 赢家之外再拟合最多两套完整骨架，用**全部可用视角**各自比较轮廓重合、砖缝响应与尺度，证据不够就保留旧基线：

```js
const { content, structuredContent: scaffold } = await client.callTool({
  name: 'scaffold_generate',
  arguments: {
    photosPath, dir, dims: '8x8x29',   // 纯照片参数 + 显式 dims（与雕刻用的是同一个绝对尺寸）
    partAccurate: true, multiHypothesis: true,
    hypothesisImages: true,            // 可选：有可见差异时回一张 A/B/C 对照图
    outPath: 'out/gen-cottage-hyp.mjs',
  },
});
if (!scaffold.ok) throw new Error(`${scaffold.code}: ${scaffold.error}`); // hypothesis-* 见下表
const hyp = scaffold.partAccurate.hypotheses;  // 未启用时不出现这个字段
```

`hyp` 就是全部结论：`baselineId` / `selectedId` / `selection`（`baseline` = 旧算法赢家仍然胜出，`auto` = 按证据换了另一套，`explicit` = 你按 id 指定）、`tried`、`candidates[]`（`id` 是 64 位小写十六进制内容摘要，另有 `source`、`parts`、`score` 与逐视角 `views[].{photoId,iou,edge,score}`）、`rejected`（按原因计数）。**`candidates` 的顺序就是对照图的 A/B/C 顺序。** 回包 `content` 里的图片就是下面那张对照图（`hypothesisImages: false` 或没有可见差异时没有图片）。

对照图怎么读：第一格是原图局部，后面每格是**同一块裁剪、同一个缩放**下该候选的轮廓与砖缝（中性灰）；字母与 `candidates` 一一对应，图上不标哪套是基线，也不标件号。只看形状是否贴合。**同一投影下内部结构不可辨**——两套骨架可能立面完全一致而内部空腔不同，这种情形看对照图也分不出来，别把它当内部结构的证据。

想换另一套落盘，就把该候选的 `id` 原样放进 `hypothesisId` 重发同一组参数（同一组参数两次运行结果完全相同，所以选中的就是图上那一套）：

```js
const sameArgs = { photosPath, dir, dims: '8x8x29', partAccurate: true, multiHypothesis: true }; // 与上次同一组参数
const target = hyp.candidates.find((c) => c.id !== hyp.baselineId);
const { structuredContent: picked } = await client.callTool({
  name: 'scaffold_generate',
  arguments: { ...sameArgs, hypothesisId: target.id, outPath: 'out/gen-cottage-b.mjs' },
});
if (!picked.ok) throw new Error(`${picked.code}: ${picked.error}`); // hypothesis-mismatch = 这个 id 不属于本轮
if (picked.partAccurate.hypotheses.selectedId !== target.id) throw new Error('摘要与实际落盘不一致');
```

| 情况 | 返回 | 处置 |
|---|---|---|
| 缺显式 `dims`、缺 `partAccurate: true`，或与 `modelPath` / `bom` / `bomPath` / `observations` / `observationsPath` / `l4` / `noVisualHull` / `localSearch` / `expandToParts` / `structureSearch` 组合，或只给 `hypothesisId` / `hypothesisImages` | `ok: false`、`code: "hypothesis-invalid"` | 按纯照片 + 显式尺寸重发；两个子开关只在 `multiHypothesis: true` 时有效 |
| id 不是 64 位小写十六进制，或不在**本轮**保留的候选里（别处跑出来的、过期配置的） | `ok: false`、`code: "hypothesis-mismatch"` | 只用本轮 `candidates[].id`，不要手写，也不要缓存上一次的 id |
| 没有可用的无提示基线、证据模块不可用，或选中的方案与生成的脚手架计划对不上 | `ok: false`、`code: "hypothesis-unavailable"` | 这轮没有可比的真实基线，退回无提示基线，不要当成「比较过」 |

边界：每次仍然只写一份正常脚手架，多假设只决定写哪一套；候选最多 3 套（含基线），纯改 id / `step` / 数组顺序的重复方案在绑定前就被排除；不新增输出文件，也不把像素写进 JSON。`dims` 必须是这次真正声明的绝对尺寸（仓库夹具分别是小屋 `8x8x29`、机甲 `12x6x29`），不要为了对比出差异去改它——改尺寸等于换了一个模型。它比较的是二维投影与照片的重合程度，**不承诺提高还原精度**，也不能替代 `model_validate` 的物理校验：换那套落盘前照样跑一遍校验与 `diff`。

### 运行脚手架后核对步序

1. 对生成的 `modelOut` 调 `model_validate(seamAudit: true, motionAudit: true)`，查看 `warnings`。一次灯笼试跑中，`step-order` 警告从 2 条增至 7 条，表面提示不能保证装配顺序正确。
2. **仅在有 `step-order` 且没有用户自定步骤时**，调 `auto_step(modelPath: <modelOut>, force: true, outPath: <新文件>)`。`force: true` 会整体重排，保留原文件。已有自定步骤时列出涉及的零件，请用户确认如何调整。
3. 按零件 `id` 对照新旧模型，确认只有 `parts[].step` 和 `steps[]` 改变。对新文件重跑 `model_validate(seamAudit: true, motionAudit: true)`，确认步序警告已消除且没有新增错误或警告，再采用新步序。
