# Phase 49 现场采集与封存操作指南

面向**第一次参加实物评测集采集**的团队。本文只讲「按什么顺序做、每步交给谁、缺了怎么办」；字段细节与拍摄依据见 §10 的链接。配套的打印用空白表格见[现场空白记录表](phase49-field-sheet.md)。

所有命令都在**仓库根目录**执行。文中示例路径统一用 `out/field-round-01`（生成采集包用）和 `out/field-round-01/dev/D01`（单槽操作）：现场每轮换一个**不存在的新目录名**，只使用 `dev` 槽，不要照抄示例值当真实答案。

## 1. 现状：为什么必须现场采集

- 公开开发清单 [`bench/fixtures/dataset.dev.v1.json`](../bench/fixtures/dataset.dev.v1.json) 现有 3 个对象：2 个合成参考 + 1 个实拍仅外观（`lantern-real-gt4`，无 BOM、掩膜未逐张审核、无实物尺度锚），**均无独立实物逐件真值**（见[发布评估 §4](照片还原能力与发布评估-20261218.md)）。
- **空采集包、合成夹具、程序校验通过都不等于已采集。** 只有真实实物 + 双人独立清点 + 逐张人工审核的照片才算采集完成。
- 首批目标 20 套开发 + 10 套隔离是**建议配额与计划数**，不是已完成数量；完成多少报多少。

## 2. 角色与分工

| 角色 | 职责 | 禁止 |
|---|---|---|
| 管理员 | 生成空包、双录一致后手工升级 truth、运行批次审计、宣布槽位准入 | 不代清点人填表、不提前改 truth |
| 采集人 | 选实物、拍摄、拆解、平铺、登记 `capture.json` | 不参与清点、不看两份清点表内容 |
| 清点人 甲/乙 | 互不见表，各自独立清点并各填一份盲录 | 不看对方表、不交流任何计数 |
| 保管人 | 登记名额、分开封存隔离族、核对纸面完整性 | 不用开发工具读取隔离组 |

一人可兼多职，只有两条硬约束：**两名清点人必须是互不商量的两个人**；清点表在双录完成前互不可见。

## 3. 类别、配额与槽位

| 类别 id | 名称 | 开发 | 隔离 |
|---|---|---:|---:|
| `stack` | 简单堆叠与对称结构 | 4 | 2 |
| `building` | 房屋与建筑 | 3 | 2 |
| `vehicle` | 汽车与飞机 | 4 | 2 |
| `figure` | 动物与人物 | 3 | 1 |
| `snot` | 侧装结构（SNOT）与机甲 | 3 | 2 |
| `mechanism` | 复杂可动机构 | 3 | 1 |
| **合计** | | **20** | **10** |

开发组占 `dev/D01`–`dev/D20`，按上表顺序连续分配：stack D01–D04、building D05–D07、vehicle D08–D11、figure D12–D14、snot D15–D17、mechanism D18–D20，与[计划文件](../bench/fixtures/physical-plan.v1.json)一致。隔离组 10 个名额**不建槽、不建目录**，只登记名额并另行封存（§8）。

## 4. 生成采集包与文件位置

管理员在仓库根执行（目标必须是不存在的新目录且**父目录已存在**；示例目录名每轮换新）：

```bash
node tools/physical-kit.mjs init --out out/field-round-01
```

产出结构：

```
out/field-round-01/
  plan.json              # 与仓库计划文件逐字一致
  README.md              # 包内简短说明
  dev/D01/ … dev/D20/    # 每槽：空 photos/、capture.json、count-a.json、count-b.json
```

- `capture.json`：本槽采集草稿，**电子记录**，预检和审计读它。照片文件放进槽内 `photos/`，`file` 字段填相对槽目录的文件名（PNG/JPEG），如 `photos/flat_0.jpg`。
- `count-a.json` / `count-b.json`：两份**空白**盲录表（电子），不含任何预写答案；由两名清点人各自填写。
- 纸面记录表（见配套空白表）是现场辅助留痕，**不会**被工具读取；纸面内容要进入电子记录时，由对应角色手工誊填。
- 四件工具对已有记录**只读不写回**：`hashes` 和 `digest` 只**打印**结果供人工回填，不修改文件；CLI 输出脱敏，不打印原图、原始 BOM、姓名或计数答案。

## 5. 操作顺序

### 第 1 步 选同族

- 给实物定 `familyId`（外形族-序号，如 `crane-01`）。同一实物的换色、重拍、拆解、补拍**共用同一个 familyId**。
- 配额按家族计：同族的多次采集只占一个类别名额。**换文件名或重新拍照不会把同一实物变成新家族**——照片字节重复会被预检拒绝，跨槽重复对象会被审计诊断并排除冲突双方。

### 第 2 步 先定隔离，再分开发

- 在分配任何开发槽**之前**，先决定哪些家族整族隔离封存：隔离族记入保管人的**隔离登记表**（与开发槽登记**分开保存、分开装订**，避免同页泄漏隔离身份）。
- 剩余家族再按类别分配开发槽。划分**按家族整族**：一个 familyId 要么整族进开发，要么整族隔离；不得按照片或轮次拆分。
- 隔离族自封存起对开发组不可见；Phase 49 **不运行一次性盲测**。

### 第 3 步 选槽与登记

- 按实物类别选一个空槽（如 vehicle 选 D08–D11 之一）。一槽 = 一次采集轮次。
- 在 `capture.json` 顶部登记：全局唯一 `objectId`（familyId-轮次，如 `crane-01-r1`）、`familyId`、`capturedAt`（真实采集日期；真实历日且不晚于今天，**当天拍摄当天登记可用**）。
- `D01` 等槽号只是工作槽位，**不得**当作 `objectId` / `familyId` 填写。类别不符就换槽，不改计划。

### 第 4 步 拍摄：尺度与机位

| 登记 id | 机位 | kind / role |
|---|---|---|
| `flat_0` / `flat_90` / `flat_180` / `flat_270` | 四面平视（0°=正面，90°=右侧，180°=背面，270°=左侧） | exterior / appearance |
| `top` | 顶视 | exterior / appearance |
| `bottom` | 底视（翻面拍） | bottom / appearance |
| `explode_01`、`explode_02`… | 逐层拆解 | detail / exploded |
| `spread` | 同件号同色平铺 | detail / exploded |
| `closed` / `open` | 机关闭合 / 全开（仅 mechanism 类槽位预设，每机关各至少 1 张） | detail / detail |

硬性要求：

- **每组第一张与 1×2 砖标尺同框**：标尺与模型同一平面、不被遮挡、不贴在模型上。其余照片不要求每张都看得见标尺。
- 四面平视**同一距离、同一焦距**；模型完整轮廓不切边；纯色哑光背景；均匀光；一次采集内白平衡固定。
- 每张照片**实测**方位角、俯角、滚转并填 `poseSource: "measured"`（缺省、inferred、assumed 都不算实测，预检拒绝）。实测值按[拍摄规范](拍摄规范.md)的容差核验：四面方位角 ±20°、平视俯角 −10..15°、顶视 70..90°、底视 −90..−70°；**roll 只要求实测且物理合理，无 ±15° 硬限制**——竖构图滚转 90/180/270 都可能合法，一律按实测值记录，不以文件名猜机位。
- 无法翻面拍底视：删除 `bottom` 行，并在 `bottomMissingReason` 填实物原因（不写「待拍」）。
- 可按需追加拆解照或证据照，各占一行、各算独立 SHA。

### 第 5 步 拆解

- **从外到内、从上到下**，每拆一层拍一张 `explode_NN`。
- 上一层至少留一件零件作为空间参照入画，否则无法判断本层原来装在哪。

### 第 6 步 平铺

- 拆到单件层后，把**同件号同色**的零件成组平铺，每组拍一张 `spread`（可分多张，id 加序号）。
- 平铺照是清点人点数的依据；**采集人自己不计数**，点数只发生在第 8 步。

### 第 7 步 回填照片记录并预检

1. 照片复制进对应槽的 `photos/`，在 `capture.json` 的 `photos[]` 里逐张登记（预置行已含 `id`/`kind`/`role`，补齐其余字段）：
   - `file`：如 `"photos/flat_0.jpg"`（相对槽目录）。
   - `azimuth` / `elevation` / `roll`：实测数值；`poseSource`：`"measured"`。
   - `sha256`：先运行 `hashes`（见下），把打印出的 64 位小写摘要**人工回填**；每张独立，不得复用。
2. **掩膜实际检查**（不只勾选）：用 `node tools/probe-photo-mask.mjs out/field-round-01/dev/D01 out/field-round-01/dev/D01/capture.json` 确认掩膜不是 `ellipse-fallback` 椭圆保底；主体框候选可用 `node tools/photo-subject-propose.mjs` 生成、`node tools/photo-subject-preview.mjs` 叠框核对。然后逐张目视核对四项并填 `review`：
   - `subject` 主体框完整不切边；`background` 背景未混入（桌布/阴影/标尺）；`details` 细件未被吞；`scale` 标尺未混入主体掩膜、未挡住零件。
   - `review.reviewer` 填匿名别名（1–32 位字母/数字/_/-），`review.date` 填真实复核日期。四项全 `true` 才写 `maskReviewed: true`；任一不过保持 `false` 并补拍。
3. 尺度登记：`expectedDims` 填 `{xStuds, zStuds, yPlates}` 三轴实测值（宽/深数凸点数，高数片数，1 块砖 = 3 片）。三轴**要么全填正数、要么全留 null**，不写半截；三轴全 null 只允许出现在**空表阶段**，完整预检要求真实三轴实测 + 实物尺度来源。同时填 `scaleReferenceNote` 一句话实测来源说明（如「各组首张 1×2 砖标尺同框照」）；合成推导、待测、未注明一律不算。
4. 单槽预检：

```bash
node tools/physical-capture.mjs hashes --slot out/field-round-01/dev/D01
node tools/physical-capture.mjs check --slot out/field-round-01/dev/D01
```

预检通过后才进入清点；不通过按 §6 处理后重跑。**清点前 `truth` 保持 `{"level":"none","source":""}`**——这是空表阶段的合法状态，预检不会因此自动抬级。

### 第 8 步 双人独立真值计数与两份 count、digest

清点人甲、乙各领一份空白 `count-a.json` / `count-b.json`（纸面用[空白记录表](phase49-field-sheet.md)表 B，**印两份**）。空白表没有任何预填来源或结论，以下字段全部由**清点人本人**填写，JSON 层级如下：

| 字段（层级） | 填什么 |
|---|---|
| `recordId` | 本人唯一的记录标识符（字母/数字/-/_） |
| `counterAlias` | 匿名别名，不写真实姓名 |
| `objectId` | 与该槽 `capture.json` 一致 |
| `batchId` | **= familyId** |
| `source` | `manual-count-from-physical-object`（实物清点来源语义） |
| `truth.level` | `part-bom` |
| `truth.annotatedAt` | 两份盲录**同一个真实复核日期**（YYYY-MM-DD） |
| `truth.items[]` | 逐件/逐色清点：每行 `{partNo, color, count}`；同件号同色合并一行用 `count`。`size`/`note` 只是纸面备注列，**不写入电子 items** |
| `evidence.refs[]` | 自己核对过的照片 `{photoId, sha256}` |
| `evidence.digest` | 最后回填（见下） |

- 件号必须查 [`catalog/parts.json`](../catalog/parts.json)（如 `node cli/brickkit.mjs catalog 2x4`，按尺寸或关键词查），颜色用 `node cli/brickkit.mjs colors` 核对。
- **证据照片分发**：每人只引用自己实际核对过的照片，且**每人至少有一张对方没有引用的照片**（例如甲引 `flat_0` 与 `spread`，乙引 `flat_180` 与 `spread_02`）；**不得两人只引同一张平铺照**。同一份记录内不得重复 SHA。平铺照 id 只有 `spread` 与两位数字后缀的 `spread_02`、`spread_03`…（不支持 `spread_1` 这种一位后缀）。
- **追加照片**：清点中需要补拍时，由采集人登记进 `capture.json`、重跑 `hashes` 与 `check`，两名清点人再各自决定补引哪些新照片（仍保持各自独立）。
- 各自填完身份、items 与 refs 后，对**自己的表**运行 `digest` 打印摘要，人工回填 `evidence.digest`（命令不读取另一份表）：

```bash
node tools/physical-batch.mjs digest --record out/field-round-01/dev/D01/count-a.json
node tools/physical-batch.mjs digest --record out/field-round-01/dev/D01/count-b.json
```

- 双录完成且一致后，由**管理员**把该槽 `capture.json` 的 `truth` 手工改为 `{"level":"part-bom","source":"manual-count-from-physical-object"}`，再对该槽重跑一次 `check` 复核——预检接受「清点前 none」与「清点后 part-bom」两种状态，但两个阶段都**不会自动升真值**；`part-bom` 必须配逐字的 `manual-count-from-physical-object` 来源。禁止把一人的计数抄给另一人。
- 当前批次真值到 **part-bom 为止**。连接图、拼搭复验、逐件位姿等更高层级按 [Phase 47 协议](phase47-intake.md)另行分层升级；现场只把观察记在纸面待核区（空白记录表 A6/C4）。

### 第 9 步 管理员核对验收

```bash
node tools/physical-batch.mjs audit --root out/field-round-01
```

- 审计按仓库固定计划对账，每个槽必须经真实单槽预检、双录一致、对象绑定正确才计入准入；槽位状态分 `pending`（待采集/未齐）、`invalid`（缺口或冲突）、`admitted`（准入）。
- 审计之外按表 C 纸面核对：双录互不见表声明、独立 SHA、`truth.annotatedAt` 同日、全部照片 `maskReviewed`、尺度有实物来源、`truth` 已由管理员升到 part-bom。
- 退出码：`0` = 20 套开发全部准入（开发组就绪）；`4` = 仍有待采集/未齐（**不是失败**，继续采）；`2` = 输入错误、冲突或文件缺失/篡改（按缺口修正后重跑）。所有 CLI `--help` 退出 0。
- 输出只报各槽进度与下一步，不打印 BOM、姓名、照片或计数答案。
- **20 套合格只表示开发组就绪；隔离组状态始终未知。** 本批次不宣称整体验收、还原率或盲测结果。

## 6. 缺项处理

| 情形 | 处理 |
|---|---|
| 无法翻面拍底视 | 删 `bottom` 行 + 填 `bottomMissingReason`（写实物原因） |
| 照片切边 / 背景杂 / 标尺未同框 | 整张重拍；不修图、不改 id、不伪造角度 |
| `sha256` 未填 | 重跑 `hashes` 打印后人工回填；同字节换名会被预检拒绝 |
| `sha256` / `evidence.digest` 与登记不匹配 | **先核对原件与登记**（文件是否被动过、回填是否抄错）；原图确有变更时，重拍或重做受影响的审核、证据引用与盲录，再回填新值；**禁止直接改写哈希/摘要去掩盖文件变化** |
| `evidence.digest` 未填 | 清点人填完身份/items/refs 后运行 `digest` 打印并回填 |
| 机位角度没实测 / poseSource 不对 | 实测补填并写 `measured`；预检不接受缺省或推断值 |
| 掩膜某项不过 | 保持 `false`，补拍或重框后由审核人重新记 `review` |
| 两份清点不一致 | 审计报分歧；两人**各自**复核实物、改各自的表（仍互不见），不得一人代改两份 |
| 跨槽重复对象 / 相同照片字节 | 审计诊断并排除冲突双方；同族重拍换名、重拍都不算新家族 |
| 槽位类别与实物不符 | 换槽，不改计划 |
| 隔离名额多出或不足 | 只在保管人隔离登记表记录，不进 D 槽、不建目录 |

## 7. 日期与掩膜审核证据的意义

- `capturedAt`：本槽真实采集日期（真实历日且不晚于今天，当天拍摄当天登记可用）。
- `review.reviewer` + `review.date`：**谁在哪天**对哪张照片核对过四项——这是「该照片可参与打分」的人工证据链。`review.date` 不早于 `capturedAt`（复核不早于拍摄）、不晚于今天；两份盲录的 `truth.annotatedAt` 同为不早于拍摄、不晚于今天的真实历日。没有审核记录，`maskReviewed: true` 无效，预检按未审核拒绝。
- `truth.annotatedAt`：两份盲录共同的真实复核日期（同一 YYYY-MM-DD），是双录对账字段之一。
- 封存日期：隔离族封存起点，此后该族对开发组不可见。
- 所有日期写实历日；占位、空串、未来日期按不合规处理。**不许为通过而回填或改写历史日期。**

## 8. 隔离组（10 套）封存要点

- 隔离组只有类别名额与封存操作说明：**不生成**真实 holdout 记录、不建照片目录、不进 D 槽。
- 在分配开发槽**之前**决定隔离家族；整族封存：familyId + 名额类别 + 封存日期 + 存放位置代号，记入保管人**隔离登记表**，与开发槽登记分开保存。
- 不使用开发工具读取隔离组；**不运行一次性盲测**（一次性留出评测协议见[holdout-run-protocol](holdout-run-protocol.md)，不属于本批次）。
- 解封与评测另行执行，不在本指南范围。

## 9. 命令速查

| 命令 | 用途 | 备注 |
|---|---|---|
| `node tools/physical-kit.mjs init --out out/field-round-01` | 生成空采集包 | 目标必须是不存在的新目录，每轮换名，且**父目录必须已存在**（如仓库根下已有 out/；没有先建目录） |
| `node tools/physical-capture.mjs hashes --slot out/field-round-01/dev/D01` | 打印每张照片 SHA-256 | 供人工回填，不写回文件 |
| `node tools/physical-capture.mjs check --slot out/field-round-01/dev/D01` | 单槽预检 | 产出单对象记录供批次审计 |
| `node tools/structure-intake.mjs template` | 打印空白盲录表 | 包内 `count-*.json` 即其产物 |
| `node tools/physical-batch.mjs digest --record out/field-round-01/dev/D01/count-a.json` | 打印单表证据摘要 | 供人工回填 `evidence.digest`，不读取另一份表 |
| `node tools/physical-batch.mjs audit --root out/field-round-01` | 批次验收 | 只读，不写回任何记录 |

以上路径均为示例：现场替换为自己的轮次目录与槽号，只使用 `dev` 槽。

## 10. 相关文档

- [现场空白记录表](phase49-field-sheet.md)：打印分发用，含采集人 / 盲录（印两份）/ 保管人三段。
- [评测数据人工采集清单](eval-dataset-collection-checklist.md)：光照、背景、机位、真值等级、掩膜检查工具的完整依据。
- [Phase 47 双人盲录与准入协议](phase47-intake.md)：盲录字段、分歧处理、分层升级。
- [发布评估 §4](照片还原能力与发布评估-20261218.md)：现有公开样本缺什么。
- [拍摄规范](拍摄规范.md)：方位角/俯角定义与容差。
- [一次性留出评测协议](holdout-run-protocol.md)：隔离组解封后才适用。
