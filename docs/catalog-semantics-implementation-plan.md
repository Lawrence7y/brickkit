# 目录语义补全实施方案（catalog-semantics-implementation-plan）

- 日期：2026-11-08；分支：`fix/catalog-verify-hard-errors`
- 版本：**v2（修订版）**。v1 经独立审查（只读复现）后修订：修正 6 处自述失真（F1–F6），处理 4 个阻塞缺陷（P1–P4）与 2 个半阻塞风险（P5–P6）。修订记录见 §9。
- 性质：**实施方案**（只读调查已完成，本文档即为施工依据）。后续按本文切片实际施工。
- 调查范围：`src/core/assets-v1/`、目录生成/编译工具链、builder/validator/assembly/candidates 入口、装配契约夹具、基准样例用件抽样。**未**逐份读取 4609 个 definitions 文件，全库结论来自 `catalog/assets-v1/index.json` 与两个源目录的机器统计 + 少量单件实测命令。
- 本任务只新增本文档，未改动任何其他文件。

---

## 0. 结论速览

| # | 任务口径 | 结论 |
|---|---|---|
| 1 | 能力等级是否在所有入口生效 | **否**。能力三分离字段只在 `assets preflight`（CLI）与 assembly 的 assetLock（版本锁定，非能力语义）两处被消费；`builder.js`、core `validate`、`enumerateCandidates`、`applyActions` 全部直接读原始目录，不看任何能力字段（grep 实测 0 处引用）。 |
| 2 | 逐接口/逐碰撞证据是否丢失 | **是，且断在四处**。① 逐接口证据参数（`fixtureRefs`/`fixtureStats`）虽被 `buildIndex` 传入 `buildDefinition`（index.js:560-561），但 **`buildDefinition` 函数体根本不消费这两个参数，静默丢弃**（index.js:187-324 实读 + 运行时复现：传入后展开 17 个接口 evidence 全空）；② 运行时 `expandConnectorGroups` 的全部 3 个调用点（cli/brickkit.mjs:876、index.js:681、test/assets-assembly.test.mjs:106/115）均不传 opts；③ 无任何夹具输入端；④ 唯一真实逐件证据 `overrides/4740.json` 对 preflight/core/candidates 三处不可达且应用后能力字段不同步。 |
| 3 | `verifiedConnectorTypes` 等字段是否误导 | **是**。3958 件 `state:'measured'` 的零件把全部连接器类型写进 `verifiedConnectorTypes`（违反契约「verified 需有通过的正反用例」）；契约 schema 枚举与生成器产出不一致（schema 缺 `ball/socket`，`minifig` 命名分歧），索引中 2+2+2+3 件越界取值，且该 schema 在 src/cli/test/tools **0 处代码引用**（grep 实测），全库无校验点。 |
| 4 | `occupies:false` 是否被过度解释 | **是**。19 件（12 panel 窗玻璃 + 7 doorframe 门框，实测）仅凭目录声明获得 collide 最高级 `verified`，契约要求 verified 必须有正反用例；该状态还进入 preflight 的 `collideVerified` 统计。引擎口径本身自洽（`partBoxes` 返回空集），错在证据等级词。 |

一期最小实现 = **语义如实化**（A）+ **逐接口证据管道三段接线**（B）+ **G6 限制文档化**（C）+ **基准用件语义缺口报告与正反例**（§3/§5 测试）。**不做** bar-clip/pin-hole 等新配对引擎实现（二期，§6.4）。

---

## 1. 调查证据（全部本会话实测或逐行读取；v2 已按独立审查修正 F1–F6）

### 1.1 能力等级的实际生效面

能力字段（`capabilities.{render,collide,assemble}`）的生产消费者只有两处：

1. **`assets preflight`**（`cli/brickkit.mjs:884-945`）：读 `caps.render/collide/assemble.state` 产出 blockers/gaps，`collide==='verified'` 计入 `stats.collideVerified`（cli/brickkit.mjs:937）；:910-911 对 `collide.state==='inferred'` 一律报 gap `collision-single-box`。
2. **assembly 的 assetLock**（`src/core/assets-v1/lock.js:84-220` + `src/core/assembly-v1/compile.js:638-664`）：锁 revision/contentHash（版本锁定），**不读能力状态**——`assemble.state==='unsupported'` 不会让编译失败。

**不生效的入口（grep 实测 0 引用）**：`src/core/builder.js`（无 capabilit/occupies/assets）、core `validate`（整格占用 core.js:3054-3069、3D 盒检查、`needsExactBoxCheck` core.js:536-544，全按目录实算）、`enumerateCandidates`（candidates.js:38-182，:45 直接取 `cat.parts`；能力缺口只报 `missing-asset` :51 / `untrusted-collision` :124-127 / `unsupported-connector` :150-154 三种运行时实算结果）、`applyActions`、`actions-v1/render-state.js`。

**后果（语义-行为错位，实测）**：`matchesStudAntistud`（candidates.js:401-406）只实现 `top|side + antistud` 与 `ball + socket` 两条配对；ids.js:103-117 契约定义 7 种 mateProfile，其余 5 种（bar-clip、pin-hole、axle、rim-tyre、minifig）在候选枚举一律落 `unsupported-connector`。而 48336（含 bar）等件能力字段显示 `assemble:'measured'`，**没有任何字段告诉调用方「本件只有 stud 通道可走」**。

### 1.2 逐接口证据管道四处断裂（v2 修订：P1）

- **断点①（致命）**：`buildIndex` 确把 `fixtureRefs`/`fixtureStats` 传给 `buildDefinition`（index.js:560-561），但 `buildDefinition`（index.js:187-324 实读）只消费 `profile/sourceType/sourceHashes/datInfo/assembleVerified/revision/overrides/recordedAt/aliases`——**两个 fixture 参数被静默丢弃**。运行时复现：向 `buildDefinition('3020', …, { fixtureRefs:{…}, fixtureStats:{positive:5,negative:3} })` 传入输入后 `expandConnectorGroups` 展开全部 17 个接口，`evidenceRefs 非空或 positive>0 的条数 = 0/17`（本会话实测）。同理 `verifiedParts`（index.js:562）也只进 `assembleVerified` 布尔（有效），但全库无调用方 → `assemble.state:'verified'` 不可达。
- **断点②**：运行时 `expandConnectorGroups` 的 3 个调用点（cli/brickkit.mjs:876、index.js:681 connectorIdMap、test/assets-assembly.test.mjs:106/115）均不传 `opts` → 即使定义里有证据也读不出。
- **断点③**：无夹具输入端（无目录约定、无 CLI 旗标）。
- **断点④**：`overrides/4740.json`（全库唯一真实逐件实测证据：9 盒 + `evidenceRefs:["catalog/ldraw/parts/4740.dat"]` + positiveCases:1/negativeCases:1）对 preflight/core/candidates 三处不可达，且应用覆盖后能力字段不同步（见 §1.5）。
- 索引实测分布：assemble `{measured: 3958, unsupported: 651}`；`evidenceRefs` 全库恒空、`positiveCases/negativeCases` 恒 0。

### 1.3 `verifiedConnectorTypes` 与契约错位

- 生成：index.js:166-174 把「本件全部连接器类型」写入 `verifiedConnectorTypes`，`state:'measured'` 时 note 明说「尚未跑配对夹具，不得宣称 verified」——字段名、字段义、note 三者矛盾。实测索引：1709 件为 `["stud","antistud"]`。
- 契约 schema（`docs/prd-v2/implementation-A/contracts/part-asset.schema.json`）：`$defs.capabilities`（:63-103）下 `collide`（:79-88）与 `assemble`（:89-101）均为 `additionalProperties:false`；`verifiedConnectorTypes` 枚举（:97）为 `stud/antistud/bar/clip/pin/hole/axle/rim/tyre/minifig`——**缺 `ball/socket`，`minifig` 与生成器产出的 `minifig-peg/minifig-socket`（ids.js:91-99）命名分歧**。C 版 schema（:181-194）同构。`capabilityState` 描述明确「**verified 需有通过的正反用例**；measured 有实测来源但未过配对夹具」。
- 实测索引越界取值：`ball:2`（14417、22890）、`socket:2`、`minifig-socket:3`、`minifig-peg:2`。
- **schema 引用面（v2 修正 F6）**：`grep -rn "part-asset.schema" src/ cli/ test/ tools/` → **0 处**（实测）；该文件名只在 docs 目录内出现。即：全库无任何代码按契约校验定义，一期 B3 改 schema 无行为回归面。

### 1.4 `occupies:false` 的过度解释

- 引擎口径自洽：`partBoxes` 对 `occupies===false` 返回 `[]`（core.js:555）；整格占用跳过（core.js:3056）；`illegal-links` 报「无物理基础」（core.js:3348）。
- 能力层过度：`deriveCapabilities`（index.js:136-138）给 collide **最高级 `verified`**。实测全库 collide 分布 `{inferred: 3847, unsupported: 743, verified: 19}`；19 件来自 `catalog/parts-ldraw.json` 的 `occupies:false` 声明，kind 分布实测 **panel 12 + doorframe 7**（doorframe：2529、3854、4133、6237、30045、30046、38320）。契约要求 verified 必须有正反用例，这些件一条都没有；preflight 还把它们计入 `collideVerified`。
- **collide 各状态来源（v2 修正 F1/F2；v3 按复核再修正归因数字）**：
  - `unsupported 743` 归因（按索引 note 实测，v3 复核一致）：`needsManualBoxes` 724 + `bracket 缺 vH/dir` 14 + `partBoxes 抛错` 5。目录侧实测：ext `needsManualBoxes:true` 共 **741 件**（全部无 boxes；其中仅 **2 件**为 bracket，其余归 needsManualBoxes 分支），curated 0 件。A2 第 7 行用 `collision.state==='unsupported'` 兜底，三种来源一并覆盖，不受归因数字影响。
  - `boxes` 多盒件：ext **2245 件全部带 `boxesSource:'ldraw-heightmap'`**（非「无标注」——v1 记述有误）；curated 24 件分布 `ldraw-primitives:8 / 无标注:3 / ldraw-measured-grid8x4:1 / ldraw-boxes:4 / ldraw-heightmap:5 / curated-stepped:1 / inferred:2`。因此 2245 件已正确落入多盒 `inferred` 分支（index.js:140-147），**一期无需为它们改判定**。
  - `collide:'measured'` 分支（index.js:142 要求 `boxesSource==='measured'`）**全库不可达**：两目录均无该取值。`boxesIncomplete` 仅 2 件（60596、60623）。
- **preflight gap 标签失真（v2 修正 F3）**：50745 索引 collide 实测 `{state:'inferred', boxCount:19, note:'多盒分解（boxesSource=ldraw-heightmap）；空腔留空由 validate 的 3D 盒检查负责'}`——**定义与 note 本身正确**，失真仅在 preflight :911 对 `inferred` 一律报 `collision-single-box`（多盒件也被报「单盒」）。一期修的是 gap 判定，不是 note。

### 1.5 覆盖层证据不可达 + 单位错位（4740 案例，逐命令实测）

`catalog/assets-v1/overrides/4740.json`：9 盒分解 + `evidenceRefs:["catalog/ldraw/parts/4740.dat"]` + `positiveCases:1/negativeCases:1`。但：

1. `assets preflight` 不读 overrides：`loadDefinition(dir, id)` 无 `overridesDir`（cli/brickkit.mjs:898；对比 `assets inspect` :863 有传）。实测 preflight 60239 BOM 中 4740 行 `revision:'r1-curated'` 无覆盖后缀，证明未读。
2. `applyOverrides`（index.js:499-534）只替换 `collision` 字段，**不重推导 `capabilities.collide`**。实测 `node cli/brickkit.mjs assets inspect 4740`：`collision.state='measured'`/9 盒，`capabilities.collide={state:'inferred', boxCount:1, note:'…单实心盒…'}`——同一份定义自相矛盾。
3. **单位错位（v2 新增，P6）**：definitions 基线 `collision.boxes` 为 **LDU**（实测 4740 = `[[0,40,0,8,0,40]]`，与 `geometry.bboxLdu` 同口径；契约 collisionBox 描述 :104-110 明文「单位 LDU」），而 overrides/4740.json 的 9 盒为**格/片**单位（实测 `[[0,2,0,0.5,0,2],…]`，覆盖自述「坐标单位：x/z 为格，y 为片」）。`applyOverrides` 原样拷贝 → 应用覆盖后同一 `collision.boxes` 字段两种单位并存（inspect 输出即 9 盒格/片值）。**后果**：A2 只比 state/boxCount 无碍；任何盒坐标级对照会产生 ~20 倍假差；二期 core 消费直接错位。
4. core 引擎不读资产层：`catalog/parts.json` 的 4740 无 `boxes`（实测）；`60239.brick.json` 里 59900 放在 4740 上方 y=1（p165–p168），靠堆叠避开内腔；`meta.allowCollision` 2 组实为 **22889 倒斜面（p011/p012）× 11209 轮胎（wF/wR 系列）**（v2 修正 F5，非窗玻璃）。实测 `node cli/brickkit.mjs validate examples/60239.brick.json --pretty` → `ok:true`、`errors:0`、`info: declared-overlap ×4`。
5. preflight 对 60239 BOM 实测：`passed:true`、52 行全部 `gaps:["collision-single-box","connectors-unverified-by-fixture"]`、`collideVerified:0`——包括持有实测 9 盒覆盖的 4740。

### 1.6 稳定接口 ID 的断点（G6）

- `toCoreCatalog`（index.js:666）**无任何调用方**（grep 实测）；`connectorIdMap`（index.js:678）仅被 `test/assets-assembly.test.mjs:121` 使用。
- assembly 编译自行解析契约 ID（`src/core/assembly-v1/compile.js:224-247` `legacyIndexOf`）：短名 `c<kind>#<i>` 路径（:226-230）按下标直取；契约 ID 路径（:231-246）**只按 LDU 位置 findIndex，无 legacyIndex 兜底**。`expandConnectorGroups` 对同位置重复接口追加 `-b/-c` 后缀（index.js:412），实测复算：`stud-10000-24000-0-b` → 末 3 段 `["24000","0","b"]` → 解析 `[24,0,null]` → 返回 null → compile.js:360/407 报 `unknown-connector`（**显式报错，非静默**）。12622（84 个连接器，index.js:401 注释载明 16 组共面凸点）类件无法用契约 ID 定位接口。
- **v2 修正（P5）**：v1 设想的「剥后缀 + 位置匹配 + legacyIndex 兜底」不成立——兜底只存在于短名路径；剥后缀后同位置重复接口会**静默误指到第一个位置匹配**。一期改为「限制文档化 + 诊断文案 + 回归钉」（见切片 C），真解析（经资产定义 legacyIndex）列为二期并写明改动面。

### 1.7 索引新鲜度与测试基线（实测）

- `staleAssetIndexSources`（lock.js:52）对当前工作区实测返回 `[]`：工作区未提交的 `catalog/assets-v1/`（generatedAt 2026-11-07T08:46Z）与当前源目录哈希一致，是配套再生成的产物。
- `node --test test/assets-assembly.test.mjs` → **49/49 通过（实测 2.5s；v1 记 33.4s 不可复现，v3 更正）**（本会话实跑；基线不 pin `verifiedConnectorTypes` 内容，grep 0 处——A1 语义修正不破红线）。
- `git status --porcelain` 实测 **4824 条**（v1 记 4822，正常漂移，施工时以实时为准）：definitions 4609 + index.json 等配套；`src/core/assets-v1/`、`actions-v1/`、`assembly-v1/`、`test/assets-assembly.test.mjs`、两份 part-asset.schema.json **均干净**（git status 实测复核）。

---

## 2. 现有 vs 缺失清单

**现有且有效**（一期不动其行为，只补语义）：
1. 能力三分离推导与 ST-02 单测（index.js:125-176；test/assets-assembly.test.mjs:78-96）。
2. 紧凑连接器分组 + 稳定 ID + legacyIndex 映射 + 去重后缀（index.js:340-415；ST-03 单测）。
3. assetLock 严格拒绝 + 索引过期检测（lock.js；ST-01 单测 7 组负例；`staleAssetIndexSources` 实测有效）。
4. 覆盖层白名单 + baseRevision 拒绝（index.js:499-534；ST-01 单测）。
5. `assets compile/inspect/preflight/verify/index` CLI 与 `verifyStore` 全库哈希自检（store.js:125-143）。
6. 装配编译运行时接口守卫（compile.js:293-307、:357-361、:406-413 显式 `unknown-connector`/`unverified-interface`）与候选引擎父件碰撞/截断/无解区分（EN 系列单测）。
7. 2245 件 ext 多盒的 `boxesSource:'ldraw-heightmap'` 标注链路（F2 修正后确认：多盒推断判定本身已如实）。

**缺失（一期范围）**：
- G1 能力等级在 `preflight` 之外的语义落地；`measured` 无「哪些类型真能扣」字段。
- G2 逐接口证据管道四处断裂（§1.2 断点①②③④）。
- G3 `verifiedConnectorTypes` 命名误导 + 契约枚举错位 + 新字段与 `additionalProperties:false` 冲突（P4）。
- G4 `occupies:false` → `verified` 证据等级越权；`collide:'measured'` 不可达；preflight 多盒件 gap 标签失真。
- G5 覆盖应用后能力字段不同步；preflight 不读覆盖；覆盖证据对引擎不可达（4740）。
- G6 后缀契约 ID 不可解析（当前为显式报错，缺文档化与诊断提示）。
- G7 基准用件（79 种）无汇总语义缺口报告。
- G8 覆盖碰撞盒单位双轨（P6）：无单位标注、无一致性检查。

---

## 3. 当前用件语义缺口报告（口径 4，实测汇总）

基准样例（`examples/cottage|mecha|60239|lantern.reconstructed.v9|demo-ext-part`）合并用件 **79 种**；频次 Top：3062b×32、3023×31、3004×20、3010×18、3024×15、3005×12、3023b×9、3020×8、3037×8、3941×8、3710×7、3022×6、3065×6、4073×6、22885×6、48336×6、54200×6、11208/11209×4（轮）、15573×4、50745×4、63868×4、4740×2、59900×2 …

抽样件在资产索引中的语义状态（实测）：

| 件 | conn | assemble.state | verifiedConnectorTypes | collide.state/boxCount | 语义缺口 |
|---|---|---|---|---|---|
| 3023b | 4 | measured | [stud,antistud] | inferred / 1 | 「measured 未过夹具」无逐接口证据位（G2） |
| 48336 | 5 | measured | [stud,**bar**,antistud] | inferred / 1 | **bar 类型候选枚举必落 unsupported-connector（实测 §3 场景 B），字段无提示** |
| 22885 | 8 | measured | [stud,antistud] | inferred / 1 | — |
| 54200 | 1 | measured | [antistud] | inferred / 1 | — |
| 50745 | 6 | measured | [stud,antistud] | inferred / **19**（note 已正确标「多盒分解」） | **仅 preflight gap 标签失真（collision-single-box）** |
| 15573 | 3 | measured | [stud,antistud] | inferred / 1 | — |
| 4073 | 2 | measured | [stud,antistud] | inferred / 1 | — |
| 4162 | 8 | measured | [antistud] | inferred / 1 | — |
| 4740 | 2 | measured | [stud,antistud] | inferred / 1（覆盖后 measured/9 盒，格/片单位） | **覆盖证据三处不可达 + 能力不同步 + 单位双轨（G5/G8）** |
| 87087 | 3 | measured | [stud,antistud] | inferred / 1 | SNOT 面级区分无逐接口维度（G2） |

全库统计（实测）：assemble `{measured:3958, unsupported:651}`；collide `{inferred:3847, unsupported:743, verified:19}`；render `{inferred:4387, measured:222}`；`verifiedConnectorTypes` 取值分布 stud:2278 / antistud:2780 / hole:792 / axle:617 / pin:160 / tyre:85 / rim:78 / clip:70 / bar:48 / minifig-socket:3 / ball:2 / socket:2 / minifig-peg:2。

**正反例设计（施工时新增 `test/catalog-semantics.test.mjs`；N3/N4/N6/N7 为 v2 修订版）**：
- 正例 N1：3024→3001 顶扣候选仍全绿（回归锚，复用 enumerateCandidates）。
- 正例 N2（P2 修复断言）：`applyOverrides` 应用 4740 覆盖后 `capabilities.collide.state==='measured' && boxCount===9`，与 `collision` 一致。**只断言 state/boxCount，不断言盒坐标**（P6 单位双轨下坐标级断言会假红）。
- 正例 N3（v2 修订，F3）：preflight 对 50745 不再报 `collision-single-box`（gap 判定改为：`state==='inferred' && boxCount===1` 才报，或改报 `collision-proxy-inferred` 准确标签）。**不断言 note 文本**——实测今天 note 已正确，是空断言。
- 反例 N4（v2 修订，P3；场景经本会话实测校准；v3 补 B-3 固定子件号）：**48336 作父件** + `request.parentConnectorIds:['cbar#2']` + **`childPartId:'3023'`（必须固定——实测同一父件无过滤 count 随子件变：3023→16、3024→8、3020→72、3001→72、3022→40、3710→32，不固定则测试作者任选子件即红）**（实测 48336 接口清单：studs=`top#0,top#1,bar#2`、receptors=`antistud#0,antistud#1`）→ `count===0`、`noSolutionReason==='unsupported-connector'`、`noSolutionDetail` 含 `'bar/antistud'`、`capabilityGaps[0].kind==='unsupported-connector'`。正例对照：同一父件同一子件（3023）无过滤 → `count===16`（实测），证明 count=0 确由 bar 过滤隔离所致。**严禁为迁就本断言修改 candidates 的无解上报规则**（会打破 EN 系列与 assets-assembly 红线）。
- 反例 N5：2494（occupies:false 窗玻璃）collide 状态为新的声明档 `assumed` + `collisionDeclared:true`（非 verified），`partBoxes` 仍返回空（引擎口径不变，实测 `[]`）。preflight 层断言（`collideVerified` 不再计入声明豁免件）**对新编译产物执行**——60239 BOM 不含任何 occupies:false 件（实测 19 件均不在其中），故该断言由验收脚本在 `out/` 独立编译目录 + 含 2494 的合成 BOM 上跑；单元测试只断言能力推导层与引擎层。
- 回归钉 N6（v2 修订，P5）：带 `-b` 后缀的契约 ID 经 `legacyIndexOf` → 显式 `unknown-connector`（钉住今天行为，防止未来「剥后缀静默误指」回归）；短名 `c<kind>#<i>` 路径仍可解析。
- 证据位 N7（v2 修订，P1；v3 按不泛化规则细化；B1 三段接线后才能通过）：夹具文件 `catalog/assets-v1/fixtures/3020.json`——**8 个顶凸点（`ctop#0..#7`）× 正例（child 3001，引擎出解）+ 8 × 负例（child 11209 轮胎，引擎拒配 `top/tyre`）**，全部由 `fixtures.js` 经真实 `enumerateCandidates` 执行后才记账 → compile `--fixtures` 后断言：① 定义顶层含 `fixtureEvidence`（8 个接口键 positive/negative ≥1）；② `assets inspect --expand 3020` 该 8 接口 `positiveCases/negativeCases/evidenceRefs` 非空（**不传 opts 也成立**，因 expand 默认读 definition.fixtureEvidence）；③ `capabilities.assemble.verifiedConnectorTypes` 含 `stud`（8/8 顶凸点全覆盖，符合「全部接口都有正+负」规则）、未接夹具的 `antistud` 如实不在其中，`assemble.state` 维持 `measured`；④ 未接夹具的对照件保持 0/0（不虚报）；⑤ 反向钉：声明 `positive` 但引擎实跑无解的 case 必须被记 mismatch 警告且**不计数**（不能仅凭输入 JSON 宣称通过）。
- 接线断言 N8（A3；v3 按漂移④更正措辞）：preflight 60239 中 4740 行 `revision !== 'r1-curated'`（带覆盖后缀；实测后缀格式为 `+A/TaskA-2026-10-26@2026-10-26T00:00:00.000Z`，即 index.js:528 的 `+author@recordedAt`，并非字面「+override」），证明 :898 已读 overrides。

---

## 4. 最小实现切片（一期，兼容优先）

> 原则：只改**资产层与 CLI assets 面**；不碰 `src/core/core.js`、`builder.js`、目录源文件与 4609 份 definitions 的手工内容（重编译属产物再生，§6 C1）；不静默改写既有证据文件（overrides/4740.json，§6 C5）。

### 切片 A：能力语义如实化（src/core/assets-v1/index.js）

- **A1 `deriveCapabilities` 修正**：
  - `occupies===false` → collide 状态改 `assumed`（schema 枚举已有该档），note 明写「声明性豁免：引擎碰撞空集（core.js:555），非实测」，新增 `collisionDeclared: true` 标记（置于 collide 对象内，schema 增补见 B3/P4）；
  - assemble 新增 `placeableConnectorTypes`（v3 修正 B-2：**= `connectorTypes ∩ {stud,antistud,ball,socket}`，与 verified 解耦**——字段义是「引擎实际实现了配对、本件这些类型真能被候选引擎扣合」（candidates.js:401-406：top|side×antistud、ball×socket），**不得因未验证就清空**；按 v2 的 `verifiedConnectorTypes ∩ …` 字面实现会让 3958 件 measured 的 placeable 恒空、§2 G1 目标落空）与 `connectorTypes`（如实列出全部类型）；
  - `verifiedConnectorTypes`（v3 细化）：仅由 B1 夹具证据产生，且**只收录「该类型的全部接口都有 ≥1 正且 ≥1 负」的类型**——接口级证据不得泛化成整类通过；`assemble.state` 仅当**全部类型**都被夹具验证（或调用方显式 `verifiedParts`）才升 `verified`，部分验证保持 `measured` 并在 verifiedConnectorTypes 里如实列出已验证类型、note 点名未验证类型。`state:'measured'` 且无任何夹具类型时 `verifiedConnectorTypes` 置空。基线单测不 pin 该字段内容（grep 实测 0 处），不破红线。
  - collide note 按实际盒数生文（当前实现已满足：多盒 note 即「多盒分解」，单盒 note 才说「单实心盒」——F3 修正后无需再改 note 生成）；ext 2245 件多盒 `inferred` 判定维持不变（F2 修正后确认已如实）。
  - **PART_SCHEMA_VERSION 升 `1.1.0`（v3 补，归属切片 A/B1）**：新增 `fixtureEvidence`/`connectorTypes`/`placeableConnectorTypes`/`collisionDeclared` 字段的定义属 schema 1.1；`contentHashOf` 对新增字段自动参与哈希，contentHash 翻转由字段本身导致、**与版本号无关**（lock.js 不读 PART_SCHEMA_VERSION，唯一消费点 loadDefinition 主版本检查 index.js:652-657，主版本仍为 1 不触发拒绝）。
- **A2 覆盖应用后重推导（P2 修订：补输入映射）**：`applyOverrides` 应用 `fields.collision` / `fields.connectors|connectorGroups` 后重推导能力。规范化 definition **没有** kind/vH/dir/occupies/boxesSource/needsManualBoxes 原始字段（definitions/4740.json 实测结构证实），直接复用 `deriveCapabilities(definition)` 必然错（`def.boxes` undefined → else 分支 → 4740 仍 inferred/1 盒）。新增独立 helper `deriveCapabilitiesFromDefinition(definition)`（不动 build 时 `deriveCapabilities(def, ctx)` 签名），映射表：

  | deriveCapabilities 输入 | 从规范化 definition 取值 |
  |---|---|
  | `hasDat` | `definition.geometry.kind === 'ldraw-mesh'`（即 `geometry.assetRef` 存在） |
  | `connectorCount` | `connectorCountOf(definition)` |
  | `connectorTypes` | `connectorTypesOf(definition)` |
  | `def.occupies===false` | `definition.collision.occupiesVolume === false` |
  | `def.boxes`（多盒） | `definition.collision.boxes`（**只取 length 参与 state/boxCount，不做坐标级解释**——P6 单位双轨） |
  | `boxesSource==='measured'`（→measured 分支） | `definition.collision.evidence.grade === 'measured' && definition.collision.complete !== false` |
  | `def.boxesIncomplete` | `definition.collision.complete === false`（→ limitations 原样） |
  | `needsManualBoxes` / bracket 缺参 / partBoxes 抛错 | `definition.collision.state === 'unsupported'`（保留原 note） |

  **实现注意（v3 补，漂移⑥）**：helper 必须**镜像 build 时 `deriveCapabilities` 的分支嵌套**（index.js:136-156）——`occupiesVolume:false` 与 `state:'unsupported'` 先判，多盒分支内部的 `measured` 判定（`evidence.grade==='measured' && complete!==false`）必须在「`boxes.length>0`」分支**之内**；若按映射表行序字面实现会先落「多盒 boxes」分支，4740 仍会得到 `inferred`/9。4740 案例走第 6 行（多盒分支内的 measured 行）→ `measured`/9 盒，N2 通过。
- **A3 preflight 读覆盖**（cli/brickkit.mjs:898）：`loadDefinition(dir, id, { overridesDir: path.join(dir, 'overrides') })`，与 inspect :863 同参；`stats.collideVerified` 仅统计非声明豁免的 verified（occupies:false 不再虚增）。接线断言 = N8。

### 切片 B：逐接口证据管道三段接线（P1 修订——v1 的「现成参数」前提不成立）

- **B1 编译端消费与持久化**：`assets compile` 增 `--fixtures`（默认扫描 `catalog/assets-v1/fixtures/<partId>.json`，格式 `[{ interfaceId|legacyIndex, mate:'positive'|'negative', evidenceRef, recordedAt, recordedBy }]`）→ 聚合传入 `buildIndex` → **`buildDefinition` 新增消费**（补上断点①）：
  - 证据嵌入定义顶层 `fixtureEvidence: { [connectorBaseId]: { refs, positive, negative } }`（只对有夹具的件存在，体积可控）；
  - `capabilities.assemble.verifiedConnectorTypes` 改为「`fixtureEvidence` 中 positive≥1 且 negative≥1 的接口所属类型」，全部类型入 `connectorTypes`；**执行语义（任务红线）**：夹具 case 不按输入 JSON 宣称，由新增模块 `src/core/assets-v1/fixtures.js` 逐条交给真实候选引擎 `enumerateCandidates` 执行——正例必须真的出解（count≥1）、负例必须真的无解（count=0），执行结果与声明不符记 buildWarning 且**不计入证据**；类型级收录沿用 A1 的「全部接口都有正+负」规则，不得单接口泛化。**`assemble.state` 在部分接口获夹具后取值（v3 补，漂移⑦）**：保持按 A1 规则——全部类型验证才 `verified`，部分验证维持 `measured` 且只把已验证类型列入 `verifiedConnectorTypes`（与既有 note「除已列入 fixture 的类型外不得宣称 verified」:172 语义一致）。
  - 运行时（补断点②）：`expandConnectorGroups` 默认读 `definition.fixtureEvidence`（键用 `c.baseId || c.id` 兼容去重后缀），`opts.fixtureRefs/fixtureStats` 保留为覆盖入口——3 个既有调用点**零改动**即生效。
  - **contentHash 取舍（断点③）**：夹具证据**参与** contentHash（与 index.js:43-50 既有保守取舍一致：验证声明变了就该重冻结锁；「不参与并加进 index.js:52 VOLATILE」方案否决——那会让旧锁悄悄核验新验证声明）。后果：加任一夹具 → 全库 contentHash 变 → 既有 assetLock 全部失配，须重编译重冻结，并入 C1 协调与 §8.3① 预期输出。**v3 澄清（漂移⑤）**：contentHash 翻转由新增字段（fixtureEvidence 等）直接导致，与 PART_SCHEMA_VERSION 数值无关；版本升 1.1.0 只是 schema 演进标记（lock.js 不读它）。
- **B2 审计出口（P6 修订）**：`assets inspect` 已能输出逐接口 `verification`（--expand）；新增 `assets audit <model|bom>`：对用件集合输出「能力状态 × 引擎实算盒数 × 覆盖层」三对照差异表。**一期几何对照只比 boxCount/shape/state（单位无关）**，并显式输出单位标注：`definitions 基线 collision.boxes = LDU`、`overrides 现存条目 = 格/片`（P6）；发现同字段双单位时出 warning 而不做数值换算对照（换算需先解决 C5 单位归一，避免 20 倍假差）。
- **B3 契约对齐（P4 修订 + v3 补第 4 处 B-1——共四处增补）**：两份 `part-asset.schema.json`（implementation-A/C）同步：
  - `verifiedConnectorTypes` 枚举补 `ball/socket`，`minifig` 拆为 `minifig-peg/minifig-socket`；
  - `collide.properties` 增 `collisionDeclared`（boolean）；
  - `assemble.properties` 增 `connectorTypes`、`placeableConnectorTypes`（两数组同枚举）；
  - **`partDefinition.properties` 增 `fixtureEvidence`（v3 补，B-1：B1 在定义顶层新增该键，两版 partDefinition 均 `additionalProperties:false` 且白名单固定，漏改则 4609 份带证据定义全库违规——与 P4 同构）**；顺手补 `collision.properties.complete/limitations`（buildDefinition :298 已产出该字段，schema 漏列属既有越界，preflight :910 读它）；
  - 均加在既有对象内部（`$defs.capabilities` 与 `partDefinition` 自身 `additionalProperties:false` 不动，只扩 properties 白名单）；schema 当前无代码引用（F6），改动无行为回归面。compile 尾部对**全部定义**做轻量自检（`verifiedConnectorTypes ⊆ connectorTypes`、`placeableConnectorTypes ⊆ {stud,antistud,ball,socket}`、类型取值无越界枚举），越界进 `buildWarnings`。

### 切片 C：G6 限制文档化 + 诊断提示（P5 修订——v1「剥后缀」方案作废）

- **不剥后缀**：剥掉 `-b/-c` 后按位置匹配会对同位置重复接口**静默误指第一个**（契约 ID 路径无 legacyIndex 兜底，compile.js:231-246 实读；兜底只存在于短名路径 :226-230）。
- 一期只做三件小事：① `legacyIndexOf`（compile.js:224-247）对「末段为去重后缀（`-[a-z]{1,2}$` 且剥后可解析）」的契约 ID 在返回 null 的同时，让 :406-413 / :357-361 的 `unknown-connector` 诊断文案点名「带去重后缀的契约 ID 不解析，请用短名 `c<kind>#<i>` 或唯一位置 ID」——只改诊断消息，不改判定行为；② `docs/prd-v2/implementation-A/contracts/api.md` 文档化限制（candidates/fixtures 产出均为短名，实测 candidates.js:189-191/:286 不产契约 ID，无产出端改造需求）；③ N6 回归钉。
- **二期可选（真解析）**：`compileToLegacy`/`validateAssembly` 增可选 `assetsDir|assetIndex` 参数，经 `connectorIdMap` 的 legacyIndex 精确解析同位置重复接口——改动面：compile.js 新参数 + 两处透传 + 夹具更新，**超出「仅此函数」范围**，故不入一期。v1「改动仅此函数 + 单测」的范围声明作废。

### 明确不做（二期候选）

- bar-clip/pin-hole/axle/rim-tyre/minifig 的候选引擎实现（一期只做「如实标注不可走」）。
- core 引擎消费资产覆盖层（4740 内腔进 core 需目录 boxes 归属协调，§6 C2）。
- overrides/4740.json 的单位归一（LDU 化）——属改既有证据文件，见 §6 C5。
- `toCoreCatalog` 死导出清理。

---

## 5. 施工顺序与文件归属（可独立实施的边界）

| 步 | 文件（M=需改） | 归属判定（git status 实测） |
|---|---|---|
| 1 | `src/core/assets-v1/index.js`（M：A1/A2/B1 + B3 尾部自检） | 干净，本切片独占 |
| 2 | `src/core/assets-v1/fixtures.js`（**新增**：B1 夹具加载与真实执行） | 新文件，无冲突（v3：store.js 的 buildOpts 本就整体透传 buildIndex，实测无需改 store.js） |
| 3 | `cli/brickkit.mjs` assets 块内（M：A3 + audit 子命令 + --fixtures 旗标） | ⚠️ 用户已改（photo/scaffold/auto-step 区）；仅在 case 'assets' 内增量，改前先 diff 该块 |
| 4 | `src/core/assembly-v1/compile.js`（M：仅 C 的诊断消息，判定行为不变） | 干净，本切片独占 |
| 5 | `test/catalog-semantics.test.mjs`（新增，N1–N8） | 新文件，无冲突 |
| 6 | `docs/prd-v2/implementation-A|C/contracts/part-asset.schema.json`（M：B3 四处增补 + 枚举） | 干净（schemas 未被任何工作流修改），小增量 |
| 7 | `docs/prd-v2/implementation-A/contracts/api.md`（M：C 的接口 ID 限制说明） | 干净，纯文档 |
| 8 | `catalog/assets-v1/fixtures/`（**新增**：小批真实可执行夹具） | 新子目录，不与 C1 的 definitions/index 改动冲突 |
| 9 | `tools/catalog-semantics-acceptance.mjs`、`docs/catalog-semantics-delivery.md`（**新增**：可重复验收入口与交付说明） | 新文件，无冲突；全库编译走 `out/catalog-semantics-validation/assets-v1` 独立目录（不改写 `catalog/assets-v1` 原件，C1 仍需协调后才可执行 `npm run assets:build`） |
| 不碰 | `src/core/core.js`、`builder.js`、`catalog/parts.json`、`parts-ldraw.json`、`tools/gen-parts-catalog.mjs`（用户 50745 回修中）、`src/core/photo-convert.js`、`tools/session-serve.mjs`、`src/viewer/*`、`examples/*photos*.json`、`docs/数据格式.md`、`catalog/assets-v1/overrides/4740.json`（一期不改写） | 用户/其他工作流或既有证据归属 |

---

## 6. 冲突清单（与其他活动工作流/工作区改动）

- **C1（必须协调）**：工作区已有配套再生成且未提交的 `catalog/assets-v1/`（index.json + 4609 definitions，generatedAt 2026-11-07）。切片 A/B 改语义后需 `npm run assets:build`（= `assets compile --force`，package.json:13）重写全部 4609 定义 + 索引。**不得静默执行**：施工前确认用户当前 diff 已落库或明示接受覆盖；重编译 diff 限定在 `capabilities/collision/verification/fixtureEvidence/connectorGroups 元数据` 字段，先抽样（3001/4740/50745/12622）对比再全量。**附加效应（v2 补充）**：`PART_SCHEMA_VERSION` 升 1.1.0 + 夹具证据参与 contentHash → 全库 contentHash 变化 → **既有 assetLock 全部失配**，需整体重冻结（见 §8.3① 预期输出）。
- **C2（边界）**：`catalog/parts.json`、`parts-ldraw.json`、`tools/gen-parts-catalog.mjs` 正被用户修改（50745 轮拱 antistud 回修）。一期只在资产层如实标注；core 层内腔多盒（4740 进引擎）留二期。
- **C3（低风险增量）**：`cli/brickkit.mjs` 用户已改但未触及 assets 块；切片 A3/B2 增量行如与后续用户改动撞行，以 assets 块内小步提交规避。
- **C4（明确避开）**：会话服务（tools/session-serve.mjs）、查看器页面（src/viewer/*）、照片基准（examples/*photos*.json、docs/development-photo-benchmark-inventory.md 口径）、自动修订核心（src/core/photo-convert.js、observations.js）不属于本任务，一律不写。
- **C5（新增：证据文件留痕）**：`catalog/assets-v1/overrides/4740.json` 是既有逐件实测证据（作者 A/TaskA-2026-10-26），且其 9 盒为格/片单位、与 definitions 基线 LDU 口径并存（P6）。一期**不改写该文件**；A2/B2 只按 state/boxCount（单位无关）工作。如需单位归一（LDU 化），必须走留痕流程：新增一条覆盖条目记录修正原因与换算依据、更新 author/recordedAt，或与证据作者协调后整体替换——列入二期与 C1 一起协调。

## 7. 前序工作流方案检查记录

- `docs/development-photo-loop-plan.md` **不存在**（`find docs -name` 实测无结果）——按任务要求记录。
- 存在且已读：`docs/development-photo-benchmark-inventory.md`（2026-11-08，纯盘点：无 CI 配置、`npm test` 66 个测试文件 `--test-concurrency=2`、node v22.22.2 ≥ engines 22.13.0、qa_run.mjs chromium 探测路径与 CHROMIUM_PATH 条件）——与本文验收条件一致，不冲突。
- 历史账本（引用其结论，不改写）：`docs/扩充目录失效边界.md`（30 件五连实测：可用 14 / 仅几何 14 / 不可用 2）、`docs/扩充目录修复-P0P1.md`（2026-10-25：ext 目录补 1466 条连接器条目——「目录有 bar/clip/pin/hole/axle 而候选引擎不支持」错位的源头，本文 G1 与其互补）。

---

## 8. 验收（后续脚本可直接执行）

### 8.1 快验收（每步改完即跑，≈35s）

```bash
node --test test/catalog-semantics.test.mjs        # 新增语义测试（N1–N8）
node --test test/assets-assembly.test.mjs          # 基线 49/49（本会话实跑通过，实测 2.5s；v1 记 33.4s 不可复现）
```

- 环境条件：node ≥ 22.13（本机 v22.22.2 实测）；仓库根执行；无网络/浏览器依赖。
- 红线：能力语义改动不得打破 ST/AS/EN 既有断言（尤其 ST-02 能力三分离、ST-01 覆盖/锁负例）。

### 8.2 全量回归（统一脚本执行）

```bash
npm test    # node --test --test-concurrency=2 test/*.test.mjs（66 文件）
```

### 8.3 最强适用验收（切片完成、冲突 C1 协调后）

```bash
# ① 全库重编译 + verifyStore 哈希自检（退出码 0 = 4609 份定义与索引逐条哈希一致）
npm run assets:build
#    预期输出（v2 补充；v3 澄清漂移⑤）：
#    - 新增字段（fixtureEvidence/connectorTypes/placeableConnectorTypes/collisionDeclared）参与 contentHash → 全库 contentHash 变化
#      （contentHash 翻转由字段本身导致，与 PART_SCHEMA_VERSION 数值无关；版本升 1.1.0 仅为 schema 演进标记，lock.js 不读它），
#      既有 assetLock 全部失配，需按新索引重冻结（C1 协调范围，属预期而非故障）；
#    - stats.byCollide 中 verified 仅剩真实夹具件（一期初建夹具前可为 0，如实即可，不得为凑数造夹具）；
#    - buildWarnings=0；verify.problemCount=0。

# ② 覆盖接线 + 同步断言（N2/N8）
node cli/brickkit.mjs assets inspect 4740
#    断言 capabilities.collide.state='measured' 且 boxCount=9，与 collision 一致（只比 state/boxCount）
node cli/brickkit.mjs assets preflight examples/60239.bom.json
#    断言 4740 行 revision 带 '+override' 后缀（:898 已读 overrides）、不再报 collision-single-box；
#    occupies:false 件不再计入 collideVerified

# ③ 语义-行为对齐断言（N4 对应）
node cli/brickkit.mjs assets inspect 48336
#    断言 assemble.connectorTypes 含 'bar' 而 placeableConnectorTypes 不含 'bar'

# ④ 索引新鲜度（防过期核验）
node --input-type=module -e "import{staleAssetIndexSources as s}from'./src/core/assets-v1/lock.js';import fs from'node:fs';console.log(JSON.stringify(s(JSON.parse(fs.readFileSync('catalog/assets-v1/index.json','utf8')),process.cwd())))"
#    期望 []（本会话实测基线即为 []）

# ⑤ 装配回归（含 C 切片诊断消息改动不破坏行为）
node --test test/engine-c3-as05-serialization.test.mjs test/engine-connection-guards.test.mjs
```

- 环境条件：①②③④ 纯 Node 无浏览器；`assets compile` 全库写盘需数分钟量级（store.js 带 Windows EBUSY/EPERM 重试 store.js:16-35），Windows 下避免并行触发杀毒扫描；⑤ 与 8.1 同条件。`tools/qa_run.mjs` 与本切片无关；若统一脚本要跑它，需先 `node build.mjs` 且 chromium 探测仅 Linux 路径 + `CHROMIUM_PATH`（tools/qa_run.mjs:6），Windows 已回落 playwright 自带 chromium（盘点文档 §3 实测）。

### 8.4 验收红线（不可伪造）

- 不允许通过改契约 schema 放宽 verified 定义、或给 occupies:false 件补假夹具来「达标」；verified 只能由真实正/负配对夹具产生（契约 capabilityState 描述原文）。
- 不得为迁就 N4 改 candidates 的无解上报规则；不得为通过 N2 断言在 A2 做盒坐标级伪造换算（P6 单位问题必须走 C5 留痕流程）。
- 重编译 diff 超出 §6 C1 声明字段范围 → 视为越权改写，立即停手上报。

---

## 9. 修订记录（v2）

| 项 | v1 记述 | v2 修正（依据） |
|---|---|---|
| P1 | B1 称 fixture 参数为「现成参数（index.js:560-561）」 | 实测 `buildDefinition` 静默丢弃该输入（0/17 接口带证据）；B1 重写为三段接线（消费持久化 / expand 默认读 definition / contentHash 取舍） |
| P2 | A2「按同 ctx 重算」 | 规范化 definition 无 kind/boxes/boxesSource 原始字段，直接复用必错（4740 仍 inferred/1）；补 `deriveCapabilitiesFromDefinition` 映射表（evidence.grade→measured 等） |
| P3 | N4「48336 作子件 → unsupported-connector」 | 实测作子件场景不成立（v2 会话记 count=42/noSolution=none；v3 复核同参实测 count=64，会话间漂移，仅叙事失真、不影响结论）；v2 已改为 48336 作父件 + `parentConnectorIds:['cbar#2']` → count=0/'bar/antistud'（v3 复核实测一致；实测接口清单 studs=top#0,top#1,bar#2、receptors=antistud#0,#1；v3 补：子件固定 3023，B-3） |
| P4 | B3 只改枚举 | 两份 schema collide/assemble 均 `additionalProperties:false`（A 版 :79-101 实读）；B3 补 collisionDeclared + connectorTypes/placeableConnectorTypes 属性增补 |
| P5 | 切片 C「剥后缀 + legacyIndex 兜底，仅此函数」 | 兜底不存在于契约 ID 路径，剥后缀会静默误指；改为限制文档化 + 诊断文案 + N6 回归钉，真解析列二期并写明改动面 |
| P6 | 未发现 | 4740 基线 LDU（`[[0,40,0,8,0,40]]`）vs 覆盖格/片（`[[0,2,0,0.5,0,2],…]`）实测并存；A2/B2 只按 state/boxCount；单位归一列 C5 留痕流程 |
| F1 | 「needsManualBoxes 0 件」 | 实测 ext 741 件（全无 boxes）；unsupported 743 = needsManualBoxes 724 + bracket 19（索引 note 归因） |
| F2 | 「2245 件 boxes 全部无 boxesSource 标注」 | 实测 ext 2245 件全部 `ldraw-heightmap`；curated 24 件分布如 §1.4；一期不为这 2245 件改判定 |
| F3 | 「50745 note 仍写单实心盒」 | 实测 note 已正确标多盒分解；失真仅在 preflight gap 标签；N3 改为只断言 preflight 行为 |
| F4 | 「19 件 kind 全部 panel」 | 实测 panel 12 + doorframe 7（列表见 §1.4） |
| F5 | 「allowCollision 处理窗玻璃、info 2 条」 | 实测 22889(p011/p012)×11209(wF/wR)、validate 60239 info `declared-overlap ×4`、errors 0 |
| F6 | 「schema 仅 apply.js 注释提及」 | 实测 src/cli/test/tools 对 part-asset.schema 引用 0 处（该文件名仅 docs 内出现） |
| 补充 | — | §8.3① 补 contentHash/锁失配预期输出；N8 补 preflight revision 后缀接线断言；改动总数记 4824（实时漂移以施工时为准） |

## 10. 施工修订记录（v3，2026-11-08）

独立复核（只读复现）确认 v2 的 P1–P6/F1–F6 修复真实闭环后，提出 2 处新阻塞、1 处欠规格与 7 处记述性漂移；本节为按其修订后的施工口径，切片实现以本节为准：

| 项 | v2 记述 | v3 修正（依据） |
|---|---|---|
| B-1（阻塞） | B3 只增补 collide/assemble 内部三处属性 | 两版 schema `$defs.partDefinition` 同为 `additionalProperties:false` 且白名单固定（实测 19 键），B1 在定义顶层新增 `fixtureEvidence` 必须同步增补 `partDefinition.properties.fixtureEvidence`（第 4 处），否则带证据定义全库违规 |
| B-2（阻塞） | A1 `placeableConnectorTypes = verifiedConnectorTypes ∩ {stud,antistud,ball,socket}` 且 measured 时 verified 置空 → 3958 件 placeable 恒空，§2 G1 落空 | 改为 `placeableConnectorTypes = connectorTypes ∩ {stud,antistud,ball,socket}`，与 verified 解耦；字段义=「引擎实现了配对、本件这些类型真能扣」（candidates.js:401-406 实读） |
| B-3（欠规格） | N4 正例对照 `count===16` 未固定子件号 | 实测同参 count 随子件变（3023→16、3024→8、3020→72、3001→72、3022→40、3710→32）；N4 固定 `childPartId:'3023'` |
| ① | §1.4/§9 记 unsupported 743 = needsManualBoxes 724 + bracket 19；ext 741 件中 17 件 bracket | 复核实测：724 + bracket 14 + partBoxes 抛错 5；ext 741 件中 bracket 仅 2 件。A2 第 7 行按 `collision.state==='unsupported'` 兜底不受影响 |
| ② | §9 P3 记「作子件 count=42」 | 同参复现实测 64（会话间漂移，仅叙事；P3 结论本身已改为父件口径，不受影响） |
| ③ | §1.7/§8.1 记 49/49 耗时 33.4s | 49/49 本会话复跑确认，实测 2.5s；33.4s 不可复现，已更正（无害） |
| ④ | N8 记 revision 带「+override」后缀 | 实测后缀格式为 `+author@recordedAt`（index.js:528），断言改写为 `revision !== 'r1-curated'` |
| ⑤ | C1/§8.3① 记「PART_SCHEMA_VERSION 升 1.1.0 → contentHash 变」但五个切片无一认领升版 | 升版写入 A1/B1 清单（新增字段的 schema 演进标记）；contentHash 翻转由新增字段直接导致、与版本号无关（lock.js 不读版本号） |
| ⑥ | A2 映射表按行序字面实现会先落多盒分支，4740 仍 inferred/9 | A2 补实现注意：helper 镜像 build 时 index.js:136-156 分支嵌套（measured 判定在多盒分支内部） |
| ⑦ | B1 未写明部分接口获夹具后 `assemble.state` 取值 | 补：全部类型验证才 `verified`，部分验证维持 `measured` 且只列已验证类型（与 :172 既有 note 语义一致） |
| 补充 | — | ① verified 收录规则细化为「该类型全部接口都有 ≥1 正且 ≥1 负」，接口级证据不得泛化成整类通过（任务红线）；② 夹具 case 必须经真实引擎执行后记账，声明与执行不符记 buildWarning 不计数（任务红线「不能仅凭输入 JSON 宣称通过」）；③ preflight 对 `collision-single-box` 的 gap 判定改为 `state==='inferred' && boxCount===1`，多盒 inferred 改报 `collision-proxy-inferred`，`assumed` 报 `collision-declared-assumed`；④ `collision.properties.complete/limitations` 顺手补进 schema（buildDefinition :298 已产出、preflight :910 已消费，属既有越界）；⑤ 施工产物一律落 `out/catalog-semantics-validation/`，不重写 `catalog/assets-v1` 原件（C1 仍需协调） |
