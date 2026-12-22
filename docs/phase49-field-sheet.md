# Phase 49 现场空白记录表（打印分发）

**使用方法**：按分隔线裁成三段——表 A（采集人，每槽 1 份）、表 B（**单人盲录，印 2 份**，清点人甲、乙各持一份且互不见）、表 C（保管人，每批次 1 份；其中 C1 开发登记与 C2 隔离登记应**分开保存、分开装订**）。所有栏位现场填写；本表**不含、也不得提前填入**任何清点结果、通过结论或封存结论。

**纸表与电子记录的区别**：`capture.json`、`count-a.json`、`count-b.json` 是工具读取的电子记录；本纸表是现场辅助留痕，不被工具读取。纸面内容要进入电子记录时，由对应角色按字段层级手工誊填（誊填位置见表内标注）。字段含义见[现场采集与封存操作指南](phase49-field-guide.md)与 [Phase 47 协议](phase47-intake.md)。

---

## 表 A · 采集人：拍摄与拆解记录（每槽一张）

### A1 槽位与实物

| 项 | 填写 | 誊填到 capture.json |
|---|---|---|
| 槽位 slotId（D01–D20） | | `slotId` |
| 类别（stack / building / vehicle / figure / snot / mechanism） | | `category` |
| familyId | | `familyId` |
| objectId | | `objectId` |
| 采集日期 capturedAt（YYYY-MM-DD） | | `capturedAt` |

### A2-1 机位登记（每张照片一行，按 photoId 对齐）

角度必须实测（roll 只要求实测且物理合理，竖构图可为 90/180/270，无 ±15° 硬限制）；`poseSource` 每行填 `measured`；sha256 由 `node tools/physical-capture.mjs hashes --slot out/field-round-01/dev/D01` 打印后誊填进 capture.json（换成自己槽的路径），纸面只勾「已回填」。

| photoId | 文件名（photos/ 下） | 方位角实测 | 俯角实测 | 滚转 roll | poseSource | sha256 已回填□ |
|---|---|---|---|---|---|---|
| flat_0 | | | | | measured | □ |
| flat_90 | | | | | measured | □ |
| flat_180 | | | | | measured | □ |
| flat_270 | | | | | measured | □ |
| top | | | | | measured | □ |
| bottom | | | | | measured | □ |
| explode_01 | | | | | measured | □ |
| explode_02（续行） | | | | | measured | □ |
| spread | | | | | measured | □ |
| closed（机关 1，仅 mechanism 槽） | | | | | measured | □ |
| open（机关 1，仅 mechanism 槽） | | | | | measured | □ |
| （续行：每机关 closed/open 各一行；追加拆解/证据照另起行） | | | | | measured | □ |

### A2-2 掩膜与审核（与 A2-1 按 photoId 对齐，逐张审核）

说明：`subject` 主体框完整不切边；`background` 背景未混入；`details` 细件未被吞；`scale` 标尺未混入主体掩膜、未挡零件——**每组首张须有同平面标尺，其余照片不要求标尺可见，但每张的 scale 项都要核对**。可用 `node tools/probe-photo-mask.mjs` 等工具辅助确认掩膜不是椭圆保底（见采集清单 §3）。四项全过才勾 maskReviewed，并填审核人（匿名别名）与真实审核日期。

| photoId | subject□ | background□ | details□ | scale□ | maskReviewed | 审核人 | 审核日期 |
|---|---|---|---|---|---|---|---|
| flat_0 | □ | □ | □ | □ | □ | | |
| flat_90 | □ | □ | □ | □ | □ | | |
| flat_180 | □ | □ | □ | □ | □ | | |
| flat_270 | □ | □ | □ | □ | □ | | |
| top | □ | □ | □ | □ | □ | | |
| bottom | □ | □ | □ | □ | □ | | |
| explode_01 | □ | □ | □ | □ | □ | | |
| explode_02（续行） | □ | □ | □ | □ | □ | | |
| spread | □ | □ | □ | □ | □ | | |
| closed / open（续行） | □ | □ | □ | □ | □ | | |

誊填到 capture.json：`photos[].sha256`、`photos[].review`（`reviewer`、`date`、`subject`、`background`、`details`、`scale`）、`photos[].maskReviewed`。

### A3 拍摄自查（拍完当场勾）

- □ 四面平视同一距离、同一焦距，轮廓无切边
- □ 纯色哑光背景，无镜面倒影
- □ 均匀光，无单侧强光 / 闪光灯直打
- □ **每组第一张**与 1×2 砖标尺同框：标尺同平面、不被遮挡、不贴模型
- □ 白平衡一次采集内固定

### A4 尺度与底面

| 项 | 填写 | 誊填到 capture.json |
|---|---|---|
| 宽（数凸点数） | | `expectedDims.xStuds` |
| 深（数凸点数） | | `expectedDims.zStuds` |
| 高（数片数，1 块砖 = 3 片） | | `expectedDims.yPlates` |
| 尺度来源说明（一句话：标尺同框照 / 实测方式） | | `scaleReferenceNote` |
| 未拍底视的实物原因（仅当未拍底视） | | `bottomMissingReason` |

> `expectedDims` 三轴要么全填正数、要么全留空，不写半截；三轴全空仅限空表阶段，完整预检需真实三轴 + 尺度来源说明（填了尺寸就必须同时填）。

### A5 拆解与平铺流水（纸面留档；采集人不计数）

| 拆解步骤 | 本层拆下内容 | 上层参照零件已入画□ | 备注 |
|---|---|---|---|
| | | □ | |
| | | □ | |

| 平铺组 id | 本组平铺件号 | 颜色 | 备注 |
|---|---|---|---|
| | | | |
| | | | |

### A6 连接 / 机关 / 复拼观察（待核区，纸面留档）

> 当前批次真值只到 part-bom；本区观察**不写入** capture.json 的 truth，后续按 Phase 47 协议另行分层升级核验。

| 项 | 记录 |
|---|---|
| 连接点位置（哪些件如何相接） | |
| 机关（类型 / 轴 / 行程端点） | |
| 复拼验证（是否按记录重拼成功） | |

---

## 表 B · 单人盲录清点表（印 2 份：甲、乙各持一份，互不见）

**填写约定**：全程不看另一份表，不与另一清点人交流任何计数；别名用匿名代号，不写真实姓名；件号必须查 `catalog/parts.json` 核实（如 `node cli/brickkit.mjs catalog 2x4`），颜色用 LDraw 色号核对（`node cli/brickkit.mjs colors`）；同件号同色合并一行只写总数。以下「誊填到」标注电子表 `count-*.json` 的对应字段，均由**清点人本人**誊填；空白表没有任何预填来源或结论。

### B1 身份、对象与来源

| 项 | 填写 | 誊填到 count-*.json |
|---|---|---|
| 记录标识符 | | `recordId`（唯一，字母/数字/-/_） |
| 匿名别名 | | `counterAlias`（1–32 位字母/数字/_/-） |
| 对象 id | | `objectId`（与槽位 capture.json 一致） |
| 批次 id | | `batchId`（= familyId） |
| 来源 | | `source`（实物清点来源语义 `manual-count-from-physical-object`） |
| 真值等级 | | `truth.level`（= `part-bom`） |
| 复核日期 | | `truth.annotatedAt`（真实日期 YYYY-MM-DD；两份盲录同日，不早于拍摄日期、不晚于今天） |

### B2 证据引用（只引自己核对过的照片）

| photoId | sha256（64 位小写，hashes 命令打印值） |
|---|---|
| | |
| | |
| | |

誊填到 `evidence.refs[]`（每条 `{photoId, sha256}`）。

> 独立性要求：每人**至少一张对方没有引用的照片**（例如甲引 flat_0 与 spread，乙引 flat_180 与 spread_02），**不得两人只引同一张平铺照**；同一份记录内不得重复 SHA。平铺照 id 只有 `spread` 与两位数字后缀（spread_02、spread_03…）。补拍追加：由采集人登记进 capture.json 并重跑 hashes/check 后，各自决定补引哪些新照片。

### B3 逐件清点 BOM（空白）

| partNo（件号） | color（LDraw 色号） | count（数量 1–1000） | size（标称尺寸） | note（手性 / 印刷 / 缺损） |
|---|---|---|---|---|
| | | | | |
| | | | | |
| | | | | |
| | | | | |
| | | | | |

誊填到 `truth.items[]`（每行只含 `{partNo, color, count}`；同件号同色合并一行用 count。size、note 两列仅作纸面备注，不写入电子 items）。

### B4 摘要回填

| 项 | 填写 | 誊填到 |
|---|---|---|
| 证据摘要 | 由**本表持有人**对自己的电子表运行 `node tools/physical-batch.mjs digest --record out/field-round-01/dev/D01/count-a.json`（乙换成 count-b），把打印值抄入 | `evidence.digest` |

> 该命令只读取这一份表；先填完 B1/B2/B3 再运行。纸质备注不进入摘要。

### B5 分层声明（没有证据一律保持「否」）

| 项 | 勾选 | 誊填到 |
|---|---|---|
| connection 连接图证据 | □ 否（默认）　□ 是 | `layers.connection` |
| physicalBuild 实际复拼证据 | □ 否（默认）　□ 是 | `layers.physicalBuild` |

---

## 表 C · 保管人：封存与验收（每批次一张；C1 与 C2 分开保存，勿装订在同一页）

### C1 开发组槽位登记

| 槽位 | familyId | objectId | 类别 | 采集日期 | 核对日期 |
|---|---|---|---|---|---|
| D01 | | | | | |
| D02 | | | | | |
| D03 | | | | | |
| D04 | | | | | |
| D05 | | | | | |
| D06 | | | | | |
| D07 | | | | | |
| D08 | | | | | |
| D09 | | | | | |
| D10 | | | | | |
| D11 | | | | | |
| D12 | | | | | |
| D13 | | | | | |
| D14 | | | | | |
| D15 | | | | | |
| D16 | | | | | |
| D17 | | | | | |
| D18 | | | | | |
| D19 | | | | | |
| D20 | | | | | |

### C2 隔离组名额登记（另行封存：不建槽、不进开发工具、不运行一次性盲测；本表与 C1 分开保存）

隔离家族必须在分配开发槽**之前**决定并封存；本表不得与开发登记同页，避免同表泄漏隔离身份。

| 名额 | 类别 | familyId | 封存日期 | 存放位置代号 |
|---|---|---|---|---|
| 1 | | | | |
| 2 | | | | |
| 3 | | | | |
| 4 | | | | |
| 5 | | | | |
| 6 | | | | |
| 7 | | | | |
| 8 | | | | |
| 9 | | | | |
| 10 | | | | |

### C3 验收核对（每槽一行，验收时填；验收前保持空白）

| 槽位 | 双录互不见表已声明□ | 独立 SHA 引用□ | annotatedAt 同日一致□ | 全部照片 maskReviewed□ | 尺度有实物来源□ | truth 已由管理员升 part-bom□ | 单槽 check 通过□ | audit 结果（pending / invalid / admitted） |
|---|---|---|---|---|---|---|---|---|
| | □ | □ | □ | □ | □ | □ | □ | |
| | □ | □ | □ | □ | □ | □ | □ | |
| | □ | □ | □ | □ | □ | □ | □ | |

### C4 待核字段（本批次不验收，仅记录去向）

| 待核字段 | 记录位置 | 后续处理 |
|---|---|---|
| 连接图 | 表 A6 纸面留档 | 按 Phase 47 协议升级 `layers.connection` |
| 机关行程 | 表 A6 纸面留档 | 同上 |
| 复拼验证 | 表 A6 纸面留档 | `layers.physicalBuild` 需真实复拼证据 |
| 逐件位姿 | 本批次不采集 | `truth.poseVerified` 需两录逐字段一致，另行分层执行 |

### C5 批次验收结论（由管理员验收时填写，其余栏不得预填）

| 项 | 填写 |
|---|---|
| 批次审计命令与退出码（0 / 2 / 4） | |
| 开发组进度（admitted 数 / 20） | |
| 备注（分歧、invalid 槽位与处理） | |

> 隔离组状态始终未知；本表不得出现「整体验收通过」或「还原率」等结论。
