# 目录语义迁移二期施工记录（S1/S2/S5）与 S3/S4 交接

- 日期：2026-11-08；分支：`fix/catalog-verify-hard-errors`；方案：`docs/catalog-semantics-migration-plan.md`（下称「方案」）
- 本文性质：**实施记录 + 交接清单**。S1（影子重建与逐件差异审查）、S2（覆盖层单位归一 + 4740 官方几何重测）、S5a/S5b（audit 坐标级对照 + 影子桥接验证）已实施并验证；S3（正式重编译）与 S4（锁重冻结）的工具链已备好，**本步骤未执行正式目录写入**，由 `tools/catalog-migration-shadow.mjs --apply` 门控，待脚本审查后执行。**【状态更新 2026-11-08：`--apply` 已由主脚本执行完毕（08:45 正式迁移 + 08:47 幂等 no-op 复验），S3/S4 均已落地——正式目录 4609 份定义 schemaVersion 1.1.0、24 处锁重冻结、备份 `backup-2026-11-08T08-45-04-187Z`、全量套件 711/711/0 全绿；最终结果见 `docs/catalog-semantics-final-delivery.md` §1/§2。本文其余「未执行/待执行」字样均为历史记录】**

## 1. 文件清单与归属

| 文件 | 操作 | 说明 |
|---|---|---|
| `src/core/assets-v1/units.js` | N | 三帧换算唯一口 + LDU 盒比较器 + 覆盖条目单位守卫 `normalizeCollisionOverride`。格/片→LDU 一律复用 `ids.js` 的 `gridToLdu/lduToGrid`（方案 §8.1「换算只此一家」），无第二套乘法/舍入 |
| `src/core/assets-v1/collision-fixtures.js` | N | 盒级碰撞正反例执行器（资产层盒比较器）：base 生效覆盖盒（LDU）与 subject 的 `core.partBoxes` 真实世界盒同帧比对；支持 `executor:"core-partboxes"` 引擎口径回归钉。core 引擎不读覆盖盒（C2 边界），此执行器不假装引擎跑过 |
| `src/core/assets-v1/index.js` | M（追加） | ① `applyOverrides` 单位守卫（all-or-nothing，拒绝不做半应用）；② `buildIndex` 尾部覆盖条目规范自检（缺 `spec` → buildWarning `override-missing-spec`；未知 spec → `override-spec-unknown`）；③ 导出 `OVERRIDE_SPEC_V2`。既有 A2 重推导/revision 链不变 |
| `cli/brickkit.mjs` | M（assets audit 块 + 1 行 import） | S5a：生效盒为 LDU 的用件升级为坐标级双向覆盖率对照（容差 0.8 LDU）；legacy 格/片条目维持 P6 `collision-boxes-unit-mixed` 告警；真实差异（mismatch）如实保留 |
| `catalog/assets-v1/overrides/4740.json` | M（留痕重写） | spec@2 新条目：`units:"ldu"`、44 盒（LDU 角点帧）、`supersedes` 指向归档、逐盒采样证据 |
| `catalog/assets-v1/overrides/_archive/4740.TaskA-2026-10-26.json` | N（字节级原件） | sha256 `540d1b1a7b9a7b2fc53279f10079d461251b0d7e4e1e2ffe7225b3d478767d16`，与新条目 `supersedes.sha256` 一致；`_archive/` 不在 `loadDefinition` 读取路径上（index.js 只读 `overrides/<partId>.json`），归档天然失效 |
| `catalog/assets-v1/fixtures/4740.json` | N | 接口配对夹具（与 3020.json 同格式、同一真实执行器 `fixtures.js`）：ctop#0 × 59900 正例（count≥1）、× 11209 反例（count=0）；重建后 4740 `verifiedConnectorTypes:['stud']` 属预期差异（S1 报告 `fixture-evidence` 类） |
| `catalog/assets-v1/fixtures-collision/4740.json` | N | 盒级正反例：P1（60239 p165/p166 同参摆位零重叠）、N1（3001 侵入碟体必报重叠）、N2（`executor:"core-partboxes"` 引擎口径回归钉） |
| `tools/catalog-migration-4740-measure.mjs` | N | 4740 官方几何重测与证据生成/复核工具；`--check` 对现有条目**逐位复现**盒集与采样证据（已实跑通过） |
| `tools/catalog-migration-shadow.mjs` | N | S1 影子重建 + 逐件差异分类 + S5b 桥接验证 + S3/S4 工具链（dry-run 默认，`--apply` 才写正式目录） |
| `test/catalog-migration.test.mjs` | N（独立新文件） | 20 项：单位换算唯一口、容差边界、守卫正反例（缺单位绝不视为 LDU）、归档链、44 盒条目、盒级/接口夹具真实执行、S5b 桥接、N2 引擎钉、CLI audit 坐标对照 |
| `package.json` | M（1 行） | `assets:build` 补 `--fixtures`（现状实测不自动带夹具：`cli/brickkit.mjs` compile 的 `fixturesDir` 缺省为 null，方案 §1.6 的 3020 证据会丢） |
| `out/catalog-migration-shadow/` | N（git 忽略产物） | 影子目录 `assets-v1/`（verify 4609/4609）、`shadow-diff.json`、`index.before.json`（供 S4 diff） |

**未修改**（方案 §5「不碰」清单全部遵守）：`src/core/core.js`、`src/core/assets-v1/lock.js`、`store.js`、`ids.js`、`fixtures.js`、`catalog/parts*.json`、`catalog/ldraw/**`、`catalog/assets-v1/{index.json,definitions,profiles}`、两处冻结锁（9 份契约夹具 + `examples/60239/60239.build.plan.json`）、`test/catalog-semantics.test.mjs`。`docs/prd-v2/.../fixtures/*.assembly.brick.json` 的工作区 M 为同期既有改动，本会话未触碰（--apply 未执行）。

## 2. S2：4740 官方几何重测（核心证据链，全部可复核）

### 2.1 旧 9 盒不可信的判定（方案 §1.2 结论，本会话独立复核）

官方 `.dat` 解码（`catalog/ldraw/parts/4740.dat` + `s/4740s01.dat`，512 三角形）：

- 全量 bbox `[-20,-4,-20]..[20,8,20]`，总高 12 LDU = 1.5 片；碟体名义格底 y=0、碟沿平面 y=8（=1 板顶，与引擎凸点 `stud-20000-8000-20000` 同位）；
- 外壁锥坡 r=6@y0 →12@1.7 →16@3.3 →20@5.6（引用行 `4740.dat#L24/25/26`，conN 图元半径由 `p/4-4con1.dat`、`p/4-4con4.dat` 实文件确定：r=N@图元顶 →N+1@图元底，配 y 负缩放矩阵展开后连续无缝），r=20 直壁到碟沿（`s/4740s01.dat#L15`）；
- 内腔开口朝上：漏斗 r20@8 →16@5.8（`s/4740s01.dat#L28` INVERTNEXT con4）→ 锥腔 r8@2.7（`#L26`）→ 毂环 r6..8@2.7..4（`#L19/20/24`）→ 中孔 r4@0..2.7（`#L17`）；中央套筒 stud4a y4..8 外 r8（`#L13`）；
- 底面安装管 stud2a y −4..0（`#L12`）。

旧 9 盒（格/片）换算后盒顶 16 LDU 超官方总高 12 LDU，且网格采样四种候选锚点下 79.4%–98.5% 实体未覆盖——**换算只能修标签修不了几何**，故按官方图元重测重分解，而非换算收编。

### 2.2 新分解（44 盒，LDU 角点帧，轴 (20,20)）

6 环带 ×（方环 4 边盒 + 对角补盒；S 套筒带实测对角区 0 实体不生成对角盒）：

| 带 | y(LDU) | 圆环 r(LDU) | 依据 |
|---|---|---|---|
| A | 0..2 | 4..11 | 锥坡下段 + 中孔 r4 |
| B | 2..4 | 4..16 | 锥坡上段 + 毂环（内孔 r4..6 保守并入） |
| C1 | 4..5 | 11..19 | 锥腔段（腔面 r_c1 11.35@4→13.16@5） |
| C2 | 5..6 | 13..20 | 锥腔顶段 + 直壁起点 |
| D | 6..8 | 16..20 | 漏斗沿（r_f 16.67@6→20@8 刀口沿） |
| S | 4..8 | 4..8 | 中央套筒（孔 r≈6.4 按保守环带处理） |

对角补盒 `|x|,|z|∈[d,a]、d=⌊a/√2⌋` 用于覆盖「方环与圆环的对角差异区」。

### 2.3 采样证据（1 LDU 半整数网格全量 40×40×8）

- 方法：竖直射线奇偶 + 命中高度 1e-4 LDU 聚类（消除三角化对角边的同面双命中）；与解析面方程互为印证（两者在干净采样点全部吻合，如 r=7 柱材质 0.4→8、r=10@3 材质 1.1→3.47）。
- 结果：**材质覆盖率 3148/3412 = 98.12%**；盒内虚空占比 38.4%（方环/圆环量化保守过覆盖，方向为多报不漏报）；44 盒全部含实体采样（0 实体盒不进条目）；并集 bbox 恰为 `[0,40,0,8,0,40]`。
- 残余 ~1.9% 未覆盖为 1–3 LDU 宽的弧旁细条（量化缝隙，`evidence.mesh.limitations` 如实记载）。
- 采样局限（如实声明）：16 段圆弧离散、奇偶法对贴合容差敏感，故采样只做证据不做验收阈值；逐盒 `solidSamples/samples/solidFraction` 已写入条目 `evidence.mesh.perBox`，`node tools/catalog-migration-4740-measure.mjs --check` 可逐位复现（本会话实跑 `ok:true`）。

### 2.4 真实执行的正反例（不是声明）

- 盒级（`fixtures-collision/4740.json`，执行器 `collision-fixtures.js`）：**P1** 59900 坐碗（60239 同参摆位）零重叠 ✔；**N1** 3001 侵入碟体重叠 ✔；**N2** 引擎自有单盒口径同摆位仍报重叠 ✔（core 行为未被迁移改变）。影子工具与单测均实跑 3/3。
- 接口配对（`fixtures/4740.json`，执行器 `fixtures.js` 真实 `enumerateCandidates`）：ctop#0 × 59900 正例出解、× 11209 反例无解，0 警告。
- S5b 真引擎桥接（帧换算 `lduBoxesToCoreGridBoxes` 注入临时条目 → `core.validate`）：P1 零 error/零 overlap、N1 报「3D 穿模」、N2 引擎钉重叠——「单位归一后几何真的对」的最终对账成立。
- 未采纳的替代方案（留痕）：为 59900 特定摆位掏洞被明确否决——分解是官方几何的量化，不是用例的反推；60239 侧摆位本就合法（连接器扣合），无需任何用例特调。

## 3. 单位守卫与规范 v2（§3 规则落地）

- `spec: "brickkit-asset-override@2"`；`collision.units ∈ { ldu, grid-plate-corner }`。
- **缺单位不能默默视为 LDU**：无 `spec` 的 legacy 条目按格/片原样应用（现行为，迁移窗口不炸），且 buildIndex 尾部自检出 `override-missing-spec` buildWarning；带 `spec` 但缺 `units` → 整条拒绝；未知 units 值 → 整条拒绝。
- `grid-plate-corner` 按方案 §1.1 推论一换算：**纯 ×20/×8 角点无偏移**（旧 4740「满幅底板」`[0,2, 0,0.5, 0,2]` → `[0,40, 0,4, 0,40]`），换算后条目 `units:'ldu' + unitsConvertedFrom:'grid-plate-corner'` 留痕。
- 两条换算通道严格分离并有回归钉（测试 U2）：覆盖条目角点口径 `gridCornerBoxesToLdu`（纯 ×20/×8）≠ core `def.boxes` 中心帧口径 `gridCenterBoxesToLdu`（+hx/×20），互冒充即整体漂移 1 格（2×2 件）。
- 全库唯一性：`overrides/` 顶层仅 4740 一份条目（本会话实测），无其他条目需要批量迁移。

## 4. S1：影子重建与逐件差异（实跑结果，`out/catalog-migration-shadow/shadow-diff.json`）

- `buildIndex(ROOT, { fixturesDir })` 与磁盘 4609 份逐一深对比，分类结果：`schema-version:4609`、`content-hash-flip:4609`、`capabilities-new-fields:4609`、`verified-types:3958`、`collision-assumed:19`（2494 等 occupies:false 件，一期 A1 预期）、`fixture-evidence:2`（3020 存量 + 4740 新夹具）、**`unexpected:0`** ——与方案 §1.6/§1.3 基线逐项吻合；buildWarnings=0；影子目录 `assets verify` 4609/4609 problemCount=0。
- 4740 的差异路径全部落在白名单（schemaVersion/contentHash/capabilities/fixtureEvidence/recordedAt），其中 `verifiedConnectorTypes ['stud','antistud']→['stud']` 是 A1 语义收紧的预期差异，不是漂移。

## 5. S5a/S5b 实测行为

- `assets audit examples/60239.bom.json`：4740 行 `coordinateAudit = { mode:'ldu-override', tolLdu:0.8, engineBoxes:1, assetBoxes:44, engineToAssetCovered:0, assetToEngineCovered:44 }`——**真实差异如实保留**：44 个覆盖盒全部落在引擎盒范围内；引擎单盒（含碗内虚空）不被覆盖盒覆盖（uncoveredFraction 0.2645）；`box-count-mismatch` 保留（C2 未做，不假绿）；`collision-boxes-unit-mixed` 归零（S2 完成）。
- S5b 桥接（影子行为，不出常驻）：见 §2.4。桥接入口即方案预设的 C2 完整版接线点：`lduBoxesToCoreGridBoxes` + `mergeCatalogParts` 后处理位。

## 6. 迁移工具链（`tools/catalog-migration-shadow.mjs` + `tools/catalog-migration-lib.mjs`）

- 默认 dry-run（实跑 exit=0）：S1 影子 + S5b + 夹具 + **S4 取证预演**——对 14 处冻结锁（9 份契约夹具 + 60239 计划 5 个 taskPackages）全部实跑 `checkAssetLock`。**取证实况（2026-11-08 复核修正，此前「14/14 逐件报 asset-lock-hash-mismatch」的表述不完整）**：14/14 均报 `asset-lock-hash-mismatch`，但 60239 计划 taskPackages[0]/[3]/[4] 共 **20 件**（11303、3626b、73200、76382、11208、11209、15207、18892、22889、2432、28324、29119、29120、43722a、43723a、47456、52107、73081、87609、93606）**同时报 `asset-lock-revision-mismatch`**（锁记 r1-extracted、索引 r1-curated）。
- **B1 处置决议（revision 重分类）**：这 20 件在 b6059858/1fa64d60 目录收口工作中从 LDraw .dat 自动提取（r1-extracted）重分类为精选目录条目（r1-curated，provenance inferred→measured、来源 ldraw-dat→catalog-entry、碰撞单盒→多盒分解；`git diff HEAD -- catalog/assets-v1/definitions/<id>.json` 可复核），属既有的合法重分类，锁只捕获了旧 revision。处置不是放宽 `lock.js` 或 S4-1 门禁，而是在 `tools/catalog-migration-lib.mjs` 增加**显式许可清单 `REVISION_RECLASS_ALLOWED`（精确到件与 from→to）**：许可内 revision+contentHash **成对回填** + 逐文件结构化 diff 红线（仅 `assetLock.parts[].contentHash/.revision` 两路径可变）+ 逐件取证存档（`out/catalog-migration-shadow/revision-reclass-evidence-<ts>.json`）；清单外任何 revision 变化仍然一律停并恢复。
- S3/S4 实现本体抽到 `tools/catalog-migration-lib.mjs`（可被 `test/catalog-migration-apply.test.mjs` 的独立临时目录故障注入测试直接驱动）。`--apply`（**未执行**）：源哈希三点比对（**B2**：S1 影子构建快照 vs 备份前 vs 备份后，任何变动在写盘前中止）→ 完整备份（index/definitions/profiles/overrides/fixtures/fixtures-collision + 两处锁文件 → `out/catalog-migration-shadow/backup-<ts>/`）→ S3 正式重编译（`writeAssetStore(catalog/assets-v1, force, --fixtures 同参)`，不动 `overrides/`，store.js 既有边界）→ `verifyStore` → S4-1 取证（许可范围外失配码即中止）→ S4-2 仅哈希/许可重分类成对回填重冻结（**B5**：逐文件结构化 diff 红线、仅内容变化才写盘、原文件 EOF 换行状态保持——60239.build.plan.json 无 EOF 换行不得被补出）→ 重冻结后复核 0 error → **任何一步失败自动从备份恢复并做恢复后自检**（**B3**：恢复后 `verifyStore` + 锁核验，恢复自身失败也接住并上报）。**B4 幂等**：S1 分类零 content-hash-flip/零 unexpected 且全部冻结锁对新索引核验干净 → `--apply` 显式 no-op 成功（不备份、不重编译、不重冻结），重复执行安全。
- S4 交接预期：重冻结后 `git diff` 两处只允许 contentHash（9 份契约夹具）与 contentHash+revision（60239 计划 3 个 taskPackages 的 20 件）字段变化；若出现其他失配码必须停下排查（漏改件号按同流程补冻，禁止放宽 `lock.js`）。**【已按预期落地并逐字节核证：计划 diff -U0 = 69 行增（20 条 revision + 49 条 contentHash，精确成对）；夹具 18 行增全部 contentHash；`apply.refrozen=24` = 14 处锁条目 + 10 个文件（lib:230/:242 计数口径）】**

## 7. 需要的后续调整记录（验收工具断言已于本修复会话更新，迁移 C1/S4 仍待执行）**【状态：C1/S4 已于 2026-11-08 正式执行完毕，见文首状态注与 §9.2/§9.3 标注；本节保留为历史记录】**

### 7.1 旧 9 盒断言更新（等精度/更高精度替换，未删任何检查）

**文件勘误（独立审查一/二确认）**：一期 N 系列断言的原文件 `test/catalog-semantics.test.mjs` 在当时的工作区与 git 历史中均**不存在**（一期以未跟踪文件交付，后被移出 test/，仅存 `.tmpwork/ab-catalog-semantics.test.mjs`——它 import `.tmpwork/core-baseline.mjs`（HEAD core 快照），是 A/B 探针而非正式测试，npm test 不再运行一期 N 钉）。9 盒硬编码与 unit-mixed 断言实际只在 `tools/catalog-semantics-acceptance.mjs`（原 :141-142 `boxCount===9`、原 :249 `unit-mixed`）——§7.1 原处方的位置正确，但 §7.3/§8.1 原文把它归因到 `test/catalog-semantics.test.mjs` 是错的。本修复会话已按新几何真实状态更新以下三处（**逐项等精度/更高精度替换，未把检查删除或放宽为存在性**）：

| 检查 | 原断言（旧口径） | 更新后（S2/S5 实况） |
|---|---|---|
| `tools/catalog-semantics-acceptance.mjs` `N2.override-recap-4740` | `collide/collision boxCount === 9` | `=== 44` + state `measured` + `collision.boxes` 序列化 44 盒 + 并集 bbox `[0,40,0,8,0,40]` + `evidence.grade==='measured'`；新增配套检查 `N2.measure-tool-bitexact`（`tools/catalog-migration-4740-measure.mjs --check` 逐位复现，exit 0） |
| 同上 `B2.audit-tri-compare` | `row.mismatch` 存在 **且** warning `collision-boxes-unit-mixed` 存在 | 断言方向反转：`unit-mixed` **不存在**（已归一 units=ldu）+ `box-count-mismatch` **存在**（引擎 1 盒 vs 资产 44 盒真实差异，不得假绿）+ 精确钉 `coordinateAudit {mode:'ldu-override', tolLdu:0.8, assetToEngineCovered:44, engineToAssetCovered:0}`（与 test A1 同参） |
| 同上 `N8.preflight-reads-overrides` | `startsWith('r1-curated+')` | 精确钉整串 `r1-curated+catalog-migration/S2@2026-11-08T00:00:00.000Z`（56 字符，未触 index.js:753 的 120 截断），防 author/时间漂移无声通过 |
| 同上报告尾 `units` 陈述块 | 「坐标级一致性未验证（单位双轨未归一）」 | 「overridesExisting: LDU（spec@2 条目 units=ldu；legacy 条目仍为格/片只读兼容并显式告警）」+ statement 改为「S5a 已给出 4740 坐标级双向覆盖对照」 |
| `.tmpwork/ab-catalog-semantics.test.mjs`（A/B 探针同步） | N2 :76-79（9 盒）、N-extra B2 :226-238（unit-mixed 存在） | N2 改 44 盒 + units/evidence 钉；B2 反转 + coordinateAudit 钉 |
| `test/catalog-semantics.test.mjs`（**本次回植**） | 不存在（一期回归钉缺位） | 一期 N1–N8 + N-extra 按上表修正后回植 test/（导入真实 src/core，不再用 core-baseline 快照）；N6 维持严格断言（K2 过期态修复前为已知有效红，禁止放宽） |

### 7.2 sourceHashes 重算与镜像同步（K2）

当前 `catalog/ldraw/manifest.json` 工作区同步未重编译：`staleAssetIndexSources` 实测报 `{role:'geometry', recorded:'a863b0a0…', current:'ba87d42f…'}`（本会话实跑）。后果：今天任何带 `repoRoot` 的锁核验都报 `asset-lock-index-stale`（实测导致 `assets-assembly` AS-03/AS-04×2 与 `catalog-semantics` N6 三处既有失败，非本任务引入——失败路径只依赖磁盘 index.json 与 manifest.json，本会话两者均未触碰）。**镜像同步完全落盘后必须 `npm run assets:build`（已含 `--fixtures`）重算 `index.sourceHashes`**，再进 S4 取证-重冻结；这正是 --apply 的 S3 步骤，执行后该过期自动消除。**【已消除：apply 后本会话以 CRLF 归一哈希复算 4 项 sourceHashes 全部 FRESH（curated/extracted/colors/geometry），05 号验收 `freshness.existing-index` PASS；K2 的 4 条 `asset-lock-index-stale` 失败自愈，全量 711/711/0】**

### 7.3 预期回归面（实施会话实跑 + 本修复会话复核更新）

| 文件 | 结果 | 归因 |
|---|---|---|
| `test/catalog-migration.test.mjs` | **20/20 通过** | — |
| `test/catalog-migration-apply.test.mjs`（修复会话新增，故障注入） | **13/13 通过**（独立临时目录沙箱：备份/恢复字节级、源变动检测、仅哈希重冻结+EOF 保持、许可清单内外重分类、spawn 级 --apply 成功/幂等 no-op/门禁拒绝恢复） | — |
| `tools/catalog-migration-shadow.mjs`（dry-run） | exit=0，unexpected=0，S5b 全绿，盒级夹具 3/3，S4 预演 14/14 失配（其中 3 个 taskPackage 带 20 件 revision 重分类，见 §6） | — |
| `tools/catalog-migration-4740-measure.mjs --check` | ok（盒集与采样证据逐位复现；coverage 0.9812、solidSamples 3412、p1Overlaps=0） | — |
| `tools/catalog-semantics-acceptance.mjs`（§7.1 更新后） | **20/22**；2 项红均为 K2 既有过期态的有效红（`freshness.existing-index` geometry 哈希过期 + `N6` 锁核验在接口诊断前短路），C1/S3 重编译后自愈 | 更新后 N2/N8/B2/units 全绿 |
| `test/catalog-semantics.test.mjs`（**修复会话回植**，见 §7.1 勘误） | **8/9**；唯一红 N6 = K2 既有过期态（同上，C1 后自愈），断言本身维持严格不放宽 | 一期 N 钉此前缺位（仅存 .tmpwork A/B 探针），本次按新几何回植 |
| `test/assets-assembly.test.mjs` | 46/49（AS-03、AS-04×2 = `asset-lock-index-stale`） | K2 既有（§7.2），与一期交付 §7 的 4 条失败名单（AS-05②、P17-C⑹、P17-D⑵、P18⑴）均不同源 |

## 8. 方案差异说明（实施相对方案的偏离，全部已声明）

1. 方案 S2.5 原计划「`test/catalog-semantics.test.mjs` 增补」→ 按任务约束改为**独立新增** `test/catalog-migration.test.mjs`。**文件状态勘误（独立审查二确认，修正本文件 §7.3/本条原表述）**：一期交付的 `test/catalog-semantics.test.mjs` 从未进入 test/ 目录（工作区与 git 历史零命中；仅存副本 `.tmpwork/ab-catalog-semantics.test.mjs`，import `.tmpwork/core-baseline.mjs` 的 HEAD core 快照，属 A/B 探针），故实施会话时该文件不存在「6/9」一说——9 盒硬编码与 unit-mixed 断言只在 `tools/catalog-semantics-acceptance.mjs`。本修复会话已将修正后的一期 N1–N8 钉**回植** `test/catalog-semantics.test.mjs`（真实 src/core 导入 + 44 盒口径），断言更新细节见 §7.1。
2. 方案 §4-S2.4 的 P1 正例拆成两件真实执行件：接口配对夹具（`fixtures/4740.json`，走引擎 `enumerateCandidates`，重建后 4740 stud 类型 verified——S1 报告 `fixture-evidence:2` 的第二份）+ 盒级夹具（`fixtures-collision/4740.json`，资产层盒比较器）。两者执行器不同、都不假装对方跑过。
3. 分解从方案假设的「9 盒级」落为 44 盒：对官方几何做环带量化后，为消解「方环≠圆环」的对角盲区增加对角补盒（否则对角扇区 7.7% 材质无保护）；每盒带采样证据与 .dat 图元行引用，生成/复核工具随仓库交付。
4. 44 盒并集 bbox = `[0,40,0,8,0,40]`（y 上限 8 LDU = 碟沿平面），底面安装管（y −4..0）显式不入代理并记载于 `evidence.mesh.limitations`——引擎把零件放在整数格底平面，管体插入下方凸点空间是合法堆叠，建模为实体会让 4740 与其下板的合法安装误报。

## 9. 收口验证与正式迁移命令（修复会话 2026-11-08 记录）

### 9.1 验证命令（已实跑；`tools/catalog-final-verify.mjs` 不执行正式迁移）

```bash
# 一键收口验证：定向检查 + 语义验收 + 迁移 dry-run + 完整套件（node --test --test-concurrency=2，
# 逐文件枚举等价于 package.json 的 test/*.test.mjs glob）；全部 stdout/stderr 完整落盘
# out/catalog-final-validation/<id>.log，JSON 汇总 summary.json（命令/exitCode/日志路径），
# 任一失败退出非零；无 shell、不截断、不用尾段推断计数
node tools/catalog-final-verify.mjs
```

实跑记录（修复会话）：本工具实跑于 `out/catalog-final-validation/`（汇总见其 `summary.json`）；其中
`06-migration-dry-run` 与 `05-semantic-acceptance` 的预期状态——dry-run exit=0；语义验收 20/22
（`freshness.existing-index` 与 `N6` 两项为 K2 既有过期态的有效红，C1 后自愈）——**在 C1 执行前
`07-full-suite`/`05` 的失败会让本工具退出非零，这是如实报告而非工具缺陷**。

### 9.2 正式迁移 apply 命令（**尚未执行**，须在集成窗口由主脚本执行）**【已执行：2026-11-08 08:45 由主脚本运行，apply 输出 `unexpected:0 / collisionFixtures "3/3" / backup backup-2026-11-08T08-45-04-187Z / refrozen:24 / revisionReclassifications:20`；08:47 重复执行 `alreadyMigrated:true` 幂等 no-op（s4Preview 0 mismatch / totalFindings 14 干净）；成功后未再跑 assets:build，与下述说明一致】**

```bash
# 唯一形态：仓库根目录下运行，无其他旗标（cwd=仓库根；BRICKKIT_MIGRATION_ROOT 仅供
# test/catalog-migration-apply.test.mjs 的沙箱故障注入使用，正式迁移严禁设置）
node tools/catalog-migration-shadow.mjs --apply
```

- `--apply` 自身完成 S3 正式重编译（含 `--fixtures` 与 `sourceHashes` 重算，K2 的 geometry 过期随之消除）与
  S4 取证-重冻结-复核，**成功后无需再跑 `npm run assets:build`**；
- 60239 计划 3 个 taskPackage 的 20 件 revision 重分类按 §6 B1 决议成对回填，取证存档落
  `out/catalog-migration-shadow/revision-reclass-evidence-<ts>.json`；
- 重复执行幂等：已完成态显式 no-op 成功（B4），不会重写 4609 份定义。

### 9.3 apply 后验收（方案 §7 C/D 组 + 独立审查命令清单）**【已核证 2026-11-08 迁移后：`out/catalog-final-validation/` 一键收口 7 命令全 exit 0（summary.json `allOk:true`），含语义验收 22/22、migration 20/20、fault-injection 13/13、全量 711/711/0；git diff 红线见本文 §6 状态注；详见 `docs/catalog-semantics-final-delivery.md`】**

```bash
node cli/brickkit.mjs assets verify                                   # 4609/4609
node cli/brickkit.mjs assets audit examples/60239.bom.json            # 无 unit-mixed；4740 mismatch+coordinateAudit 如实保留
node --test test/catalog-migration.test.mjs                           # 20/20
node --test test/catalog-migration-apply.test.mjs                     # 13/13
node tools/catalog-migration-4740-measure.mjs --check                 # 逐位复现
node tools/catalog-semantics-acceptance.mjs --out-dir out/catalog-semantics-validation-post-apply   # 应 22/22
node tools/catalog-final-verify.mjs                                   # 应全绿（exit 0）
git diff -- docs/prd-v2/implementation-A/contracts/fixtures/ examples/60239/60239.build.plan.json
# ↑ D-4 红线：9 份契约夹具仅 contentHash；计划 3 个 taskPackage 仅 contentHash+revision（20 件）；无 EOF 补行
```
