# 目录语义补全交付说明（catalog-semantics 一期）

- 日期：2026-11-08；分支：`fix/catalog-verify-hard-errors`；环境：node v22.22.2 / win32 x64 / Git Bash / git HEAD `1fa64d60`
- 依据：`docs/catalog-semantics-implementation-plan.md`（v3，已按独立复核意见修订）§4 切片 A/B/C + §3 N1–N8
- 执行者：目录语义实现工作流（本任务）；只改获派文件，未触碰保护文件

> **最终结果一览（2026-11-08 收口更新，本文最终口径；历史会话记录保留于 §2/§7）**
> - 定向回归（四文件批：assets-assembly + catalog-semantics + engine-c3-as05 + connection-guards，67 项）：**exit=1**，66 过 1 败（唯一失败 AS-05②，归因同期改动，见 §7.2①）。
> - 语义验收 `tools/catalog-semantics-acceptance.mjs`：**exit=0**，22/22 点检 PASS——仅覆盖该工具 22 项点检，不等于整体通过。
> - 全量回归 `npm test`（67 文件）：**exit=1**，665 测试 / 661 通过 / 4 失败（tests=665 含 3 个 suite 内嵌 11 子测，顶层编号 657；磁盘锚点 `out/_verify.log`，见 §7 前言）。
> - **【历史口径，已被 §0 勘正】整体不宣称通过**：4 条全量失败均归因同期（2026-11-07 22:30–23:43）未提交改动，修复归属同期作者（§7.4）；C1 正式产物未迁移（§4.1）、P6 单位双轨未归一（§4.2）、C2 core 引擎不消费覆盖层（§4.3）三项边界仍然打开。

> **§0 本文之后发生的事（2026-11-08 正式迁移收口，最终状态以 `docs/catalog-semantics-final-delivery.md` 为准）**
> - C1 **已执行**（`node tools/catalog-migration-shadow.mjs --apply`，2026-11-08 08:45）：正式目录 4609 份定义已带全部新字段重编译（schemaVersion 1.1.0），既有锁 24 处重冻结（20 件 r1-extracted→r1-curated 成对回填，机读证据 `out/catalog-migration-shadow/revision-reclass-evidence-2026-11-08T08-45-04-187Z.json`），重复 apply 幂等 no-op 已实测。**§4.1「C1 未执行」、§7.3「正式产物未迁移（C1，仍待协调）」、§7.4 第 2 条均为已完成的过时表述**（原文保留作历史，勿再引用为现状）。
> - 全量回归已全绿：`out/catalog-final-validation/07-full-suite.log`（2026-11-08 迁移后）TAP 尾部 `# tests 711 / # pass 711 / # fail 0`；迁移前曾有的 4 条 `asset-lock-index-stale` 失败（K2 过期态）由 S3 重编译自愈。本文 §7 所录 4 条失败（AS-05②/P17-C⑹/P17-D⑵/P18⑴）为**更早一轮**全量的记录，与迁移前最后一轮（K2 4 条）不同名单，两轮失败均已消除。
> - **§7.2②「2 条真实结构发现」的结论已被推翻**：cantilever 为盒宽启发式对人仔竖直腰部接合的误判（512/512 组合必报，见 `docs/60239-minifig-audit-diagnosis.md` §1），gravity 0.073 格越界最终走 `gravity-overhang-uncertain` info 不确定通道（0.05 边界 / 0.25 代理上界，60239 实测 0E/0W/恰 1 条 info）——P17-C⑹/P18⑴ 已在全绿套件内（`ok 528` / `ok 534`），§7.4 的「换 ≥2 颗凸点」「微调配重」建议对人仔接口机械不可行，**勿按其执行**。
> - 仍打开的边界只剩：P6 legacy 条目只读兼容告警路径、C2 core 引擎不消费覆盖层（影子桥接非常驻）、4740 无零漏检声明——详见最终交付文档 §9。

---

## 1. 实际实现（按切片）

### 切片 A：能力语义如实化

| 文件 | 变更 |
|---|---|
| `src/core/assets-v1/index.js` | ① `deriveCapabilities`：`occupies===false` → collide `assumed` + `collisionDeclared:true`（不再给声明豁免件最高级 verified）；② assemble 新增 `connectorTypes`（全部类型如实列出）与 `placeableConnectorTypes`（**= connectorTypes ∩ {stud,antistud,ball,socket}，与 verified 解耦**，B-2 修复——字段义是「引擎实现了配对、本件这些类型真能扣」candidates.js:401-406）；③ `verifiedConnectorTypes` 只由真实夹具证据产生（`ctx.fixtureVerifiedTypes`），且**类型收录要求该类型全部接口都有 ≥1 正且 ≥1 负**（接口级证据不泛化成整类）；`assemble.state` 仅当全部类型 verified 才升 `verified`，部分验证维持 `measured` 并点名未验证类型；④ `PART_SCHEMA_VERSION` 升 `1.1.0`（新增字段的 schema 演进标记；contentHash 翻转由字段本身导致，lock.js 不读本常量） |
| 同上 | 新增 `deriveCapabilitiesFromDefinition(definition)`（A2/P2）：从规范化定义重推导能力，**镜像 build 时分支嵌套**（`occupiesVolume:false`/`state:'unsupported'` 先判，多盒分支内部才判 `evidence.grade==='measured' && complete!==false`，漂移⑥）；只取 `boxes.length` 参与 state/boxCount，不做坐标级解释（P6 单位双轨） |
| 同上 | 新增 `fixtureVerifiedTypesOf(definition)`：类型级 verified 收录规则（全部接口都有正+负），供 buildDefinition 与覆盖重推导共用 |
| `cli/brickkit.mjs`（仅 case 'assets' 块内，改前已 diff 确认该块与 HEAD 逐字节一致） | preflight `loadDefinition` 增 `overridesDir`（A3，与 inspect 同参）；`stats.collideVerified` 只计非声明豁免（行内新增 `collideDeclared` 标记）；gap 判定细化：`inferred && boxCount===1` 才报 `collision-single-box`，多盒改报 `collision-proxy-inferred`（N3），`assumed` 报 `collision-declared-assumed`（新增，超出方案字面范围、理由：声明豁免也须留痕给人工确认，见 §5 调整记录） |

### 切片 B：逐接口证据管道三段接线

| 文件 | 变更 |
|---|---|
| `src/core/assets-v1/fixtures.js`（**新增模块**） | 夹具加载 + **真实执行** + 聚合：每条 case 交给真实候选引擎 `enumerateCandidates` 执行——positive 必须真的出解（count≥1）、negative 必须真的无解（count=0）；执行结果与声明不符记 mismatch 警告且**不计入证据**（不能仅凭输入 JSON 宣称通过）；接口定位解析失败/partId 不在目录/mate 非法均显式警告不静默；文件格式非法直接抛错（证据管道不允许静默跳过作者错误）。聚合产物形状 `{ fixtureRefs, fixtureStats }`（per partId → 稳定接口 baseId） |
| `src/core/assets-v1/index.js` | `buildDefinition` 新增消费 `opts.fixtureRefs/fixtureStats`（P1 断点①修复）：归位成定义顶层 `fixtureEvidence`（键=稳定 baseId，同位置去重后缀变体共用；**参与 contentHash**——验证声明变了就重冻结锁）；`expandConnectorGroups` 默认读 `definition.fixtureEvidence`（断点②修复，键 `c.baseId || c.id`），`opts.fixtureRefs/fixtureStats` 保留为逐 ID 覆盖入口；接口 `verification.status` 有真实正+负时升 `verified`；`buildIndex` 增 `opts.fixturesDir`（断点③输入端，**显式传入才扫描**，保证基线确定性）与 B3 尾部自检（verified⊆connectorTypes、placeable⊆引擎子集、类型无越界枚举，越界进 buildWarnings） |
| `src/core/assets-v1/store.js` | **未改**（v2 方案 §5 预估需改；实测 `writeAssetStore` 的 `opts.buildOpts` 本就整体透传 `buildIndex`，`--fixtures` 经 buildOpts 到位）——见 §5 调整记录 |
| `cli/brickkit.mjs` | `assets compile` 增 `--fixtures [<dir>]`（不带值默认扫 `catalog/assets-v1/fixtures/`）；新增 `assets audit <model|bom>`（B2/G7）：对用件集合输出「能力状态 × 引擎实算盒数（core.partBoxes）× 覆盖层」三对照表，显式单位标注（definitions 基线=LDU、现存覆盖条目=格/片），boxCount 不一致出 `box-count-mismatch` warning、双单位出 `collision-boxes-unit-mixed` warning，**不做坐标级换算对照**（P6/C5） |
| `docs/prd-v2/implementation-A|C/contracts/part-asset.schema.json` | B3 四处增补（两版同步、语义等价已验证）：① `verifiedConnectorTypes` 枚举补 `ball/socket`、`minifig` 拆为 `minifig-peg/minifig-socket`（13 类型）；② `collide.properties` + `collisionDeclared`；③ `assemble.properties` + `connectorTypes`/`placeableConnectorTypes`；④ **`partDefinition.properties` + `fixtureEvidence`**（B-1：两版 partDefinition 均 `additionalProperties:false`，漏改则带证据定义全库违规）；顺手补 `collision.properties.complete/limitations`（buildDefinition 既有产出、preflight 既有消费，schema 漏列属既有越界） |

### 切片 C：G6 限制文档化 + 诊断提示

| 文件 | 变更 |
|---|---|
| `src/core/assembly-v1/compile.js` | 新增 `dedupSuffixHint()`：末段形如 `-[a-z]{1,2}` 且剥后仍是契约 ID 形状时，`unknown-connector` 诊断文案点名「带去重后缀的契约 ID 不解析（剥后缀按位置匹配会静默误指同位置第一个接口），请改用引擎短名 `c<kind>#<i>` 或唯一位置 ID」。**只改三处诊断消息（:360/:407/:411 一带），不改 `legacyIndexOf` 判定行为**——不剥后缀（P5 结论：契约 ID 路径无 legacyIndex 兜底，剥后缀会静默误指） |
| `docs/prd-v2/implementation-A/contracts/api.md` | 新增 §1.1c「带去重后缀的契约 ID 不解析（已知限制）」：原因、为什么不剥后缀、诊断文案、产出口径（candidates/fixtures 均产短名）、二期真解析的改动面 |

### 方案文档修订（施工前置）

- `docs/catalog-semantics-implementation-plan.md`：修订漂移①–⑦（F1 归因 724+14+5、P3 count 不可复现、33.4s→2.5s、N8 措辞 `+author@recordedAt`、PART_SCHEMA_VERSION 归属、A2 分支嵌套注意、B1 部分验证取值）+ 三处阻塞修复（B-1 schema 第 4 处、B-2 placeable 公式、B-3 N4 固定子件 3023），新增 §10 施工修订记录（v3）。

### 夹具（真实可执行）

- `catalog/assets-v1/fixtures/3020.json`（**新增**）：16 条 case = 8 个顶凸点（`ctop#0..#7`）× 正例（child 3001，引擎出解）+ 8 × 负例（child 11209 轮胎，引擎拒配 `top/tyre`）。全部经 `fixtures.js` 真实执行后才记账；smoke 实测 16/16 与声明一致、buildWarnings=0。
- 新增目录不与 C1（`catalog/assets-v1` 既有 M 文件）冲突；`overrides/` 与 `definitions/` 原件未动（验收含 sha256 前后对照）。

---

## 2. 测试与验收结果（本任务会话实跑，历史记录；最终口径见 §2.1）

| 命令 | 结果 |
|---|---|
| `node --test test/catalog-semantics.test.mjs`（新增，N1–N8 + 2 个扩展钉） | **9/9 通过**（2.7s） |
| `node --test test/assets-assembly.test.mjs`（基线回归） | **49/49 通过**（2.5s，ST/AS/EN 红线未破） |
| `node --test test/engine-connection-guards.test.mjs` | **5/5 通过** |
| `node --test test/engine-c3-as05-serialization.test.mjs` | 3/4（唯一失败 AS-05②，**归因用户同期改动**，见 §4） |
| `node tools/catalog-semantics-acceptance.mjs` | **22/22 全部 PASS，退出码 0**，报告：`out/catalog-semantics-validation/report.json`（2026-11-08 复核会话原样重跑仍 22/22） |
| `node cli/brickkit.mjs assets preflight examples/60239.bom.json` | exit 0、passed=true、52 行；4740 行 revision=`r1-curated+A/TaskA-2026-10-26@…`（N8）；50745 gaps=`collision-proxy-inferred`（N3） |
| `node cli/brickkit.mjs assets inspect 4740`（现有旧目录） | collide=`measured/9` 与 collision 一致（§8.3②，旧格式定义也生效） |
| `node cli/brickkit.mjs assets verify`（现有旧目录） | ok=true、4609/4609、problemCount=0 |
| `npm test`（67 文件全量；`package.json:6` glob `test/*.test.mjs` 覆盖磁盘全部 67 个测试文件，git 另跟踪其中 51 个） | **本任务会话未运行**（按分工由统一脚本执行）。最终统一脚本全量：**665 测试 / 661 通过 / 4 失败，exit=1**。磁盘可复核锚点：`out/_verify.log:4090-4094`（`# tests 656 / # suites 3 / # pass 652 / # fail 4`，mtime 2026-11-08 09:16；`grep -n "^not ok"` 恰为 §7.1 同 4 条）；`out/_npmtest3.log:3941-3944`（652/652/0，Nov 7 21:21）为同期改动落盘前最后一次全绿。665 = 656 + 新增 `test/catalog-semantics.test.mjs` 9 项，算术自洽；「`# tests 665`」汇总行暂无日志原件（`grep -l "# tests 665" out/*.log` 零命中），最终全量输出以收口材料原文为准。4 条失败已逐条独立定位并归因**同期改动**（非本任务），证据与建议见 §7 |
| `npm run assets:build` | **未执行**（C1：会重写 catalog/assets-v1 原件，须先协调；本次全库编译走独立目录） |

验收入口关键输出（`out/catalog-semantics-validation/report.json`，可重复执行）：

- 全库真实编译：4609 件 → `out/catalog-semantics-validation/assets-v1`，`verifyStore` 4609/4609 哈希一致、problemCount=0、buildWarnings=0；
- byCollide 实测 `{inferred:3847, unsupported:743, assumed:19}`——19 件 occupies:false 从 verified 移入 assumed，**verified=0**（如实：一期无碰撞夹具，不为凑数造证据）；
- N1–N8 可达项全绿（含 N7 的 8/8 接口证据、对照件 0/0、声明与执行不符被拒收）；
- 索引新鲜度：新旧索引 `staleAssetIndexSources` 均 `[]`；锁不放宽：篡改 contentHash 被拒、真实闭包通过；
- 覆盖层原件未动（复制到输出目录，sha256 前后一致）。

上述验收入口三条**结果解释边界**（防夸大）：

- `compile.fixture-evidence-count` 是**存在性检查**（`tools/catalog-semantics-acceptance.mjs:111` 仅 `built.stats.byAssemble ? true : false`）：byAssemble `3958/651`、byCollide `3847/743/19` 只被记录、未被断言，**不作为夹具证据数量正确性的证据**。
- 「4609 件编译 / verifyStore 4609/4609 通过」仅对**影子目录** `out/catalog-semantics-validation/assets-v1` 成立（report `meta.note` 原文：「npm run assets:build（catalog/assets-v1 原件重编译）按 C1 约束未执行；全库编译走独立输出目录」），**不等于对 `catalog/assets-v1` 原件的新验证**。
- report `units.statement` 原文：「本验收所有对照均不宣称碰撞坐标已可信；盒坐标级一致性未验证（单位双轨未归一）」——叠加 B2 的 4740 能力层 9 盒 vs 引擎 1 盒显式 mismatch 与单位双轨 warning，**不得声明碰撞盒坐标可信**。

### 2.1 最终结果（2026-11-08 收口确认，最终口径）

| 最终命令 | 退出码 | 结果 |
|---|---|---|
| 定向回归：`node --test test/assets-assembly.test.mjs test/catalog-semantics.test.mjs test/engine-c3-as05-serialization.test.mjs test/engine-connection-guards.test.mjs` | **1** | 67 项 66 过 1 败（组成 49+9+4+5，与四文件静态 `test()` 计数逐一吻合、输出顺序一致；唯一失败 AS-05②，性质见 §7.2①） |
| 语义验收：`node tools/catalog-semantics-acceptance.mjs` | **0** | 22/22 点检 PASS（report.json `passed=true`、`checks=22`）——仅覆盖该工具 22 项点检 |
| 全量回归：`npm test` | **1** | 665 测试 / 661 通过 / 4 失败（与 §2 表 `npm test` 行同口径） |

**整体判定：不宣称通过。** 全量 4 条失败全部归因同期未提交改动（§7），修复归属同期作者；C1/P6/C2 三项边界打开（§4.1–§4.3、§7.3）。

---

## 3. 兼容性

1. **旧格式定义（现有 `catalog/assets-v1`，schemaVersion 1.0.0）**：`loadDefinition` 主版本检查仍接受；inspect/preflight/audit 对旧定义照常工作（覆盖重推导 A2 对新旧格式均生效，实测 4740 measured/9）。
2. **既有 assetLock**：未重冻结、未放宽——`checkAssetLock` 严格性以负例验证（篡改哈希必须被拒）；现有索引与源目录哈希一致（stale=[]），既有锁仍可核验。未来按 C1 协调执行 `npm run assets:build` 后，全库 contentHash 会因新增字段翻转、既有锁需整体重冻结（预期行为，非故障）。
3. **行为不变面**：`candidates.js`/`core.js`/`builder.js` 对**本任务**零改动（`core.js` 另有同期未提交大改——「连接层统一 + 物理/结构审计」，正是 §7 三条失败的来源，见 §4.4/§7；单看本行不得得出「core.js 未被改过」的结论）；基线 ST-02/ST-03/ST-01 与 EN/AS 断言全数通过；C 切片只改诊断消息。
4. **契约 schema**：仅扩白名单（additionalProperties 边界内增属性 + 枚举扩项），未放宽 verified 定义（capabilityState 描述原文未动）；schema 无代码校验引用（F6），无行为回归面。

## 4. 限制与未完成事项

1. **C1 未执行**：`catalog/assets-v1`（index.json + 4609 definitions）保持既有未提交状态，未重编译、未重冻结；带新字段（fixtureEvidence/connectorTypes/placeableConnectorTypes/collisionDeclared）的定义只存在于 `out/catalog-semantics-validation/assets-v1`。**【已过时——2026-11-08 C1 正式执行，正式目录已重编译（schemaVersion 1.1.0 × 4609）且锁已重冻结，见本文 §0 与 `docs/catalog-semantics-final-delivery.md` §2】**`assets inspect 48336` 在**现有旧目录**上因此看不到 placeableConnectorTypes（旧定义无该字段）——§8.3③ 需在新编译产物上断言（验收入口已含 `semantic.48336-placeable`，实测通过）。
2. **P6 单位双轨未归一**：definitions 基线 `collision.boxes` 为 LDU、`overrides/4740.json` 为格/片；所有对照只比 state/boxCount，**不宣称盒坐标已可信**（report `units.statement` 原文自认「盒坐标级一致性未验证」），坐标级换算走 C5 留痕流程（二期）。
3. **引擎不消费资产覆盖层（C2）**：`assets audit` 实测 4740 能力层 9 盒 vs 引擎 partBoxes 1 盒，已作为显式 mismatch warning 呈现（带 C2 说明），不在一期修。
4. **`test/engine-c3-as05-serialization.test.mjs` 的 AS-05② 失败非本任务引入（已独立证实，不止依赖文件归属推断）**：最小探针（仅 import `src/core/core.js`，本任务文件不在模块图内）复现 `floating:p022+…`；换入 HEAD 版 `core.js` 同探针恢复 20 errors 基线——行为改变唯一来源是同期 2026-11-07 23:37 的「连接层统一」未提交编辑，且该 floating 是新层对冻结基线半片错位摆位的**诚实检出**（p022 raw `at[1]=3.0` vs 新目录实测凸点半片层 `2.5`，旧快径靠 `Math.round` 掩盖）；失败断言 :180 为基线错误集比对（20 条 → 21 条，save/load 等价断言 :127/:128 未触发），按测试注释（:178「多一条 = 出现新回归」）记为**回归信号**，不得写「②通过」或简化为「序列化等价被打破」。定位过程、复现命令与修复建议（归属同期作者）见 §7；全量回归另外 3 条失败（P17-C⑹ / P17-D⑵ / P18⑴）同样归因同期改动，一并见 §7。
5. **一期不做的二期项**（方案 §4「明确不做」）：bar-clip/pin-hole/axle/rim-tyre/minifig 候选引擎实现；core 引擎消费覆盖层；overrides 单位归一；`toCoreCatalog` 死导出清理；子件方向（receptors 侧）逐接口夹具归账。
6. **verified 覆盖面**：一期仅 3020 的 `stud` 类型（8/8 接口）有真实正负例；`antistud` 等其余类型如实留空。接口级证据不泛化的规则同时约束了类型收录与 part 级 state（部分验证维持 measured）。
7. **N7 细节**：单元测试 N1 使用 `maxResults:200`（20 会触发截断标志）；这是断言参数选择，非行为变更。

## 5. 与方案（v2→v3）的差异调整记录

| 调整 | 理由 |
|---|---|
| `store.js` 未改（方案 §5 预估 M） | 实测 `writeAssetStore` 的 buildOpts 已整体透传，无需改 |
| preflight 对 `assumed` 新增 gap `collision-declared-assumed`（方案未列） | 声明豁免件不应静默通过——preflight 契约是「gaps 需人工确认」，留痕与「语义如实化」目标一致 |
| schema 顺手补 `collision.properties.complete/limitations` | buildDefinition 既有产出、preflight :910 既有消费，属既有越界；保持「新增字段与 schema 一致」的同一收口 |
| 夹具负例子件选 11209（轮胎）而非「错位负例」字面 | 引擎只枚举合法 snap，「错位」不可直接表达；「incompatible-mating 被显式拒配（unsupported-connector top/tyre）」是可执行、确定性的负例，满足「真正执行的正反例」红线 |
| N1 maxResults 200 | 20 会截断（truncated=true），与断言无关的参数修正 |

## 6. 修改文件清单（本任务实际改动）

改（M）：`src/core/assets-v1/index.js`、`src/core/assembly-v1/compile.js`、`cli/brickkit.mjs`（仅 assets 块）、`docs/prd-v2/implementation-A/contracts/part-asset.schema.json`、`docs/prd-v2/implementation-C/contracts/part-asset.schema.json`、`docs/prd-v2/implementation-A/contracts/api.md`、`docs/catalog-semantics-implementation-plan.md`（v3 修订）。

> 注：`cli/brickkit.mjs` 整体另含同期未提交改动（约 20 hunk：scaffold/photo-convert/auto-step/candidates/HELP 等，非本任务），`git diff` 的 M 状态**不整体归属本任务**，本任务只占其中 assets 块；无任何失败测试 import CLI，不影响 §7 归因。同理 §4.4/§7 所涉 `src/core/core.js`、`src/ldraw/ldraw.js`、`test/physics-audit.test.mjs` 等均为同期改动，不在本清单内。
新增（??）：`src/core/assets-v1/fixtures.js`、`catalog/assets-v1/fixtures/3020.json`、`test/catalog-semantics.test.mjs`、`tools/catalog-semantics-acceptance.mjs`、`docs/catalog-semantics-delivery.md`。
产物（git 忽略）：`out/catalog-semantics-validation/`（assets-v1 独立编译产物 + report.json + synthetic-2494.bom.json）。
未触碰：`src/core/core.js`、`builder.js`、`candidates.js`、`catalog/parts*.json`、`catalog/assets-v1/{index.json,definitions,overrides}`、`src/core/assets-v1/store.js`、`src/core/assets-v1/lock.js`、照片/照片转换/查看器相关文件。

---

## 7. 全量回归 4 条失败的独立定位与归因（2026-11-08 复核会话定位，收口会话逐条复核，非本任务引入）

统一脚本最终全量回归 **665 测试 / 661 通过 / 4 失败（exit=1）**；tests=665 含 3 个 suite 内嵌 11 子测，顶层编号 657（即 `1..657`，不要把 657 当用例总数）。磁盘日志锚点：`out/_verify.log:4090-4094`（`# tests 656 / # suites 3 / # pass 652 / # fail 4`，mtime 2026-11-08 09:16，`grep -n "^not ok"` 恰为下表同 4 条；665 = 656 + 新增 catalog-semantics 9 项，算术自洽）。复核会话**未跑全量**，按下述分批独立定位（所有命令复核会话实跑；关键行号、日志锚点与两处单文件复跑已于收口会话逐条只读复核/实跑确认），
4 条失败全部归因**同期（2026-11-07 22:30–23:43）未提交改动**，与本任务改动文件无执行路径交集：

### 7.1 失败清单与定位（本会话实跑命令）

> 全量回归入口本身健康，**不是通配符未展开等启动问题**：`npm test` = `node --test --test-concurrency=2 test/*.test.mjs`（`package.json:6`，node v22.22.2）正常载入磁盘全部 **67** 个测试文件并跑出 665 测试（输出乱码仅为 GBK 控制台显示问题，`# pass/# fail` 汇总可读），无需修验收入口。

| 失败测试 | 位置 | 复现命令（本会话实跑） |
|---|---|---|
| AS-05 ② save/load 后 recompile 逐位等价（测试定义 :111，**失败断言 :180**） | `test/engine-c3-as05-serialization.test.mjs:180` | `node --test test/engine-c3-as05-serialization.test.mjs` → **3/4**（收口会话实跑：4 顶层用例 ⓪①②③，仅②败；「66/67」是 §2.1 定向四文件批 49+9+4+5 的合计，**不是本文件用例数**） |
| P17-C ⑹ validate 零错误零警告 | `test/p17c-superstructure.test.mjs:149` | `node --test test/p17c-superstructure.test.mjs test/p17d-antistud-primitives.test.mjs test/p18-60239-full.test.mjs` |
| P17-D ⑵ 白名单反孔变体在官方库真实存在 | `test/p17d-antistud-primitives.test.mjs:81` | 同上 |
| P18 ⑴ 成品模型零错误零警告 | `test/p18-60239-full.test.mjs:24` | 同上 |

其余覆盖（本会话分批实跑，均 0 失败）：`physics-audit/builder/underside-recess/engine-connection-guards` 79/79；
`p16a-c/p17a/p17b` 71/71；`anti-anchor/assets-assembly/catalog-merge/catalog-semantics/core/diff/door-interface×2` 147/147；
`engine-c3-en04/en05/engine-v2/ext-connectors/harness-boost/mechanism/observations/snap-bar-offset/t2-gaps` 92/92。
合计直接重跑 **30/67 个测试文件（459 测试）**，4 条失败全部落在其中；其余 37 文件未逐个重跑（全量输出对本会话仅可见尾段 item 570–657，plan/receipt/MV-01/T2/门体/P0/photo-workbench/P11 各项均 ok）。4 条失败均为确定性断言（core.validate 纯函数 / fs 存在性），且各自在 ≥2 次独立执行中稳定复现，与全量「fail=4」精确吻合，不存在第 5 条隐藏失败的合理空间。

### 7.2 归因证据（每条独立复现，不依赖「文件有同期改动」的推断）

**① AS-05②（floating:p022+…58 件悬空）→ 同期 `core.js`「2026-11-07 连接层统一」**

- 执行路径隔离：失败断言只走 `core.validate`（`src/core/core.js` 零 import、自包含）+ `catalog/parts*.json` + `examples/60239.fixed.brick.json`。最小探针 `.tmpwork/regr-probe/probe-validate-60239fixed.mjs`（仅 import core.js）复现 21 errors 含 `floating:p022+…`——本任务改动文件（cli assets 块、compile.js 诊断消息、assets-v1、docs、tools）均不在模块图内。
- HEAD 对照：`git show HEAD:src/core/core.js` 换入同一探针 → **20 errors、无 floating**，与测试钉住的清单逐条一致。行为改变只来自同期 core.js 未提交编辑（mtime 2026-11-07 23:37，晚于最后一次全绿全量 `out/_npmtest3.log` 21:21 的 652/0）。
- 失败点精确口径：:127/:128 两条 save/load 逐位等价断言（JSON 字节串与 stateHash）**均已通过、未触发**；失败的是 :180 对**原始 fixture 错误集**的 `deepEqual`——冻结基线 20 条 errors（全为 overlap）之外多出第 21 条 `floating:p022+…+p091`（58 件悬浮簇）。按该断言上方注释（:178）「多一条 = 出现新回归」，此失败记为**新回归信号（或几何变更未同步收紧基线）**：既不能写「AS-05② 通过」，也不宜简化为「序列化等价被打破」。
- 性质判定：这是**诚实的更严判据**，不是误报。冻结基线 `60239.fixed` 里 p022(3710) 落在 `at[1]=3.0`（整数格），而新实测目录下 28324 顶凸点在半片层（recompute 解出 `p022 at[1]=2.5`）；旧快径用 `Math.round(pos-0.5)` 整格舍入把半片错位「圆」回去（同期 diff 自述其危害：滑溜、与 state.js 结论分裂），新层如实拒绝该边 → 旧摆位下车顶簇悬空。对照探针：recompute 后只留 p001+p022 二件 `validate` ok=true（连通），raw 摆位则 floating——同目录同引擎，差别只在坐标是否重解。
- **建议（归属同期作者，本任务不代改）**：按该测试自述口径「新几何在旧摆位上查出的全部缺陷逐条钉住」，把 `floating:p022+…`（58 件）与新的 `scattered-parts` 名单（raw 视图实测 27 件，测试现钉 17 件，`test/engine-c3-as05-serialization.test.mjs:199-210` 同样会红）以「28324 半片层实测凸点 × 冻结整数摆位」为由补进钉住清单；不得以放宽判据或改 `KNOWN_BROKEN_SNAP` 方式掩盖。

**② P17-C⑹ / P18⑴（cantilever-single-stud + gravity-topple 2 条 warning）→ 同期 `core.js` 新增物理审计**

- 两个 warning code 在 HEAD `core.js` 中 **0 次出现**（`grep -c gravity-topple / cantilever-single-stud`：HEAD=0/0，工作区=2/6）——即 HEAD 引擎下不可能产生该失败；发出方是同期 23:37 落盘的「结构与接缝审计 / gravity-topple」（opt-in `seamAudit`，p17c:150 显式开启）。
- 审计在其成品模型上检出 2 条**真实**结构发现：`p161↔p162 0 颗凸点扣合、外侧悬臂 3 件（跨 3.1 格）`、`重心水平投影超出地基支撑多边形 0.073 格`。**【本条结论已被推翻——cantilever 是盒宽启发式对人仔竖直腰部接合的必然误判（512/512 组合必报，`docs/60239-minifig-audit-diagnosis.md` §1），gravity 0.073 最终走 `gravity-overhang-uncertain` info 不确定通道（60239 实测 0E/0W/恰 1 条 info），P17-C⑹/P18⑴ 已全绿；见本文 §0 与最终交付文档 §3】**同期新增的 `test/physics-audit.test.mjs` 也把这两个 code 列为**检出期望**（:162 灯笼 v10 单凸点悬臂、:532 gravity-topple 检出+配重归零、:565 bar↔clip 悬挑；:525-529 另以「默认关闭边界」断言锁死默认行为——:528 的 forbidden Set 属该边界断言，**不是**成品禁止项）——该文件单跑 25 测试全过（收口会话实跑 25/25），79/79 为 §7.1 所列 physics-audit/builder/underside-recess/connection-guards 四文件批。p17c/p18 写于审计落盘前（mtime 17:57 / 21:20），作者未回头重跑。
- **建议（归属同期作者）**：修模型不改测试——p161↔p162 换成 ≥2 颗凸点扣合或锁止副；0.073 格重心超界为边际量，微调配重/裁剪即可入支撑多边形。

**③ P17-D⑵（`stud4f1n.dat` 找不到）→ 同期 `ldraw.js` 白名单扩族 × 镜像未同步**

- `src/ldraw/ldraw.js:199-207`（`ANTISTUD_PRIMITIVES` 字面量块，新增整族在 :202-203、同期 diff 加入）把 `stud4f1n/stud4f1s/stud4f2n/stud4f2s/stud4f3n…` 整族加进白名单，但 `catalog/ldraw/` 镜像只有被引用过的文件（`p/stud4f1w.dat` 存在，`stud4f1n.dat` 与 manifest 均无——收口会话 `ls catalog/ldraw/p/ | grep stud4f1n` 0 命中）；同期 17:02 写下的 p17d⑵（:81）逐项断言镜像存在性 → 红。
- **建议（归属同期作者）**：官方库已核实存在 `stud4f1n.dat`（收口会话 `curl -sI https://library.ldraw.org/library/official/p/stud4f1n.dat` 实测 HTTP 200）——首选且唯一正确修复是 `node cli/brickkit.mjs catalog-fetch` 同步镜像、补齐新白名单图元；**不建议**把白名单收敛为「镜像内实测存在」的子集（会丢弃官方合法图元）。

### 7.3 验收状态口径（最终：三条命令三档结果，整体不宣称通过）

- **语义验收 22/22（exit=0）仅覆盖该工具的 22 项点检**（report.json `passed=true`、`checks=22`）：`tools/catalog-semantics-acceptance.mjs` 的 22 项 check 全过，**不等于**全量测试通过或正式产物已验证。
- **定向回归 exit=1**：67 项 66 过 1 败（§2.1）；唯一失败 AS-05② 是「基线错误集多 1 条 floating」的回归信号（§7.2①），**不得写「AS-05② 通过」**。
- **最终全量 exit=1**：665 测试 / 661 通过 / 4 失败。4 条失败身份由磁盘日志锚定——`out/_verify.log` 的 `not ok` 恰为 4 条且与 §7.1 表同名同位（:1573 AS-05②、:2907 P17-C⑹、:2947 P17-D⑵、:2981 P18⑴），均为确定性断言、各 ≥2 次独立复现；最终全量可见尾段 item 570–657 全 ok，与 fail=4 汇总一致。
- **正式产物未迁移（C1，仍待协调）**：`catalog/assets-v1` 原件（index.json + 4609 definitions）未重编译、未重冻结；带新字段的定义只在 `out/catalog-semantics-validation/assets-v1`。「4609 件编译 / verifyStore 通过」仅对影子目录成立，不等于对原件的新验证（report `meta.note` 原文见 §2）。未来正式 `npm run assets:build` 后全库 contentHash 翻转、既有锁需整体重冻结（预期非故障）。**【已过时——C1 已于 2026-11-08 正式执行并重冻结，正式目录已是新字段产物且 4609/4609 verifyStore 通过，见本文 §0】**
- **P6 单位双轨未归一**：definitions 基线 collision.boxes=LDU、overrides=格/片；对照只比 state/boxCount，不宣称盒坐标已可信（report `units.statement` 原文自认；叠加 B2 4740 能力层 9 盒 vs 引擎 1 盒显式 mismatch 与单位双轨 warning——**碰撞盒坐标级一致性未验证**，归 C5 留痕流程）。
- **core 引擎不消费资产覆盖层（C2）**：4740 能力层 9 盒 vs 引擎 partBoxes 1 盒，以显式 mismatch warning 呈现，一期不修。
- **夹具证据数量未断言**：`compile.fixture-evidence-count` 为存在性检查（`tools/catalog-semantics-acceptance.mjs:111`），byAssemble/byCollide 计数只被记录、未被断言（见 §2「结果解释边界」）。

### 7.4 下一步具体修复建议（按归属分工）

1. **归属同期改动作者（修完后全量回归预期转绿）**：
   - AS-05②：按 `test/engine-c3-as05-serialization.test.mjs:178-179` 注释自述口径（「多一条 = 出现新回归…少一条 = 有缺陷被修掉（届时应同步收紧集合）」），把 `floating:p022+…+p091`（58 件）与新的 `scattered-parts` 名单（raw 视图实测 27 件、测试现钉 17 件，:199-210 同样会红）补进钉住清单；或同步收紧 `examples/60239.fixed.brick.json` 冻结摆位。不得以放宽判据或改 `KNOWN_BROKEN_SNAP` 方式掩盖。
   - P17-C⑹ / P18⑴：修模型不改测试——`p161↔p162` 换成 ≥2 颗凸点扣合或锁止副；0.073 格重心超界为边际量，微调配重/裁剪即可入支撑多边形。**【建议不可行、已被否决：人仔接口无「换成 ≥2 颗凸点」自由度，最终以 core 审计不确定通道收口，两条用例已全绿；见本文 §0】**
   - P17-D⑵：`node cli/brickkit.mjs catalog-fetch` 同步镜像、补齐 `stud4f1n.dat` 等新白名单图元（官方库已核实存在，见 §7.2③；不要收敛白名单）。**【已完成：`catalog/ldraw/p/stud4f1n.dat` 现已存在，P17-D⑵ 转绿】**
2. **归属本任务后续（须先协调，不可自行执行）**：C1——执行 `npm run assets:build` 正式重编译 `catalog/assets-v1` 原件并整体重冻结既有锁（预期全库 contentHash 翻转，属预期行为非故障）；迁移后在新产物上复跑 §2 验收入口 22 项点检与 `catalog-semantics` 9/9。**【已执行：实际入口为 `node tools/catalog-migration-shadow.mjs --apply`（自带 S3 重编译，无需另跑 assets:build），备份 `out/catalog-migration-shadow/backup-2026-11-08T08-45-04-187Z`，验收 22/22 与 9/9 均已复跑通过】**
3. **二期（方案 §4「明确不做」）**：P6 单位归一（C5 留痕流程）；C2 core 引擎消费资产覆盖层；bar-clip/pin-hole/axle/rim-tyre/minifig 候选引擎实现。

