# Phase 46 最终验收说明（开发者复现入口）

> 本页汇总本地只读复核链路的最终验收口径。命令契约与字段见 [review-structure.md](review-structure.md)；采集到件级评分的 dev 工作流见 [phase46-collection.md](phase46-collection.md)；上一阶段基线与验收方式见 [phase45-verification.md](phase45-verification.md)。
>
> **结果口径**：计数取自首次全量、一次完整复跑的本机原始 TAP 与独立基准原始输出。六个文件 73 项新增已计入 5136 项 unit；独立对照、单项隔离复现与专项测试单列，**不与全量重复相加**。构建无 TAP，unit 5136 + e2e 143 为 5279 项覆盖，本页不把合成夹具写成实拍成绩。

## 1. 版本与验收结果

基础提交 `37a982e9b4a661a18e26b0033ad2fe8c2cb72a53`，Node `v22.22.2`、npm `10.9.7`。该提交只是验收记录锚点；**本版本包含尚未提交的工作区改动**（已跟踪文件修改与未跟踪新增文件并存），并非从基础提交构建的干净树。首次三项项目命令在主树串行各执行一次，stdout/stderr 分开落盘；随后在同一代码、Node/npm 与 `npm test` 默认并发（`--test-concurrency=2`）下只完整复跑一次 `env BRICKKIT_SLOW_TESTS=1 npm test`，构建与 E2E 为首次同版本结果，没有再跑。

| 运行 | 命令 | exit | 墙钟 | TAP footer | 结果 |
|---|---|---:|---:|---|---|
| 首次 | `npm run build` | 0 | 3s | 无 TAP | 构建成功，生成 `dist/viewer.html` |
| 首次 | `env BRICKKIT_SLOW_TESTS=1 npm test` | 1 | 2980s | tests 5136 / pass 5135 / fail 1 / skip 0 / cancel 0 | 1 项失败（见下） |
| 首次 | `npm run test:e2e` | 0 | 170s | tests 143 / pass 143 / fail 0 | 通过 |
| 完整复跑 | `env BRICKKIT_SLOW_TESTS=1 npm test` | 0 | 2948s | tests 5136 / pass 5136 / fail 0 / skip 0 / cancel 0 | 全部通过 |

首次失败项为 `test/fix-viewer-shell.test.mjs:447` 所属用例（失败栈行 619 的 `page.waitForSelector('#confirm-dialog:not([hidden])')`），`not ok 1037`，确认弹窗 30s 超时；同一用例隔离运行 1/1 通过。随后唯一一次完整复跑中同一用例为 `ok 1037`，两项慢测试均通过，TAP `# skipped 0`；两次运行计数差异仅为该项 pass +1 / fail −1。根因未确认，没有针对超时修改代码、测试、并发或阈值。TAP footer 为权威统计，`not ok` 行数（首次 1、复跑 0）只作独立交叉检查，不累加。

两项默认跳过的慢测试（`ok 4055`、`ok 4121`）在首次与复跑中均实际执行并通过。Phase 46 六个测试文件的 73 个顶层用例（search 9 / camera 12 / color 20 / collection 20 / cli 10 / bench 2）在两次运行中均全部命中，已包含在 5136 项之内，**不另加**。1024 个关键文件 SHA-256 在复跑前后与首次基线逐项一致；复跑期间 git 状态相对首次仅在新增验收文档处变化一行，`dist/viewer.html` 字节与首次一致。

## 2. 可复现命令（仓库根目录，路径相对仓库）

```bash
# 1) 只读结构复核：默认与扩展模式（<...> 为开发者自备的仓库相对输入）
node cli/brickkit.mjs review-structure <model.brick.json> --photos <photos.json> \
  --dir <照片目录> --max-trials 24 --pretty
node cli/brickkit.mjs review-structure <model.brick.json> --photos <photos.json> \
  --dir <照片目录> --max-trials 24 --extended --pretty
# 零预算仍诊断：... --max-trials 0 --extended
# --extended 只接受裸旗标；--extended=true / 重复旗标 / --field-constraints 等用法错误退出 2

# 2) 独立扩展基准：quick 6 场景回归子集 / full 完整 12 场景，JSON 输出到 stdout
node tools/bench-structure-extended.mjs quick
node tools/bench-structure-extended.mjs full
node --test test/phase46-bench.test.mjs    # 内部跑 quick 真实 CLI 套件

# 3) 旧基准（Phase 45 的 13 场景）逐字段对照
node tools/bench-structure-review.mjs full

# 4) 采集工作流：空白模板 / 公开 dev 元数据检查（不读用户照片、不出正式留出）
node tools/structure-collection.mjs template
node tools/structure-collection.mjs inspect --dataset bench/fixtures/dataset.dev.v1.json

# 5) 构建与全量（SLOW_TESTS 仅设置到那一次 npm test）
npm run build
env BRICKKIT_SLOW_TESTS=1 npm test
npm run test:e2e
```

基准在独立系统临时目录生成夹具并在结束时清理，不写仓库源树、不改模型/照片。六个文件 73 项新增已包含在 5136 项 unit 内；独立基准、专项测试与单项隔离复现单列，**不与全量重复计数**。构建没有 TAP，unit 5136 + e2e 143 为 5279 项覆盖，不重复累加。`PHASE46_SKIP_REAL_CLI=1` 会让基准测试直接失败而不是跳过，不允许伪造成功。

## 3. 旧 13 场景逐字节对照

`tools/bench-structure-review.mjs` 未修改（sha256 `f6be4ae6…`）。复跑其 `full` 输出与 Phase 45 基准原始结果递归逐字段对照：

- `total diffs: 0`、`byte-identical: true`；两份文件 sha256 均为 `ade932e3…`，252526 字节。
- 结论：本次 Phase 46 版本的改动未改变该旧基准 full 输出，没有需要保留的差异；此结论只针对该基准，不外推至其他阶段。
- 旧基准测试 `test/phase45-structure-bench.test.mjs` 回归 2/2 通过；其计数属于专项，不与全量相加。

## 4. 新 12 场景：同输入、同预算的默认 vs 扩展

`tools/bench-structure-extended.mjs full` 的每个场景都用**同一夹具字节、同一件号域约束、同一试算预算**跑两次真实 CLI：原模式与仅追加 `--extended`。下表 `决策/候选数/真值名次` 中 `–` 表示真值未进入候选。

| 场景 | 类别 | 默认：决策 / 候选 / 真值名次 | 扩展：决策 / 候选 / 真值名次 | 结构关系 | 关键现象 |
|---|---|---|---|---|---|
| `colorAddPositive` | 颜色正确（quick） | review-candidate / 24 / 1 | review-candidate / 24 / 1 | 语义等价 | 继承色 1→2 纠正且 high 置信；唯一建议 |
| `colorConflictNegative` | 颜色冲突（quick） | review-candidate / 24 / 1 | review-candidate / 24 / 1 | 语义等价 | v3 冲突色 → S01 弃权；仅改 RGB 不改排名 |
| `colorPlaceholderNegative` | 颜色占位 | review-candidate / 24 / 1 | review-candidate / 24 / 1 | 语义等价 | 统一灰占位 → S01 弃权；结构仍唯一 |
| `colorDuplicateNegative` | 颜色重复-反例 | insufficient / 5 / 1 | insufficient / 5 / 1 | 完全一致 | az180 遮挡，独立视角不足 → 弃权 |
| `colorDuplicatePositive` | 颜色重复-正例 | ambiguous / 24 / 1 | ambiguous / 24 / 1 | 严格不同 | 两方向各重复一次，纠正仍发生但 `independentViews=2`、低置信 |
| `outsideLegacyAutoRecall` | 旧域外新增（quick） | ambiguous / 24 / – | insufficient / 24 / **4** | 严格不同 | 自动域召回了旧 24 件之外的 `3068b`；名次 4，无唯一 |
| `combinationAmbiguityRebuild` | 组合歧义（quick） | ambiguous / 29 / 1 | ambiguous / 32 / 1 | 严格不同 | 组合多解 + 截断；补拍候选池只取前 4，1 对低于可分阈值 |
| `clippingEdge` | 触边裁切 | ambiguous / 24 / – | ambiguous / 24 / – | 严格不同 | 真值 `3795` 超固定取景框，两臂均未召回；仅验证裁切诊断 |
| `rollRiskUndeclared` | 未声明滚转（quick） | keep / 1 / 1 | keep / 1 / 1 | 完全一致 | v2 采纳伪 roll Δ=−18.5°，真值移除候选被投成 regressed |
| `rollDeclaredControl` | 已测 roll 对照（quick） | review-candidate / 1 / 1 | review-candidate / 1 / 1 | 完全一致 | 如实声明 roll=0，4 视角 `measured-locked`，无校准建议 |
| `zeroBudgetExtended` | 零预算 | insufficient / 0 / – | insufficient / 0 / – | 完全一致 | 两臂跳过求解，扩展仍诊断视角并披露 `zero-budget` |
| `smallBudgetTruncatedExtended` | 小预算截断 | ambiguous / 2 / 1 | ambiguous / 2 / 1 | 完全一致 | 真色纠正被低置信封顶（`ranking-or-budget-truncated`） |

结构关系按语义归类：`完全一致` 5 场景（严格逐字段一致），`语义等价` 8 场景（物理集合、决策、榜首与真值集合一致，仅候选实例 id/顺序置换），严格逐 id 比较下列入差异的共 7 场景；上表“语义等价”的 3 个颜色场景属于“严格不同但语义等价”。

**术语区分**：`--mode auto` 是求解范围模式（另有 `add`/`remove`/`rebuild`）；“件号域自动”指未传 `--part-numbers`，报告 `stats.inputs.partNumbers.disclosedScope='automatic-catalog-domain'`。两者互不绑定：本套件全部场景显式使用 `--mode add/remove/rebuild`，其中 4 个场景的件号域为自动（`outsideLegacyAutoRecall`、`clippingEdge`、`rollRiskUndeclared`、`rollDeclaredControl`），扩展路径未把任何自动域变成显式域（`autoDomainBecameExplicit=0`）。

## 5. 关键结果与口径

- **正确候选 9→10、排名第一与唯一建议、回放**：真值匹配候选默认 9、扩展 10；真值召回场景默认 9、扩展 10（未召回 3→2）。除 `outsideLegacyAutoRecall` 外，所有召回场景的真值候选均排名第一。唯一复核建议两臂各 4 条（均 `S01`：`colorAddPositive`、`colorConflictNegative`、`colorPlaceholderNegative`、`rollDeclaredControl`），全部命中真值，误推荐 0。默认 182、扩展 185 个候选全部经生产 `recompute` + 严格 `validate` + snap/connector/endpoint 独立回放：`replayValid` 等于总数，`replayFailed=0`，`addSnapVerified`/`lockedRespected` 均等于总数。全局截断两臂各 5，`falseGlobalSuspect=0`；任何截断场景都没有 `review-candidate`、`bestId=null`。
- **外域 3068b 名次 4**：`outsideLegacyAutoRecall` 默认自动域 24 件不含 `3068b`；扩展自动域 48/4714（`outsideLegacyFamily=29`、`omittedByScope=4666`）在 stud 20 召回 `3068b`，位姿/接口/端点与独立构造的真值一致，但排名 4、`verdict=regressed`、`decision=insufficient`、无唯一建议。域仍是非穷尽的自动域；单一夹具不能外推为全目录召回率。
- **裁切 3795 未命中**：`clippingEdge` 的真值 2×6 板 `3795` 超出固定基线取景框、照片本身触边，4 视角照片触边与候选越界经独立投影核对 4/4 一致，给出 `add-padding`；但两臂都未召回 `3795`，该场景只验证裁切诊断与越界核对，不声称裁切下的结构召回。该场景另有 1 个视角因非恒等 warp/大残差判为 `undeclared-unstable` 并给出校准建议。
- **组合多解**：`combinationAmbiguityRebuild` 两臂都把真值排第 1，但因组合多解与截断保持 `ambiguous`、无唯一；扩展在 32 个候选中仅取前 4 作补拍池（`candidatePoolLimited` 已披露），给出 `az=315/el=35` 新方向，焦点对 24px 经独立重投影确认；另一对最大差 4px 低于 8px 门槛，被如实记为低差异，未伪报可分。
- **相机补拍方向独立复核与已测 roll 对照**：共 28 条补拍建议（`add-padding 18`、`calibrate-roll 3`、`shoot-new-direction 7`）。照片触边核对 48 次、`borderMismatches=0`；候选越界核对 29 次，29/29 与生产登记 warp 下的独立投影符号一致；补拍焦点对复核 34 对，`retakePairsVerified=34`、`Unverified=0`；1 个低差异对被独立确认（4px < 8px），0 个不可区分对被伪报。`rollRiskUndeclared` 在 v2 采纳伪 roll（Δ=−18.5°，`undeclared-unstable`），产生 `calibrate-roll`（az=180/el=8）与新方向建议（az=270/el=35），真值移除候选被投成 `regressed` → `keep`，是真实风险；对照 `rollDeclaredControl`（合成渲染确实 roll=0）4 视角全部 `measured-locked`、0 建议，真值移除为唯一 `review-candidate`。所有场景相机 `applied=0`、`identityAccepted=false`。
- **颜色 9 条真值行：3 纠正 / 6 弃权 / 0 误判**：总计 190 条 estimates，其中真值匹配候选 9 条、非真值候选 181 条单列且**不计入正确率**。9 条真值行中 `corrections=3`、`abstentions=6`、`misjudgments=0`、`correctOriginal=0`；纠正仅在有独立视角时发生（如 `colorAddPositive` 四视角一致 → high），重复方向或低预算的纠正被低置信封顶（`ranking-or-budget-truncated`），冲突/占位/遮挡/独立视角不足则弃权。颜色只是提示，不升级结构结论；RGB-only 改动下结构与排名逐字段不变。
- **大预算诊断和覆盖限制**：70 候选输入下，70 个候选与排名集合一一对应、`ambiguous`、`bestId=null`；相机优先取排名前 64、编排层再省略 6，实际投影 32、`skippedAtCap=32`、`candidateProjectionLimited=true`；颜色接收 70、评估 24、`estimates=24`（`estimated:3`、`abstained:21`）、`omittedByBudget=46`。`truncated`（真实证据/诊断上限）与 `coverageLimited`（展示覆盖）分别披露，键名清单不算省略、真实正数/布尔才算；唯一建议在截断下被保守取消。同一 `--extended` 未给旧小域非截断唯一建议造成假截断：1 候选、`review-candidate`、`bestId=S01`、`truncated=false`。
- **偏暗曝光风险**：合成统一偏暗曝光下（例如红砖 k=0.6）曾出现“错误色号 + high 置信度”，原因是置信度反映与目录色的 gap 而非正确性；当前实现增加曝光别名降级（`exposure-alias-ambiguous` + 低置信封顶），但该风险属阈值/设计层面，真实相机曝光曲线、白平衡、高光与 JPEG 噪声下未验证，不声称解决。
- **实物真值缺口**：公开 dev 3 对象（`synthetic-reference` 2、`real-appearance-only` 1、`independent-evidence` 0），真值等级 `part-bom` 2、`appearance-only` 1、连接/实物拼搭 0；14 张打分照片中 10 张已复核、4 张未复核（实物对象 0/4）；合法尺度锚 2 个但均合成推导、实物尺度 0；逐件能力仅 2 个合成几何回归，连接/实物拼搭/真实照片复原 0。缺口计数：`truth-bom-missing 1`、`mask-review-incomplete 1`、`scale-anchor-missing 1`、`connection-truth-missing 2`、`real-photo-evidence-missing 2`。当前不能报真实照片的件级 F1；采集工具的绑定/摘要只证明 cases 自洽，不是外部信任锚。
- **绝不写回**：所有基准与诊断 `applied=0`、`identityAccepted=false`、输入字节前后一致、无敏感字段/临时路径泄漏、临时夹具已清理；采集工作流不自动选榜首，`score` 在证据闸门失败时给 `null` 而非 0 分。未触碰用户照片、正式留出、会话或账本，未做 git 写操作。

## 6. 限制与未覆盖

1. 全部基准为合成：模型由真实 builder + 严格校验构造，照片/掩膜由隐藏真值的真实 LDraw 精细三角面在固定取景框投影生成；不是实拍、不是盲测、不确认零件身份。颜色照片是合成 per-part 调色板加小噪声。
2. 自动件号域有界（48/4714，非穷尽），试算预算有界；`3795` 场景未召回真值，套件未包含端到端“完全不可区分”场景（单元层另有覆盖）。
3. 相机补拍方向只复核固定 64×64 轮廓预测与生产登记的越界核对，不证明真实拍摄可行、真实遮挡或相机标定；候选池与建议条数有上限，以 `coverageLimited` 披露而非证据截断。
4. 颜色诊断只评价真值匹配候选；真实曝光/白平衡/材质高光/噪声下的召回与误配未知；极小件与超大三角面模型 fail-closed 弃权。
5. 没有真实独立逐件实物真值（BOM/颜色/掩膜复核/尺度/连接/位姿），不能报真实件级 F1。
6. 首次全量 unit 的 1 项失败（`test/fix-viewer-shell.test.mjs:447`、失败栈行 619 的确认弹窗 30s 超时）与随后一次完整复跑 5136/5136 通过并存；根因未确认，没有针对超时修改代码、测试、并发或阈值。构建成功与 E2E 143/143 为首次同版本结果，没有再跑。六文件 73 项在 5136 内，独立对照、单项隔离复现与专项测试不与全量重复计数，unit 与 e2e 合计 5279 项覆盖。

相关文档：[review-structure.md](review-structure.md)（命令契约与扩展模式字段）、[phase46-collection.md](phase46-collection.md)（采集与件级评分工作流）、[phase45-verification.md](phase45-verification.md)（上一阶段基线与验收口径）。
