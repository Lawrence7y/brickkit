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

## 二、全量 39 个 MCP 工具角色速查表（按阶段分组）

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
| `convert_diagnose` | `modelPath`, `photosPath`, `dir`, `visualHull`, `l4` | 对照照片反解三向格数、诊断对称群（防风车偏置）、层厚过满/以板代砖与接缝窗口可达性 |
| `scaffold_generate` | `photosPath`, `dir`, `outPath`, `dims`, `symmetry`, `archetype`, `whiteRescue`, `partAccurate` | 当主体是规则堆叠或机身-机翼结构时，生成天然无穿模的错缝初稿脚手架脚本（`partAccurate: true` 启用零件级拟合与摘要） |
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
4. 对于主体块状/对称塔架或机身机翼模型，可先跑 `scaffold_generate` 生成初版无穿模脚手架，或直接创建最小底座 `.brick.json` 作为装配锚点。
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
3. 对局部高度/比例微调后，复跑 `auto_step`、`model_validate(seamAudit: true, motionAudit: true)` 与 `diff_run`。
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

请通过 MCP 调用 `reconstruct-from-photos`，传入参数：`photosDir`、`modelName`，可选 `backgroundMode`（`auto`/`mat`/`chroma-baseplate`/`plain`）、`colorAvailabilityPath`、`bomPath`。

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
