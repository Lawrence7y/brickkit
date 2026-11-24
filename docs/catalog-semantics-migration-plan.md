# 目录语义迁移与单位归一实施方案（catalog-semantics-migration-plan）

- 日期：2026-11-08；分支：`fix/catalog-verify-hard-errors`；环境：node v22.22.2 / win32 x64 / Git Bash
- 性质：**实施方案**（本任务只读调查 + 本文档；未改动任何代码、目录或锁）。后续按本文切片施工。
- 前序：`docs/catalog-semantics-implementation-plan.md`（v3，一期方案）、`docs/catalog-semantics-delivery.md`（一期交付，§4 列明三项打开边界：C1 正式产物未迁移、P6 单位双轨未归一、C2 core 引擎不消费覆盖层）。本文是这三项的二期施工方案。
- 调查范围：`src/core/assets-v1/`（index/ids/lock/store/fixtures）、`src/core/core.js` partBoxes/boxesCollide、`src/core/assembly-v1/compile.js` 锁消费、`src/manual-v2/workflow.js`、`cli/brickkit.mjs` assets 块、`tools/gen-parts-catalog.mjs` + `src/ldraw/ldraw.js` 测量管线、`catalog/assets-v1/` 全部非 definitions 文件 + definitions 抽样 dry-run、4740 官方 `.dat` 几何复算、冻结锁全库清点。**未**逐份人工阅读 4609 个 definitions（机器全量对比，见 §1.3）。
- 红线遵守：本文不覆盖 4609 份定义、不改锁、不写 `catalog/parts*.json`；几何分析脚本全部落在仓库外临时目录（`C:\Users\Administrator\AppData\Local\Temp\bk-4740-*.mjs`），仓库内只有本文档一个新增文件。

---

## 0. 结论速览

| # | 问题 | 结论（全部本会话实测） |
|---|---|---|
| 1 | 格/片→LDU 换算规则是否唯一明确 | **是，但有三套帧**。资产层权威规则：`LDU_x/z = 格×20`、`LDU_y = 片×8`、**角点原点**、1e-6 取整（`ids.js:13-22` 常量与 `gridToLdu`；`index.js:426-430` buildDefinition 对 `partBoxes` 输出的既有换算）。core 目录 `def.boxes` 的输入帧是**中心原点**（x/z −hx..hx，y 片自格底），实测 `partBoxes` 对同一定制盒两种写法返回不同世界坐标（§1.1 表）。混用即「改标签几何仍错」。 |
| 2 | 4740 覆盖条目能否只做单位归一 | **不能**。`overrides/4740.json` 的 9 盒按权威规则换算后：盒顶 16 LDU 超出官方实测总高 12 LDU（`catalog/ldraw/verification.json` 4740 `measured.y=12`，本会话 `bboxFromText` 复算一致 `[-20,-4,-20]..[20,8,20]`）；四种候选 y 锚点下网格采样实体覆盖率均为 79.4%–98.5% 未覆盖（§1.2）；仓库权威测量管线 `decomposeHeightMapChecked` 对 4740 返回 `boxes:[]`（子格采样粒度不足以分解 2×2 圆碟）。该 9 盒是手工分解，**换算只能修标签，修不了几何**。 |
| 3 | 正式资产原件相对源/生成器有无自定义差异 | **definitions 零手工差异**。用当前 HEAD 代码在内存重建 4609 份定义与磁盘逐一对比：除 19 件 `occupies:false` 件的 `collision.state 'verified'→'assumed'`（一期 A1 的预期语义修正）与预期易变字段（schemaVersion/recordedAt/contentHash/capabilities 新字段/fixtureEvidence）外，**其余字段逐件一致**；`git diff` 抽样（4740）确认磁盘改动只有 source.sha256/recordedAt/contentHash。唯一人工证据文件是 `overrides/4740.json`（独立覆盖层，编译不写入）。 |
| 4 | 正式重编译的影响面 | 实测影子重建（`buildIndex` + `--fixtures`）：4609 份 contentHash **全部翻转**（0 不变），全部 revision 不变（`r1-curated`/`r1-extracted`）；byCollide `{inferred:3847, unsupported:743, assumed:19}`、byAssemble `{measured:3958, unsupported:651}`、buildWarnings=0；3020 获 8 接口 fixtureEvidence、`verifiedConnectorTypes:['stud']`。manifest 近期 +115 行（同期镜像扩充）但 **4740 等全部 222 件 per-part sha 零变化**（HEAD 对比实测），定义级 assetRef 不受影响；只使 `index.sourceHashes.geometry` 过期。 |
| 5 | 冻结锁清单（重冻结范围） | 两处**冻结**：① `docs/prd-v2/implementation-A/contracts/fixtures/*.assembly.brick.json` 9 份（锁 3001:`a5012a1e…`、3020:`77c69ac6…`，逐份实测枚举）；② `examples/60239/60239.build.plan.json` 5 个 taskPackages 内嵌锁共 **47 个件号**。动态自愈（不需迁移）：`manual-v2/workflow.js:59-80` 每次现取索引；`test/assets-assembly.test.mjs`/`test/catalog-semantics.test.mjs` 用 `buildAssetLock` 现算。重编译后 revision 全部不变 → 只报 `asset-lock-hash-mismatch`，不报 revision-mismatch。 |
| 6 | 是否需要单独集成步骤 | **需要**。S3（正式重编译）+ S4（重冻结两处锁）必须一个集成窗口原子完成：中间态（新定义 + 旧锁）会让 9 份契约夹具与 60239 计划锁全部进入 `asset-lock-hash-mismatch` 失败态。S1/S2 可先行（影子目录 + 覆盖层数据迁移，不碰原件）。 |

---

## 1. 调查证据（本会话实跑/实读）

### 1.1 三套坐标帧与换算规则（全部实测锚定）

| 帧 | 使用者 | x/z | y | 原点 | 证据 |
|---|---|---|---|---|---|
| **A：core 目录输入帧**（`def.boxes`） | `catalog/parts*.json` 的 `boxes` 字段 → `core.js:558-566` | 格 | 片（`y0*PLATE` 转内部） | **中心**（x/z ∈ −hx..hx；y 自零件格底 0 起） | 本会话实测：`def.boxes=[[0,2,0,0.5,0,2]]` → `partBoxes` 返回 `{x0:1,x1:3,z0:1,z1:3}`（整体 +1 格）；`[[-1,1,…]]` → `{x0:0,x1:2}`（回到角点位） |
| **B：core 引擎输出帧**（`partBoxes` 返回值） | validate / audit / buildDefinition 输入 | 格 | 片 | **角点**（0..sx；与默认分支 `{x0:0,x1:2}` 实测一致） | 本会话实测 4740 默认单盒 `{x0:0,x1:2,y0:0,y1:1,z0:0,z1:2}` |
| **C：资产定义帧**（`definitions/*.json` 的 `collision.boxes`、`geometry.bboxLdu`） | assets inspect/preflight/audit、未来坐标级对照 | LDU（=格×20） | LDU（=片×8） | 角点（B 帧的 ×20/×8 像） | `ids.js:13-22`（`LDU_PER_STUD=20, LDU_PER_PLATE=8, gridToLdu` 1e-6 取整）+ `index.js:426-430`（`b.x0*LDU_PER_STUD … b.y0*LDU_PER_PLATE …`）；4740 基线 `[[0,40,0,8,0,40]]` 实测 |

推论（施工必须写进代码注释与测试）：
- **覆盖条目（格/片角点）→ 定义基线（LDU 角点）**：纯 ×20/×8，无偏移。这正是 `index.js:426-430` 的规则，换算函数必须复用 `ids.js` 的 `gridToLdu` 语义（x/z×20、y×8、1e-6），不得另写一套。
- **资产层 → core 目录桥接（若未来做 C2）**：必须重定帧 `x_core = x_ldu/20 − size[0]/2`、`z_core = z_ldu/20 − size[1]/2`、y 片不变。**直接把 LDU 值或角点格值抄进 `def.boxes` 会让代理整体平移 +hx/+hz 格**——2×2 件即偏 1 整格，这是「只改标签而几何仍错」的最典型形态（本会话 def2/def3 实测证明）。
- 引擎碰撞容差属于格/片帧（`boxesCollide` 的 0.04 格/0.10 片，`core.js:714`）；LDU 帧对照须换算为 0.8 LDU / 0.8 LDU（与 `DEFAULT_PROFILE.collisionEpsLdu: 0.8` 同值，`index.js:50-52` 注释已声明该换算来源）。

### 1.2 4740 覆盖条目几何复核（核心发现：换算 ≠ 几何正确）

`catalog/assets-v1/overrides/4740.json`（作者 A/TaskA-2026-10-26）：9 盒，自述「坐标单位：x/z 为格，y 为片」，用途是让 59900 雪糕筒坐进 4740 内腔而不误报 overlap。逐条核对结果：

1. **官方几何（repo 权威）**：`bboxFromText`（`src/ldraw/ldraw.js:108`）实测 4740.dat 全量 bbox `min[-20,-4,-20] max[20,8,20]`——与覆盖条目自述「x/z ±20 LDU，y −4..8」一致，与 `catalog/ldraw/verification.json` 4740 `measured {x:40,y:12,z:40}` 一致（`status: stud-offset`，凸点 +4 LDU）。总高 **12 LDU = 1.5 片**。
2. **权威规则换算表（A→C，×20/×8 角点，y=0 取定义基线格底）**——这是旧条目的确定性「LDU 像」，作为证据链的 before 记录：

   | 盒 | 格/片（现值） | LDU（权威换算） | 备注 |
   |---|---|---|---|
   | 1 | [0,2, 0,0.5, 0,2] | [0,40, 0,4, 0,40] | 满幅底板 |
   | 2 | [0,2, 0.5,0.75, 0,0.6] | [0,40, 4,6, 0,12] | |
   | 3 | [0,2, 0.5,0.75, 1.4,2] | [0,40, 4,6, 28,40] | |
   | 4 | [0,0.6, 0.5,0.75, 0.6,1.4] | [0,12, 4,6, 12,28] | |
   | 5 | [1.4,2, 0.5,0.75, 0.6,1.4] | [28,40, 4,6, 12,28] | |
   | 6 | [0,0.6, 0.75,2, 0.6,1.4] | [0,12, 6,**16**, 12,28] | 盒顶 16 LDU > 实测总高 12 |
   | 7 | [1.4,2, 0.75,2, 0.6,1.4] | [28,40, 6,**16**, 12,28] | 同上 |
   | 8 | [0.6,1.4, 0.75,2, 0.6,0.8] | [12,28, 6,**16**, 12,16] | 同上 |
   | 9 | [0.6,1.4, 0.75,2, 1.2,1.4] | [12,28, 6,**16**, 24,28] | 同上 |

   （现值列与 `overrides/4740.json` 逐字节一致。）
3. **几何忠实度（本会话网格采样，方法与局限如实声明）**：仓库外脚本解析 4740.dat + 全部子件/图元（512 三角形，bbox 与 repo `bboxFromText` 完全一致），沿 x 轴 2D 射线奇偶判内外，1 LDU 步长采样：实体 4110 点。四种候选换算（基线锚 ×8 / 顶锚翻转 ×8 / 基线锚 ×4 / 顶锚翻转 ×4）下，**盒未覆盖实体 90.7% / 79.4% / 98.5% / 88.0%**，盒内虚空 97.3% / 94.0% / 99.2% / 93.0%；盒 3/4/5/7/9 在全部四种换算下均采到 0 实体点；盒 6–9 顶面在基线锚下超界 4 LDU。**结论对锚点选择不敏感：9 盒布局与官方实体严重不符**。方法局限：射线采样在曲面/棱边有 1e-5 抖动，绝对数字有误差；因此 S2 要求用更强的逐盒证据重测（§4 S2），本文数字是「不能直接换算收编」的判定依据，不是验收阈值。
4. **仓库权威分解管线对 4740 无能为力**：按 `tools/gen-parts-catalog.mjs:569-655` 同参调用 `heightMapColumns(sub:2)` + `decomposeHeightMapChecked`（`src/ldraw/ldraw.js:374/529`）实测：4 格 `top=1/bottom=0.25/floor=0`（子格中心采到中央基柱即记满高），`boxes:[]`、coverage null——即自动管线会**保持单实心盒**（把内腔封死，59900 内腔摆放将回到 3 处 overlap 假阳性）。覆盖条目的人工分解因此不可被管线替代，但必须按 1.2.3 的证据标准重做。
5. **覆盖条目自带的 `verification` 块（positiveCases:1/negativeCases:1）从未被引擎执行过**：core 引擎不读覆盖层（C2），`assets audit` 实测 4740 能力层 9 盒 vs 引擎 `partBoxes` 1 盒的 mismatch warning 已在现 CLI 显式呈现（cli/brickkit.mjs:1018-1020）。其两条 fixtures 断言（59900 不报/3001 报）在覆盖盒口径下没有可复核的执行器——S2 必须补上真实执行的夹具（§4 S2 正反例），不得沿用该块的声明。

### 1.3 正式资产原件 vs 源/生成器：自定义差异盘点（全量 dry-run 实测）

- 方法：`buildIndex(process.cwd(), { fixturesDir:'catalog/assets-v1/fixtures' })` 内存重建（**不落盘**），对 4609 份与磁盘逐一深对比；剔除预期易变字段（schemaVersion/recordedAt/contentHash/capabilities.assemble 新字段/verifiedConnectorTypes 内容/collisionDeclared/fixtureEvidence）后比较剩余结构。
- 结果：**4609 份中仅 19 份存在剩余差异，全部是 `collision.state: 'verified'→'assumed'`**（2494、2529、30045、30046、30321、3762、38320、3854 等，即 12 panel + 7 doorframe 的 occupies:false 件，一期 A1 的预期修正；2494 逐字段抽样证实）。**没有发现任何手工编辑的定义**。
- `git diff` 抽样（4740.json）：磁盘改动仅 `source.sha256`（parts.json 变更联动）、`recordedAt`、`contentHash` 三处——是 2026-11-07 那次配套重编译的产物，与 `git status` 的 4609 个 M 一致。
- 结论：正式迁移**不涉及「保留手工定义内容」问题**；需要保留的既有修改只有两类：① 工作区已重编译未提交的 definitions/index（S3 重编译会自然继承，源哈希不变则语义不变）；② `overrides/4740.json`（唯一人工证据文件，S2 走留痕链保留）。

### 1.4 锁机制与冻结锁清单（重冻结范围实证）

- **锁判定**：`lock.js:84-220 checkAssetLock` 全部拒绝式（`asset-lock-missing/-empty/-incomplete/-revision-mismatch/-hash-missing/-hash-mismatch/-unknown-part/-profile-mismatch/-index-stale`）；`staleAssetIndexSources`（`lock.js:52-70`）比对 4 个源文件哈希。消费点：`assembly-v1/compile.js:608`（装配源 0.3 校验，错误直接进 errors）。
- **contentHash 的翻转机制**：`contentHashOf`（`index.js:66-81`）把 `source.sha256`（**整份** parts.json/parts-ldraw.json 文件哈希）纳入每份定义 → 任一源文件改一字节，全库 4609 份 contentHash 全变（`index.js:60-65` 注释自述为有意的保守取舍）。本会话影子重建实证：**4609 全翻、0 不变、revision 全不变**。
- **冻结锁清点（逐份实测）**：
  1. `docs/prd-v2/implementation-A/contracts/fixtures/*.assembly.brick.json`：9 份带 `assetLock`（assembly-minimal、negative-double-placement、negative-inventory-double-consume、negative-missing-asset、negative-missing-reference、negative-placement-cycle、negative-recursive-template、negative-unknown-connector、positive-component-instance），锁 3001:`a5012a1e…` + 3020:`77c69ac6…`（negative-missing-asset 仅 3001）；`indexVersion:"1.0.0"`（该常量一期未升，重编译后不变 ✓）。
  2. `examples/60239/60239.build.plan.json`：5/5 taskPackages 内嵌锁，合计 **47 个件号**（11303、3626b、73200、76382、4740、59900、2412a、3023b、54200、11208、11209、15207、18892、22889、2420、2431、2432、27263、28324、29119、29120、3002、3010、3020、3021、30414、3069b、32059、34103、35480、3666、3710、4162、43722a、43723a、47456、50745、52107、57783、60477、73081、85984、87609、93273、93606、98138、98281）。
  3. `fixtures-report.json` 实测只含 `assetLock` 字样引用、无锁哈希，不需要迁移（施工时复核一次）。
  4. **动态（不需迁移）**：`manual-v2/workflow.js:62-80 buildAssetLockFromCatalog` 现取索引（缺件抛错不造假锁）；`test/assets-assembly.test.mjs:234-302`、`test/catalog-semantics.test.mjs` 全部经 `buildAssetLock` 现算，无冻结哈希字面量（grep 实测）。
- **当前已存在的过期态（非本迁移造成，须在集成窗口前知会）**：`staleAssetIndexSources` 现报 `catalog/ldraw/manifest.json` 过期（recorded `a863b0a0…` vs current `ba87d42f…`；manifest +115 行为同期镜像扩充，per-part sha 零变化实测）。即**今天**任何带 `repoRoot` 的锁核验都会报 `asset-lock-index-stale`。S3 重编译后该过期自动消除。

### 1.5 toCoreCatalog / core 消费路径现状

- `toCoreCatalog`（`index.js:901-906`）：仍是**死导出**（src/cli/test/tools grep 实测 0 调用方，与一期方案 §1.6 一致）。它返回的 `parts` 是 `mergeCatalogParts` 原条目（格/片帧），**不含**覆盖层、也不做单位转换——即使被接线也不会带来几何。二期若做 C2 桥接，正确入口不是它（见 §4 S5 的接线点）。
- core 引擎真消费链：CLI 构建 `cat`（`mergeCatalogParts`，core.js:129-…）→ `partBoxes(p, def)`（core.js:554）**只认目录条目原字段**（`def.boxes` 中心帧 / kind 分支）；`needsExactBoxCheck`（core.js:536-544）对带 `boxes` 的件强制精确多盒检查。**引擎没有任何读取 `catalog/assets-v1/` 的路径**（grep 实测）。
- 资产层消费链：`loadDefinition(dir, id, { overridesDir })`（index.js:864-894，inspect:873 / preflight:909 / audit:983 三处同参读覆盖）→ `applyOverrides`（index.js:694-739，白名单 + baseRevision 链 + A2 能力重推导）→ `assets audit` 与 `partBoxes` 输出做 **state/boxCount 级对照**（cli/brickkit.mjs:989-1025，P6 双轨下明确不做坐标级换算——本迁移 S5 解除该限制的前提就是 S2 归一完成）。
- 覆盖层落盘路径：`writeAssetStore`（store.js:41-93）**只在显式传 `opts.overrides` 时写覆盖**（:71-75），CLI compile 不传 → **`assets compile --force` 不会动 `overrides/`**（保护既有证据的既有行为，S2/S3 依赖此边界）。

### 1.6 影子重建的确定性预期（S1 的对照基线，本会话实测）

`buildIndex` + `fixturesDir:'catalog/assets-v1/fixtures'`（= 施工命令 `assets compile --fixtures` 的内存等价）：
- 4609 份；`schemaVersion` 全部 `1.0.0→1.1.0`；contentHash 4609 全翻、revision 全不变；
- stats：byCollide `{inferred:3847, unsupported:743, assumed:19}`（verified 清零，一期 A1 预期）、byAssemble `{measured:3958, unsupported:651}`、sourceType `{extracted:4395, curated:214}`、buildWarnings=0；
- 3020：`fixtureEvidence` 8 键、`verifiedConnectorTypes:['stud']`、state 维持 `measured`（B1 预期）；4740：`connectorTypes:['stud','antistud']`、`placeableConnectorTypes:['stud','antistud']`、`verifiedConnectorTypes:[]`（无夹具时如实为空——**旧定义里该字段是全部类型**，属一期 A1 的语义收紧，S1 差异报告必须把它列为预期差异而非漂移）；
- 无 `--fixtures` 的裸 `npm run assets:build`（package.json:13 现状 = `assets compile --out catalog/assets-v1 --force`，**不带 --fixtures**）会丢掉 3020 的夹具证据——S3 必须改脚本行或用显式命令（§4 S3）。

---

## 2. 目标与非目标

**目标**：① 覆盖层单位归一（P6/C5）：格/片→LDU，逐条证据留痕，覆盖规范升版；② 正式迁移（C1）：`catalog/assets-v1` 原件按一期语义重编译 + 哈希自检；③ 锁重冻结（不能静默接受失配）：两处冻结锁在集成窗口内按新索引重生成并留 diff 审查记录；④ 引擎接线最小改动：单位声明进 `applyOverrides`、`assets audit` 升级为坐标级对照、C2 桥接给出精确帧换算与可执行正反例（本期以 opt-in 影子验证落地，不改 core.js）。

**非目标（继续挂账，归属不变）**：core.js 消费覆盖层的常驻行为改动（C2 完整版）；bar-clip/pin-hole/axle/rim-tyre/minifig 候选引擎；`toCoreCatalog` 死导出清理（本文只记录其不适用）；子件方向逐接口夹具归账。

---

## 3. 覆盖规范 v2（单位声明 + 留痕格式）

现覆盖条目无版本、无单位声明（4740 只有自述文本）。v2 规范（写入 `overrides/<id>.json` 条目级字段）：

```jsonc
{
  "spec": "brickkit-asset-override@2",          // 新增：条目规范版本；缺省=legacy@1（只读兼容）
  "partId": "4740",
  "baseRevision": "r1-curated",                 // 不变：applyOverrides 既有链式拒绝机制（index.js:700-703）
  "supersedes": {                                // 新增：留痕链——被取代的既有证据不删除、只指向
    "archive": "overrides/_archive/4740.TaskA-2026-10-26.json",
    "author": "A/TaskA-2026-10-26",
    "recordedAt": "2026-10-26T00:00:00.000Z",
    "reason": "单位双轨（P6）归一 + 几何重测（见 evidence.units 与 evidence.mesh）"
  },
  "fields": {
    "collision": {
      "units": "ldu",                            // 新增：'ldu' | 'grid-plate-corner'（legacy 兼容值）
      "shape": "boxes", "state": "measured",
      "boxes": [[…]],                            // 一律 LDU 角点帧（§1.1 C 帧）
      "evidence": { "grade":"measured", "method":"…", "evidenceRefs":[…], "recordedAt":"…", "recordedBy":"…" }
    }
  },
  "reason": "…", "author": "…", "recordedAt": "…"
}
```

规则（S2 实现，全部落在资产层，不碰 core.js）：
1. **applyOverrides 增加单位守卫**（`index.js:694-739` 内，约 20 行）：`fields.collision.units` 缺失 → 按 `grid-plate-corner`（legacy 值）处理并原样应用（现行为，4740 旧条目在迁移窗口内不炸）；`units:'ldu'` → 原样应用；`units:'grid-plate-corner'` 显式声明 → **应用前用 `gridToLdu` 语义逐盒换算为 LDU**（复用 `ids.js:19-22`，禁止第二套换算实现）。`_archive/` 子目录不在 `loadDefinition` 读取路径上（它只读 `overrides/${partId}.json`，index.js:874），归档天然失效。
2. **legacy 条目不再新增**：规范生效后，缺 `spec` 字段的新覆盖条目在 `buildIndex` 尾部自检（B3 同位）出 buildWarning `override-missing-spec`，不静默。
3. **能力重推导不变**：A2 的 `deriveCapabilitiesFromDefinition` 只取 boxes.length（P6 结论保持），单位换算对它是透明的。

---

## 4. 分阶段迁移切片（S1→S5）

> 原则：S1/S2 完全不碰 `catalog/assets-v1/{index.json,definitions}` 原件与任何锁；S3+S4 是唯一需要原子集成的窗口；S5 依赖 S2 完成后才允许坐标级对照。

### S1 影子重建与逐件差异审查（不动原件）

- 新增 `tools/catalog-migration-shadow.mjs`：调 `buildIndex`（`--fixtures` 同参）到 `out/catalog-migration-shadow/assets-v1`，输出机读差异报告 `shadow-diff.json`：逐件分类 {schema-version, capabilities-new-fields, verified-types-tightened, collision-assumed(19 清单), fixture-evidence(3020), content-hash-flip, **unexpected**}。`unexpected` 非空 → 停，上报（§1.3 实测当前为空）。
- 人工审查命令（§7 A 组）。归档 old index（`cp catalog/assets-v1/index.json out/catalog-migration-shadow/index.before.json`）供 S4 diff。

### S2 覆盖层单位归一 + 4740 几何重测（C5 留痕流程）

1. **归档**：`git mv` 不可用（覆盖文件未跟踪与否以现场为准）→ 复制 `overrides/4740.json` → `overrides/_archive/4740.TaskA-2026-10-26.json`（字节级原样，sha256 记入新条目 evidence）。
2. **重测**：用 `src/ldraw/ldraw.js` 图元管线（`trianglesFromText`/`instanceWorldBox`，必要时提高 heightmap `sub` 粒度或直接逐盒采样）对 4740 重做 9 盒级以上的分解，**每盒记录网格证据**（采样点数、实体占比、依据的 .dat 图元行）；产出 LDU 角点帧盒集。允许的结果有两种，都算如实： faithful 多盒（内腔留空、外壁/基柱覆盖 ≥ 既有 60239 用例需求），或如实降级为单盒 + `complete:false` 标注（此时 59900 内腔摆放回到 overlap 假阳性，须在 60239 侧另行处理——不得为凑通过放宽）。
3. **写新条目**：按 §3 v2 格式重写 `overrides/4740.json`（`spec@2`、`units:'ldu'`、`supersedes` 指向归档、`evidence.mesh` 记录方法与逐盒数据、`author`/`recordedAt` 更新）。
4. **真实执行的正反例夹具**（新增 `catalog/assets-v1/fixtures/4740.json`，格式对齐 `fixtures/3020.json`；执行器为资产层盒比较器——core 不读覆盖盒，夹具不能假装引擎跑过）：
   - **正例 P1**：59900 立于 4740 中央凸点（连接器扣合合法）× 59900 的 `partBoxes` 盒集 vs 4740 新覆盖盒集 → **零重叠**（这是覆盖条目存在的目的，必须真实执行）；
   - **反例 N1**：3001 与 4740 实体共位（如 3001 底面贴 4740 盒顶但水平侵入外壁区间）→ **必须报重叠**（防「把代理掏空到位」的假阴性后门）；
   - **反例 N2（引擎口径回归钉）**：同一 3001 共位摆位经 `core.validate` 仍报 overlap（core 单盒口径不变，钉住引擎行为未被本迁移悄悄改变）。
5. **applyOverrides 单位守卫**（§3 规则 1）+ `test/catalog-semantics.test.mjs` 增补：4740 inspect 的 `collision.boxes` 全部为 LDU 值域断言（如 max ≤ 12 LDU + bbox 一致性）；legacy 兼容（构造一个 grid-plate-corner 显式声明条目断言换算正确）；缺 spec 新条目出 buildWarning。
6. **全库唯一性核对**：确认 `overrides/` 除 4740 外无其他条目（本会话实测仅 1 份）——若有新增，逐条走同样流程，不得批量盲转。

### S3 正式迁移 C1（集成窗口第一步）

前置条件（全部满足才可执行）：同期 core.js 四条失败测试修复落地或明示带红集成；`catalog/parts*.json` 与 `catalog/ldraw/manifest.json` 的同期改动已落盘（否则编译即过期，`staleAssetIndexSources` 非空）；S1 差异报告 `unexpected=[]`；S2 完成。

- **改 `package.json:13`**：`"assets:build": "node cli/brickkit.mjs assets compile --out catalog/assets-v1 --force --fixtures"`（**补 `--fixtures`**，否则 3020 证据丢失——§1.6 实测）。
- 执行 `npm run assets:build`（重写 index.json + 4609 definitions + profiles；**不触碰 overrides/**，store.js:71-75 既有边界）。预期输出对齐 §1.6（assumed=19、buildWarnings=0、verify.problemCount=0）。
- 产物差异审查（§7 C 组）：diff 限定在「capabilities/collision.state(19 件)/verification/fixtureEvidence/schemaVersion/contentHash/recordedAt」；**definitions 文件集合必须不变**（无新增/消失件号文件）。

### S4 锁重冻结（集成窗口第二步，与 S3 同窗原子完成）

1. **前置取证**：S3 落盘后立即对两处冻结锁跑 `checkAssetLock`（§7 D-1），输出**必须**呈现逐件 `asset-lock-hash-mismatch`——这是「锁确实冻结过、且新索引确实翻转了哈希」的实证，作为重冻结依据存档（不得跳过直接改文件）。
2. **重冻结**：
   - 9 份契约夹具：仅替换 `assetLock.parts[].contentHash`（revision 不变，实测已证）——用 `buildAssetLock(index, [partId…], profileId)`（lock.js:226-239）现算后逐字段回填；
   - `examples/60239/60239.build.plan.json` 5 个 taskPackages：同法按各包 `inventory` 件号集重算回填；
   - `indexVersion` 字段不变（`ASSET_INDEX_VERSION` 仍 '1.0.0'，实测一期未升）。
3. **diff 审查红线**：`git diff` 两处只允许出现 contentHash 值变更；出现 revision/profileId/结构变化 → 停，上报。
4. **不能静默接受失配**：重冻结后 §7 D-3 必须 0 error；任何遗留 mismatch 属于漏改件号（如 plan 中 47 件之外的隐藏锁），按同流程补冻，禁止放宽 checkAssetLock。

### S5 引擎接线最小改动（C2 第一步：显式对照 + opt-in 桥接验证）

- **S5a（正式接线，入 CLI）**：`assets audit`（cli/brickkit.mjs:966-1043）在全部用件覆盖条目均为 `units:'ldu'`（或无覆盖）时，升级为**坐标级对照**：引擎 `partBoxes` 输出（B 帧）×20/×8 → LDU 角点帧，与定义生效盒逐盒比对，容差 0.8 LDU（§1.1 推论三）；仍存在双单位条目时维持现 P6 warning（S2 后应为零）。4740 的能力层 9 盒 vs 引擎 1 盒 mismatch **如实保留**（C2 完整版未做，不得消失也不得假绿）。
- **S5b（opt-in 桥接验证，不出常驻行为）**：影子脚本把 4740 新覆盖盒按 §1.1 帧换算（x/z −hx/hz、y 片不变）注入临时目录条目 `def.boxes`，跑 `core.validate` 合成模型（4740+59900 正例 / 4740+3001 反例），验证 §1.2 的重测盒在真引擎帧下同样满足 P1/N1——这是「单位归一后几何真的对」的最终对账。**不改 core.js、不改 parts.json**；若通过，C2 完整版（常驻消费）另行立项，接线点即 S5b 验证过的帧换算 + `mergeCatalogParts` 后处理位。
- **toCoreCatalog 结论**：不接线、不删除（超出本任务授权；死导出清理留待独立小切片）。

---

## 5. 文件归属表（M=改，N=新增）

| 切片 | 文件 | 操作 | 归属判定 |
|---|---|---|---|
| S1 | `tools/catalog-migration-shadow.mjs` | N | 新文件，无冲突 |
| S1 | `out/catalog-migration-shadow/` | N（git 忽略产物） | 无冲突 |
| S2 | `catalog/assets-v1/overrides/4740.json` | M | 一期明确「不改写」的既有证据，**本期按 C5 留痕流程改写，须先归档** |
| S2 | `catalog/assets-v1/overrides/_archive/4740.TaskA-2026-10-26.json` | N | 归档，不被 loadDefinition 读取 |
| S2 | `catalog/assets-v1/fixtures/4740.json` | N | 新夹具，与一期 3020.json 同目录不同件 |
| S2 | `src/core/assets-v1/index.js` | M（applyOverrides 单位守卫 + buildIndex 尾部 legacy-spec 自检，约 30 行） | ⚠️ 一期刚改过（未提交 +255 行）；增量须先 diff 该文件现状，只追加不重写 |
| S2 | `test/catalog-semantics.test.mjs` | M（追加单位/几何断言） | 一期新增文件，追加用例 |
| S3 | `package.json` | M（1 行：assets:build 补 `--fixtures`） | 干净 |
| S3 | `catalog/assets-v1/index.json`、`definitions/*.json`(4609)、`profiles/*.json` | 再生成 | C1 主体；集成窗口内执行 |
| S4 | `docs/prd-v2/implementation-A/contracts/fixtures/*.assembly.brick.json`（9 份） | M（仅 contentHash） | 契约夹具，集成窗口内 |
| S4 | `examples/60239/60239.build.plan.json` | M（5 处 taskPackages.assetLock.parts[].contentHash） | ⚠️ examples 归属用户资产，重冻结属数据修复；执行前在集成窗口声明 |
| S5a | `cli/brickkit.mjs` assets audit 块 | M | ⚠️ assets 块一期刚改过；同 S2 纪律 |
| S5b | `tools/catalog-migration-shadow.mjs`（扩展） | M | 影子脚本内，不出常驻行为 |
| 收尾 | `docs/catalog-semantics-migration-plan.md`（本文）、`docs/catalog-semantics-delivery.md`（二期交付段） | N/M | 纯文档 |
| 不碰 | `src/core/core.js`、`src/core/assets-v1/lock.js`、`store.js`、`ids.js`、`catalog/parts*.json`、`catalog/ldraw/**`、`src/core/assembly-v1/compile.js`、查看器/照片链路 | — | 同期修复归属或无改动需求 |

## 6. 冲突与协调

- **K1（同期 core.js 修复）**：全量 4 条失败（一期交付 §7）归属同期作者。S1/S2 不受影响；S3 集成窗口要求其落地或明示带红。
- **K2（同期镜像/白名单扩充）**：`catalog/ldraw/manifest.json` 未提交（index 已 stale）。S3 必须等它落盘后执行，否则编译出的索引当场过期。
- **K3（assets-v1 工作区 4609 个 M 未提交）**：S3 重编译直接覆盖这些未提交改动。执行前须用户确认当前 diff 已被 S1 报告完整解释（§1.3 已证明语义等价 + 19 件预期差异 + 哈希/时间戳翻转）。
- **K4（cli/brickkit.mjs、assets-v1/index.js 同文件多工作流）**：S2/S5 增量前先 `git diff` 相关块，小步追加，不与他流抢写。

## 7. 验收命令（§ 编号与正文引用对应；全部本会话或按同参可执行）

> **验收工具补充（2026-11-08 修复会话，独立审查二指认本计划原未收录）**：`tools/catalog-semantics-acceptance.mjs`
> 是一期语义的可重复验收入口，其旧 9 盒硬编码（`N2.override-recap-4740`）与 unit-mixed 断言
> （`B2.audit-tri-compare`）已按 S2 归一后的真实几何更新（44 盒 + 并集 bbox + evidence.grade 钉 +
> measure 工具逐位复现 + unit-mixed 反转 + coordinateAudit 精确钉 + N8 整串后缀精确钉），更新处方与
> 逐项对照见 `docs/catalog-migration-implementation.md` §7.1。一期 N1–N8 钉已回植
> `test/catalog-semantics.test.mjs`（此前缺位，仅存 `.tmpwork/ab-` A/B 探针）。收口一键验证：
> `node tools/catalog-final-verify.mjs`（定向 + 语义验收 + 迁移 dry-run + 完整套件，全日志落盘，
> 不执行正式迁移）；正式迁移 apply 命令见 implementation 文档 §9.2。

**A 组（S1/S2 期间，只读或影子目录）**
```bash
# A-1 影子重建 + 差异报告（S1 新工具；unexpected 必须为 []）
node tools/catalog-migration-shadow.mjs
# A-2 覆盖生效口径（S2 后：boxes 全 LDU、state=measured、无格/片值）
node cli/brickkit.mjs assets inspect 4740
# A-3 全库哈希自检（影子目录）
node cli/brickkit.mjs assets verify --dir out/catalog-migration-shadow/assets-v1
# A-4 单测（追加后）
node --test test/catalog-semantics.test.mjs test/assets-assembly.test.mjs
```

**B 组（S3 前，只读）**
```bash
# B-1 索引新鲜度（须为 []，K2 落盘后）
node --input-type=module -e "import{staleAssetIndexSources as s}from'./src/core/assets-v1/lock.js';import fs from'node:fs';console.log(JSON.stringify(s(JSON.parse(fs.readFileSync('catalog/assets-v1/index.json','utf8')),process.cwd())))"
```

**C 组（S3 后，产物差异审查）**
```bash
npm run assets:build                     # 退出码 0；stats 对齐 §1.6；verify.problemCount=0
node cli/brickkit.mjs assets verify      # 4609/4609
# C-1 文件集合不变（无新增/消失 definitions 文件；输出两个空行）
git ls-files catalog/assets-v1/definitions | sort > "$TMPDIR/defs-after.txt"   # S1 已存 before
comm -3 "$TMPDIR/defs-before.txt" "$TMPDIR/defs-after.txt"
# C-2 diff 字段白名单抽查（超出 §4 S3 白名单 → 越权，停）
git diff -- catalog/assets-v1/definitions/4740.json catalog/assets-v1/definitions/3001.json catalog/assets-v1/definitions/2494.json
# C-3 契约夹具现状核验
node cli/brickkit.mjs assets preflight examples/60239.bom.json
```

**D 组（S4 锁重冻结取证与复核）**
```bash
# D-1 取证：S3 后立即跑，必须逐件报 asset-lock-hash-mismatch（存档输出）
node --input-type=module -e "
import{checkAssetLock as c}from'./src/core/assets-v1/lock.js';import fs from'node:fs';
const src=JSON.parse(fs.readFileSync('docs/prd-v2/implementation-A/contracts/fixtures/assembly-minimal.assembly.brick.json','utf8'));
const idx=JSON.parse(fs.readFileSync('catalog/assets-v1/index.json','utf8'));
const r=c(src,{index:idx,repoRoot:process.cwd()});
console.log(r.ok, r.errors.map(e=>e.code+':'+e.nodes).join(' | '));"
# D-2 重冻结后同命令 → ok=true, errors=[]
# D-3 60239 计划锁核验（对 5 个 taskPackages 逐个同上）
# D-4 重冻结 diff 红线：仅 contentHash 值变化
git diff -- docs/prd-v2/implementation-A/contracts/fixtures/ examples/60239/60239.build.plan.json
```

**E 组（S5 + 收尾）**
```bash
node cli/brickkit.mjs assets audit examples/60239.bom.json   # 无 unit-mixed warning；4740 mismatch 如实保留（C2 未做）
npm test                                                      # 统一脚本全量（归属主脚本）
```

## 8. 风险与红线

1. **换算只此一家**：格/片→LDU 换算必须复用 `ids.js` 的 `gridToLdu` 语义；任何第二套实现（含手算表）都按越权处理。
2. **帧混淆是头号几何风险**：资产层 LDU 角点帧 ≠ core `def.boxes` 中心帧（§1.1 实测 +1 格漂移）。S5b 桥接必须走帧换算函数并有正反例，禁止直接抄值。
3. **不得用换算掩盖几何错误**：4740 旧 9 盒与官方实体严重不符（§1.2），S2 重测达不到 faithful 标准时必须如实降级并让 60239 用例显式失败/调整，禁止为通过 P1 造「看起来对」的盒。
4. **锁失配必须留痕**：S4 的 mismatch 取证 → 重冻结 → 零错误三步缺一不可；禁止在取证前改锁，禁止放宽 lock.js 判定。
5. **verified 语义不回退**：重编译后 `verifiedConnectorTypes` 收紧为一期夹具口径（3020 stud 等）是**预期差异**（§1.6），不得为「恢复旧值」回退 A1 语义或伪造夹具。
6. 本文所有覆盖率/采样数字来自仓库外临时脚本（方法已声明、bbox 与 repo 权威一致）；S2 验收以重测时记录的逐盒网格证据 + 真实执行夹具为准，不以本文数字为阈值。
