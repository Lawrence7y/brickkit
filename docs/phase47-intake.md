# Phase 47D：独立实物真值双人盲录清点与样本准入

本工具为后续**外部实物逐件验证**建立可实际填写、可机器复核的独立人工双录协议。它是只读工具：只读公开 dev 元数据与两份人工盲录，不读照片字节，不读用户照片/会话，不读正式留出或账本，不写模型、清单或真值文件。

实现：[`tools/structure-intake.mjs`](../tools/structure-intake.mjs)；空白表：[`bench/fixtures/structure-intake.template.json`](../bench/fixtures/structure-intake.template.json)；回归：[`test/phase47-intake.test.mjs`](../test/phase47-intake.test.mjs)。评分全部委托 [`tools/structure-collection.mjs`](../tools/structure-collection.mjs) 的 `scoreCollection` → [`tools/eval-structure-parts.mjs`](../tools/eval-structure-parts.mjs) 的 `evaluateStructureParts`，不复制任何 TP/FP/FN 或 precision/recall/F1 公式。

## 1. 复现命令

```bash
node --check tools/structure-intake.mjs
node --check test/phase47-intake.test.mjs

node --test test/phase47-intake.test.mjs       # 23/23
node --test test/phase46-collection.test.mjs   # Phase46 只读工作流回归 20/20

# 空表：stdout 输出，与 bench/fixtures/structure-intake.template.json 逐字段一致
node tools/structure-intake.mjs template

# 只查公开 dev 元数据：当前没有合格实物记录时必须输出空集与具体缺口
node tools/structure-intake.mjs inspect --dataset bench/fixtures/dataset.dev.v1.json

# 真实双人盲录准入（不给预测：确认真值但指标保持 null）
node tools/structure-intake.mjs audit \
  --dataset <公开 dev 清单.json> \
  --record-a <清点者A.json> --record-b <清点者B.json>

# 双录通过后，才把另行显式生成的预测 cases 与确认真值合并并委托评分
node tools/structure-intake.mjs audit \
  --dataset <公开 dev 清单.json> \
  --record-a <清点者A.json> --record-b <清点者B.json> \
  --predictions <由 structure-collection predict 生成的 cases.json> \
  [--expected-model-sha <模型字节 sha256>]

# 构造协议夹具的显式隔离；分数只验协议，不升级为独立实物
node tools/structure-intake.mjs audit \
  --dataset <constructed-fixture 清单.json> \
  --record-a <协议夹具A.json> --record-b <协议夹具B.json> \
  --predictions <显式生成的 predicted.json> --fixture
```

退出码：`0` 表示流程完成；`2` 表示用法错误、输入不可读、来源/证据闸门、双录分歧或绑定校验失败。所有错误是 `{code,msg}` 结构化 JSON，不回显本地路径。`template` 不接受参数；`inspect` 只接受 `--dataset`；`audit` 只接受 `--dataset --record-a --record-b --predictions --expected-model-sha --fixture`。

## 2. 当前公开 dev 的实际状态（实测）

命令：

```bash
node tools/eval-dataset.mjs bench/fixtures/dataset.dev.v1.json --evidence --json --strict
node tools/structure-collection.mjs inspect --dataset bench/fixtures/dataset.dev.v1.json
node tools/structure-intake.mjs inspect --dataset bench/fixtures/dataset.dev.v1.json
```

| 项 | 实测 |
|---|---|
| dev 对象 | 3；holdout 对象 0 |
| `synthetic-reference` | 2（只做几何回归） |
| `real-appearance-only` | 1（`lantern-real-gt4`） |
| `independent-evidence` | 0 |
| `perPart` | 2，均来自合成参考 |
| 掩膜复核 | 14 张打分照片中 10 张已复核、4 张未复核；`lantern-real-gt4` 为 0/4 |
| 尺度锚 | 2 个合法但来源均为合成推导；实物尺度来源 0 |
| `connection-graph` / `physical-build` | 0 / 0 |
| `realPhotoRestoration` | 0 |
| 缺口 | `truth-bom-missing` 1、`mask-review-incomplete` 1、`scale-anchor-missing` 1、`connection-truth-missing` 2、`real-photo-evidence-missing` 2 |

`structure-intake inspect` 的 `availableSamples` 必须是 `[]`，`summary.qualifiedRealSamples` 为 `0`。当前**没有**可通过双录准入的真实样本，因此不能报真实照片件级 F1，更不能报 0 分。缺的是：独立实物 BOM（件号/颜色/数量）、逐张掩膜复核、实物尺度锚、连接图、实际拼搭验证，以及两个独立匿名清点者填写的盲录。

## 3. 独立实物采集与双录步骤

按 [`docs/eval-dataset-collection-checklist.md`](eval-dataset-collection-checklist.md) 完成实物采集，再进入本工具：

1. **分组登记**：实物编 `familyId`，本次采集编唯一 dev `objectId`；留出必须整族封存，本工具不打开、不输出留出内容。
2. **拍摄**：至少 5 张外观（0/90/180/270 平视 + 顶视，能翻补底视）；逐件真值按外到内、上到下拍 `explode_01.png`…，同件号同色成组平铺再拍一张；登记 `id/file/kind/azimuth/elevation/roll/poseSource/role/sha256`，本工具只按公开清单登记的 `photoId + sha256` 对账，不读图片字节。
3. **尺度**：每组第一张同框放 1×2 砖或同平面标尺，写合法 `expectedDims` 与已完成的实物 `scaleReferenceNote`；合成推导、`待测`、未注明一律不通过。
4. **掩膜复核**：逐张查主体框、背景、细件、标尺四项，全过才写 `maskReviewed:true`；`lantern-real-gt4` 当前 4 张全为 `false`，不能为了好看改写。
5. **独立 BOM**：查 `catalog/parts.json` 与 `node cli/brickkit.mjs colors`，逐件记 `partNo/color/count`（重复件只用 `count` 合并），把清单 `truth.level` 升到 `part-bom`，`truth.source` 写显式正向来源（如 `manual-count-from-physical-object` / `实物清点`）。模型导出、重建、渲染、外观、`unverified`、`未经实物清点` 都不升级。
6. **两名匿名清点者独立盲录**：`schema` 必须逐字为 `brickkit-structure-intake/1`，缺失或错版直接拒绝；分别复制空白表；`recordId`、`counterAlias`、`evidence.refs`/`digest` 必须各自独立且不得互看；`recordId/counterAlias/objectId/batchId` 只允许安全标识符，路径、盘符、冒号、`..` 等拒绝且不回显；同一 `objectId` 与 `batchId`（= `familyId`），`source`/`truth.level` 与清单逐字一致，`annotatedAt` 为同一 YYYY-MM-DD 复核日期；`items[]` 逐件/逐色清点。
7. **证据摘要**：只引用公开清单登记过的 `photoId + sha256`，用 `computeEvidenceDigest({objectId,batchId,refs})` 计算；两份记录必须各含至少一条对方没有的 `photoId`。摘要只绑定记录内部引用，不证明外部真实性。
8. **分层声明**：`layers.connection/physicalBuild` 和 `truth.poseVerified/poseEvidence` 只有真的有连接图、实际拼搭、独立人工位姿证据时才写 `true`；位姿还需 `physical-build` 等级与逐件位姿。
9. **审计**：运行 `audit`。只有公开证据闸门通过、双录逐件/颜色多重集与分层声明完全一致，才输出 `confirmedTruth`；此时不给 `--predictions` 则指标保持 `null`。
10. **单独生成预测再评分**：另行用 `node tools/structure-collection.mjs predict ...` 生成预测 cases；`audit --predictions` 只把原 `prediction` 与 `_binding` 原样合并到确认真值上，并委托 `scoreCollection`。预测不能构造真值、不能消除分歧，也不能携带已填真值。
11. **分层升级**：连接走 `eval-gt`；拼搭/位姿按清单 §4.2/§4.3 真做以后升级，模型 replay 的 pose 不是实物证据。

## 4. 空白表字段（无预写真值）

| 字段 | 用途与约束 |
|---|---|
| `record.schema` | 必须逐字为 `brickkit-structure-intake/1`；缺失/错版拒绝 |
| `recordId` | 每份盲录唯一的安全标识符；两份相同即身份复用；路径/分隔符拒绝且不回显 |
| `counterAlias` | 匿名别名 `^[A-Za-z0-9_-]{1,32}$`；两份必须不同，不写真实姓名或路径 |
| `objectId` / `batchId` | 同一公开 dev 对象；`batchId` 必须等于清单 `familyId`；留出拒绝 |
| `source` | 与公开清单 `truth.source` 逐字一致；模型/重建/渲染语义拒绝 |
| `evidence.refs[]` | 公开清单已有的安全 `photoId` + 64 位小写 `sha256`；最多 50 条；同记录内重复 SHA（换名/重复）拒绝 |
| `evidence.digest` | 由 `computeEvidenceDigest` 确定性重算；错配拒绝；两录必须各自有对方没有的 photoId **和独立 SHA-256 字节集** |
| `truth.level` / `annotatedAt` | 与清单等级一致、同一真实复核日期 |
| `truth.items[]` | `{partNo, color, count, pose?}`，最多 500 行/1000 实例，count 为 1..1000 整数，同键只一行；`count>1` 不能带 pose，同键多 pose 不支持并失败关闭 |
| `truth.poseVerified` / `poseEvidence` | 默认 false/null；只有物理拼搭与独立人工位姿证据成立时才声明 |
| `layers` | `connection` / `physicalBuild` 显式布尔值；无证据保持 false |

## 5. 准入、分歧与安全边界

`audit` 输出 `admission`、`eligibility`、`channels`、`blind`、`consensus`、`gaps`、`confirmedTruth`、`prediction`、`scoring`、`metrics`：

- **来源闸门**：真实模式只接受 `real-photo`/`real-manual` 且既有证据报告为 `independent-evidence`；夹具必须显式 `--fixture` 且只标 `constructed-fixture`，`realEvidence:false`；合成、外观、模型导出一律不升级。
- **掩膜/尺度闸门**：打分照片掩膜必须全部复核；尺度必须合法且有实物来源（同框标尺或人工实测），合成推导不算。
- **双录一致性**：对象/批次/来源/等级/日期/分层逐字段对账；逐件颜色多重集按 `partNo+color` 计数逐一消费；任何差异写入 `consensus.disagreements`，`confirmedTruth` 不生成，预测不参与消除分歧。
- **身份与证据独立性**：同 `recordId`、同 `counterAlias`、同证据摘要、证据引用集合完全重合都拒绝；两份必须各自至少有一个对方没有的 `photoId` 和一个对方没有的 SHA-256。仅换 photoId、重排、重复相同字节不产生独立性；同记录内重复 SHA 拒绝。摘要自洽不等于外部真实性。
- **逐件位姿**：`poseVerified=true` 时两份都必须声明、都有每一件合法 `pose`（`at/rot/up`，可选 `snot`），逐字段对账并写入 `confirmedTruth.items[].pose`；任一侧缺失、分歧、非法、`count>1` 带 pose、同键多 pose 或未声明却带 pose 都拒绝。分层资格按 A/B 双方与公开清单证据共同判定，不能只看 A；模型预测仍不支持 pose，遇到 pose 声明即拒绝评分。
- **绑定不可变**：合并前后对 `_binding` 与 `prediction` 分别算摘要并核对；原 `predictionDigest` 由 `scoreCollection` 继续校验。改 objectId、SHA、候选、count、颜色、件号或删绑定都在评分前失败关闭。
- **无真值不报 0 分**：未准入/空 `items`/无预测的 `metrics` 都是 `{partNo:null,partNoColor:null,pose:null}`，`scoring:null`；不输出任何 scoredCases。
- **限额与泄漏**：行/实例/计数/证据引用均在展开前限额；输出只含对象 id、匿名别名、计数、摘要和缺口 code，不含照片路径、原始上下文、像素、时间戳或本地路径；正式留出只以 `holdoutObjectsExcluded` 计数出现。
- **证据等级**：连接、拼搭、位姿只在各自分层证据成立时列为 `eligibility.true`；本工具不以哈希、模型 validate 通过、外观相似或夹具分数替代独立实物确认。

## 6. 验证覆盖

`test/phase47-intake.test.mjs` 23 项覆盖：空白模板与只读、公开 dev 空集与缺口、双录正例（无/有预测）、委托评分逐字段一致、重复行、非整数/非法件号/色号/超限、身份复用、证据摘要与引用独立性、串对象/批次、双录逐件/等级/位姿分歧、夹具默认拒绝、来源绕过、弱掩膜与合成尺度、分层资格、绑定篡改与预测真值污染、留出拒绝与路径泄漏、CLI 参数边界、纯函数不改输入、Phase46 预测绑定不受影响；复核补正另含 A/B 交换、有效位姿保留、位姿分歧/缺失/非法/重复件负例、同一字节换名/重复/重排不独立、真正独立 SHA 正例、schema 错版/缺失、路径类不安全元数据拒绝。

```bash
node --test test/phase47-intake.test.mjs    # 23/23 pass
node --test test/phase46-collection.test.mjs # 20/20 pass
```

## 7. 剩余缺口

当前公开 dev 没有合格独立实物记录，可用真实样本数量为 **0**；必须按 §3 完成实物 BOM、掩膜复核、实物尺度、连接/拼搭/位姿证据并由两名匿名清点者独立完成盲录后，才可能产生第一份可评分的真值。本工具不生成、不猜、不借用模型或夹具填补任何缺口。
