# Phase 45 验收说明：只读结构复核与件级评测

> 本页是开发者复现与结果口径入口。算法与策略细节见 [phase44-verification.md](phase44-verification.md)；`review-structure` 命令契约见 [review-structure.md](review-structure.md)；件级真值评测与数据缺口见 [phase45-physical-evaluation.md](phase45-physical-evaluation.md)。
>
> **证据口径**：下面的计数来自仓库内可复跑命令的原始输出，覆盖初版实测、修正后实测与后续仅改报告文字/测试断言的复跑。专项计数与全量测试计数不可重复相加。

## 1. 使用入口与限制

**`review-structure` 是本地只读复核命令**，不确认零件身份、不写回模型/照片/锁、无 `--apply`，输出仅供人工复核的草稿：

```bash
node cli/brickkit.mjs review-structure <model.brick.json> --photos <photos.json> --dir <照片根目录> \
  [--max-trials N] [--mode auto|add|remove|rebuild] [--part-numbers 3005,3004] [--pretty]
```

- `--max-trials` 为结构试换预算（整数 `0..100`，默认 `24`；`0` 直接弃权）；`--mode` 限定求解范围；`--part-numbers` 显式限定新增件号域，报告披露是限定还是自动域。参数契约、协议字段与失败关闭清单见 [review-structure.md](review-structure.md) §1–§4。
- **失败关闭**：参数非法（未知旗标、非整数预算、非法 mode、件号格式错误、`--apply` 等）在读取模型前以用法错误退出码 `2` 结束，不产出 `ranking`；输入校验、阶段错误或组件不可用返回 `ok:false` 与 `{code,msg}` 错误列表，也不生成唯一建议。流程完成时（弃权、空候选也算完成）退出码为 `0`；阶段失败/截断/排名畸形/多解并列/预算为零时 `decision` 为 `insufficient`/`ambiguous`/`keep`、`bestId:null`，`applied:0`、`identityAccepted:false`，输入字节不变、无绝对路径或缓冲泄漏。`review-candidate` 要求榜首支持≥2、回退 0、净增益>0 且无截断，不等于身份确认。
- **限制**：候选是可回放方案而非推荐动作，回放合法不等于事实成立。所有基准证据是合成 LDraw 精细三角面在固定取景框的正交投影，不是实拍、不是盲测；颜色不由照片恢复，也不参与结构匹配；连接图、实物拼搭与身份确认均不在本命令能力内。件级评测的独立工具与人工真值分层见 [phase45-physical-evaluation.md](phase45-physical-evaluation.md)。

## 2. 可复跑命令

```bash
# 语法检查（相关生产/测试/工具文件）
node --check src/core/photos/structure-evidence.js
node --check src/core/photos/fine-projection-equivalence.js
node --check src/core/repair/structure-search.js
node --check src/core/repair/structure-search-candidates.js
node --check src/core/repair/review-structure.js
node --check cli/brickkit.mjs
node --check tools/bench-structure-review.mjs
node --check tools/eval-structure-parts.mjs

# Phase 45 专项测试（5 个文件，共 81 项）
node --test --test-concurrency=2 test/phase45-*.test.mjs
# 其中基准 quick 用例单独复跑：
node --test test/phase45-structure-bench.test.mjs

# 合成 13 场景真实 CLI 基准（quick 为 9 场景子集，full 为 13 场景）
node tools/bench-structure-review.mjs quick
node tools/bench-structure-review.mjs full

# 件级评测（工具与协议）
node --test test/phase45-eval.test.mjs
node tools/eval-structure-parts.mjs --template
node tools/eval-dataset.mjs bench/fixtures/dataset.dev.v1.json --evidence --json --strict

# 构建 / 全量 / e2e（全量验收执行方式；SLOW_TESTS 仅命令级设置）
npm run build
BRICKKIT_SLOW_TESTS=1 npm test
npm run test:e2e
```

`bench-structure-review.mjs` 每场景用独立系统临时目录写夹具并在 `finally` 清理，不写仓库源树。81 项专项测试已包含在全量的 5063 项中，不要把它与全量数相加。

## 3. 验证版本口径

- **全量验收版本**：HEAD `37a982e9…` 只是当次验收记录的基础提交；当时工作区含尚未提交的 Phase 45 更改，测试是在该工作区状态下执行的，并非从基础提交构建的干净树。Node v22.22.2。三项命令各执行一次、退出码均 0：`npm run build`；`BRICKKIT_SLOW_TESTS=1 npm test` 为 **5063/5063 通过、0 失败、0 跳过**（5063 = 上轮 4982 + Phase 45 的 81）；`npm run test:e2e` 为 **143/143**。运行前后 1010 个关键文件哈希、git 状态与 `dist/viewer.html` 字节均一致，两个慢测试在命令级开关下确实执行并通过。
- **后续仅文案/测试断言复跑**：之后只调整了基准报告的两条 `limitations` 与顶层 `disclaimer` 展示文字，并在 quick 用例中追加文本断言（无 `<path>` 占位、保留合成/非实拍/不确认身份等关键限制）；未改数据生成、场景、计数、阈值或生产模块。语法检查通过，`test/phase45-structure-bench.test.mjs` 2/2 通过；full 重跑的原始 JSON 与修正后实测逐字段一致，场景与计数完全相同，差异只在报告展示文字（`limitations[1]`、`limitations[4]` 与 `disclaimer`）。这不是另一轮全量验收，本页计数不重复相加。

## 4. 13 场景：初版 → 修正后关键差异

判定列中 `rc` = `review-candidate`。修正后的两次实测计数一致，表中合并为“修正后”。

| 场景 | 初版 | 修正后 | 剩余限制 |
|---|---|---|---|
| `extraPartRemove` | 阶段 `rc` 且榜首即真值，但顶层被误判截断降为 `ambiguous` | 1 候选（S01 remove `x`）rank1、`review-candidate`、唯一命中真值 | 限定模式 `--mode remove`；其 auto 臂不唯一 |
| `missingPartAdd` | 同上：阶段 `rc`、顶层 `ambiguous` | 24 候选，S01 add `3004@[6,1,0]` rank1、唯一；`--mode add --part-numbers 3004` | 显式件号域；颜色估错 1 vs 4，颜色不参与匹配 |
| `extraPartAuto` | 23 候选、真值 S23 rank1、`ambiguous`，真实截断 | 23 候选、真值仍 S23 rank1、`ambiguous`；形态与枚举探针变化 | 自动域有界 24/4714（`omittedByScope:4690`）+ 枚举/试算截断，rank1 ≠ 成功 |
| `missingPartAuto` | 24 候选、真值 S08 rank1、`ambiguous` | 24 候选、真值 S04 rank1、`ambiguous` | 同上真实截断；颜色差 1 |
| `smallBudgetTruncated` | 2 候选、S01 rank1、`ambiguous` | 判定不变；rank2 候选内容随选取改变 | 枚举 cap 16、试算 2/2、14 未试算，真实截断 |
| `rebuildOneToTwo` | 真值不在候选、`keep` | 真值 S05 进入候选但仅 rank4（support2/regress1）、`insufficient` | 左视角取景裁切导致回退（见第 6 节）；端到端未恢复 |
| `rebuildTwoToOne` | 真值不在候选、`ambiguous` | 真值 S12 rank1、support3/reg0，但 `ambiguous` | 真实求解/排名截断，rank1 ≠ 唯一 |
| `rebuildTwoToTwo` | 真值不在候选、`ambiguous` | 真值 S03 rank1、support3/reg0，但 `ambiguous` | 同上 |
| `correctBaseline` | 0 候选、`insufficient`，但被误置全局截断 | 0 候选、`insufficient`、`no-structure-evidence`、全局截断 false | 负对照正确：零候选、零误报、未试算 |
| `lockedTarget` | 0 候选，但被误置全局截断 | 0 候选、`no-feasible-candidates`，无候选触碰锁定件 | 真实锁保护，非截断 |
| `singleView` | 0 候选，但被误置全局截断 | 0 候选、`insufficient`；独立视角组 = 1 | 证据不足即弃权 |
| `duplicateDirection` | 0 候选，但被误置全局截断 | 0 候选、`insufficient`；同向不同 SHA、掩膜与前景几何全等 | 不算独立视角 |
| `zeroBudget` | 0 候选、`insufficient` | 不变：`zero-budget`、证据阶段未运行 | 零预算直接弃权 |

- **独立回放**：初版 141/141 通过、`replayFailed:0`；修正后 **139/139** 通过、`replayFailed:0`。8 条完整真值行（件号+世界几何+归一化位姿+接口，颜色仅披露）在修正后全部 `truthMatch:true`。候选数从 141 降到 139 源于重拼选取改变，不是回放失败。
- **结构命中与唯一**：真值候选场景 5 → **8**；真值 rank1 场景 5 → **7**（另 `rebuildOneToTwo` 为 rank4）；唯一建议 **0 → 2**（均命中真值，误推荐 0）。判定分布初版 `{ambiguous:7, insufficient:5, keep:1}` → 修正后 `{ambiguous:5, insufficient:6, review-candidate:2}`。
- **截断**：初版全局截断 12 个，其中 6 个是“阶段截断计数全 0 却全局为真”的假信号；修正后全局截断 **6 个且全部有真实阶段信号**，`falseGlobalSuspect:[]`、`global-truncated-without-stage-truncation:0`、`ranking-unique-demoted-after-stage:0`。

## 5. 唯一、自动与重拼的结论口径

- **两条唯一都来自限定模式**：`extraPartRemove` 依赖 `--mode remove`，`missingPartAdd` 依赖 `--mode add --part-numbers 3004`，后者颜色估计值 1 与隐藏真值 4 不符（`colorMismatchCount:1`）。二者匹配完整位姿与接口、独立回放严格合法，但既非自动成功，也非身份确认。
- **自动臂唯一 0/3**：三个自动样本中只有 `extraPartAuto`、`missingPartAuto` 两个错件样本触发真实截断（有界件号域、枚举/姿态/试算截断），真值虽均 rank1，仍 `ambiguous/bestId:null`；`correctBaseline` 零候选、未试算（`evaluated:0`、`no-structure-evidence`），不计截断。不得把 rank1、exit 0 或“自动”写成成功。
- **三种重拼候选齐备但均无唯一**：重拼召回修正使三个 rebuild 真值候选 3/3 进入候选并完成完整位姿/接口真值核对与严格回放；`rebuildTwoToOne`/`rebuildTwoToTwo` 真值 rank1 仍因真实截断 `ambiguous`，`rebuildOneToTwo` 真值 rank4/`insufficient`。端到端唯一恢复 **0/3**，误推荐 0。
- **负对照**：`lockedTarget`、`correctBaseline`、`singleView`、`duplicateDirection`、`zeroBudget` 均零候选、零唯一、零写回；`duplicateDirection` 的对照是背景像素变化 37476、照片 SHA 不同、掩膜字节全等，不是实拍重复图。

## 6. 截断真实原因与两个独立视角诊断

**真实截断的原因**：自动臂中只有 `extraPartAuto`、`missingPartAuto` 两个错件样本触发真实截断——有界件号域 24/4714（`omittedByScope:4690`）、枚举 cap 96、姿态与试算截断，`evaluated:24/24`、`remaining:72`；`correctBaseline` 未试算（`evaluated:0`、`no-structure-evidence`），不是截断。三个重拼场景均为枚举 cap 96、`trial-budget-exhausted`、`evaluated:24/24`、`remaining:72`；`smallBudgetTruncated` 为枚举 cap 16、`evaluated:2/2`、`remaining:14`。早先把展示包装的键名元数据误计为省略计数造成的假截断已消除，没有放宽任何阶段门控。

**左视角取景裁切（`rebuildOneToTwo`）**：在 224×224 固定取景框下，`left`（az 270, el 20）的真值/候选顶部超出由基线 bbox + `pad:0.08` 得到的框（hw=hh=2.2894）**36 行、1613 px（约 4.6%）**，合成照片本身只含框内的 33441 px。四视角 `candErrIn` 均为 0，即**同框可见误差为 0**；唯一损失是 `extraOffCanvas=1613`，使 left 成为回退（net −1346）。于是 S05 为 support2/regress1/net1001、`score=-1010000000`，与 S02/S04 并列后按 id 排序落到 **rank4**，整体 `insufficient`。该视角注册为恒等（scale 1、roll 0），**不是滚转问题**；搜索截断虽真实存在，但 S05 已在 23 条候选中被评价，不是 rank4 的直接原因。S05 独立回放与真值全等（位姿差 0、接口 0 缺 0 多）。

**96px 单件移除反例的滚转估计偏差（与上例不同）**：另一组 96px 输入（归一化到 224 工作网格）中，`v2`（az 180, el 8）在基线含多余件而照片不含该件时，外景注册采纳了 `roll≈−18.5°`、scale 0.81、平移 (41.5, 30.8) 的拟合折中，正确的移除候选被同一 warp 判为回退。未声明 roll 的主实验最终为 `keep`/`bestId:null`（support3/regress1）。同机位恒等投影对照，以及在清单中声明**经实测或标定确认的** `roll:0` 的隔离对照，均得到 **4 支持/0 回退**、`review-candidate` 且 `bestId` 指向正确的移除候选；这类对照只用于定位配准偏差，不是对原始数据的修改或修复。

**实用补拍方法与 roll 边界**：要补证据，应新增覆盖争议几何且把它完整纳入画面的**独立视角**（对更高的重拼叠砖要保证顶部留白），必要时扩大取景/调整俯仰或距离，并用水平仪/标定物保证滚转确实接近 0；只有**经实测或标定确认**时才能在清单声明 `roll:0`。未声明 roll 时生产外景允许在 ±20° 内逐视角搜索，错误基线的轮廓可能被吸收进非恒等 warp，此时必须保留回退票并保守弃权，不得删票、重配准候选、单独改取景或调低阈值（详见 [review-structure.md](review-structure.md) §6）。`roll:0` 与扩大取景框的隔离对照只用于定位，不是正式结果：不替换原始基准数据、不跳票，也不把“强行写 roll:0”当修复。

## 7. 合成边界与真值缺口

- **只有合成参考**：全部基准是合成 LDraw 正交投影，不是实拍、不是盲测，不证明真实光照/纹理/曝光/透视/相机标定或人工掩膜；不能外推到实物能力，更不能把合成数当成实拍成绩。
- **实物逐件真值缺口**：当前 dev 清单 3 个对象中 2 个为 `synthetic-reference`、1 个为 `real-appearance-only`（`lantern-real-gt4`），`independent-evidence:0`、`connection-graph/physical-build:0/0`；灯笼逐件能力 `perPart:false`、掩膜复核 0/4、无尺度锚。提交 appearance-only sidecar 被拒（`status=2`、`scoredCases=0`）。因此**当前不能报真实照片的件级 F1**；合成 `part-bom` 只作几何回归。
- **颜色、装配与身份边界**：新增件色号来自父件/被移除件的继承估计，照片外观只是单色轮廓占位，颜色不参加结构匹配；独立回放只验证本地生产 `recompute`/严格 `validate`/连接器与位姿，不等于实物拼搭验证；`review-candidate` 是人工复核候选，`applied:0`、`identityAccepted:false`，不构成身份确认或写回建议。
