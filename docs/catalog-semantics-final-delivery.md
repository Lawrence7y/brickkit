# 目录语义迁移正式收口交付（C1/S3/S4 已执行 + 全量验收全绿）

- 日期：2026-11-08；分支：`fix/catalog-verify-hard-errors`（HEAD `1fa64d60`，未提交工作区保留原样）；环境：node v22.22.2 / win32 x64 / Git Bash
- 本文性质：**正式迁移后的最终交付报告**。历史分段保留于 `docs/catalog-semantics-delivery.md`（一期）与 `docs/catalog-migration-implementation.md`（二期 S1/S2/S5），二者中把「已迁移」写作「未迁移」的过时结论已就地加注勘正，原文未删。
- 本收口会话改动面：**仅 3 份交付文档**（本文 + 上述两份的状态勘注）。未改任何实现/测试/目录/锁；未重跑全量套件（引用 07 号日志原文）。

---

## 1. 最终机器计数（全部为本会话实读，非推断）

### 1.1 收口一键验证（`out/catalog-final-validation/summary.json`，本会话整读）

| 项 | 机器值 |
|---|---|
| `generatedAt` | 2026-11-08T08:47:12.928Z（**迁移 apply 之后**生成） |
| `allOk` | **true**；7 条命令 exitCode 全部 0 |
| 测试文件覆盖 | `testFileCount: 70`（test/*.test.mjs 磁盘全量枚举） |
| 01-4740-measure-check | exit 0；`ok:true, boxes:44, coverage:0.9812, solidSamples:3412, p1Overlaps:0` |
| 02-migration-tests | exit 0；TAP `# tests 20 # pass 20 # fail 0` |
| 03-migration-apply-fault-injection | exit 0；TAP `# tests 13 # pass 13 # fail 0` |
| 04-catalog-semantics-test | exit 0；TAP `# tests 9 # pass 9 # fail 0` |
| 05-semantic-acceptance | exit 0；日志尾「结果：全部通过」，22 项点检逐条 PASS |
| 06-migration-dry-run | exit 0；`ok:true, mode:"dry-run"` |
| **07-full-suite** | **exit 0；TAP 尾部原行 `# tests 711 / # suites 3 / # pass 711 / # fail 0 / # cancelled 0 / # skipped 0 / # todo 0`（时长 91907ms）；`grep -c "^not ok"` = 0** |

07 号日志内关键用例点名（逐行 grep 命中，非尾段推断）：`ok 528 - P17-C ⑹ validate：零错误、零警告`、`ok 534 - P18 ⑴ 成品模型零错误、零警告、连通块数为 4`——迁移前登记为阻塞的两条人仔用例已在全绿套件内。

### 1.2 语义验收 22 项（`05-semantic-acceptance.log` 全文尾部）

`compile.verify-store 4609/4609 problemCount=0`、`buildWarnings=0`、`N2.override-recap-4740`（spec@2/ldu/measured/44 盒逐位证据）、`N2.measure-tool-bitexact`（44 盒逐位复现）、`B2.audit-tri-compute`（4740 能力层 44 盒 vs 引擎 1 盒 mismatch **如实保留** + `assetToEngineCovered:44/44`）、`freshness.new-index` 与 `freshness.existing-index` 双 PASS（`staleAssetIndexSources=[]`）、`lock.strictness-preserved`（篡改哈希被拒）——22/22 全 PASS，退出码 0。

---

## 2. 正式迁移 apply 实录（S3 重编译 + S4 锁重冻结）

正式命令（唯一形态，仓库根）：`node tools/catalog-migration-shadow.mjs --apply`。**2026-11-08 08:45 已执行**（第一次），08:47 重复执行验证幂等。机器输出与本会话磁盘核证逐项对上：

| 项 | 机器输出 | 本会话磁盘核证 |
|---|---|---|
| 影子构建 | 4609 件，bySourceType extracted 4395 / curated 214；byCollide inferred 3847 / unsupported 743 / assumed 19；byAssemble measured 3958 / unsupported 651；withDat 222；buildWarnings 0 | definitions 磁盘扫描 4609 份全部 `schemaVersion:"1.1.0"`，revision 分布 `{r1-extracted:4395, r1-curated:214}`（逐文件实读） |
| S1 分类 | `unexpected: 0`；content-hash-flip 4609 / capabilities-new-fields 4609 / verified-types 3958 / collision-assumed 19 / fixture-evidence 2 | 与 `out/catalog-migration-shadow/shadow-diff.json` 同源 |
| S5b 盒级夹具 | `collisionFixtures "3/3"`；P1 零重叠、N1/N2 必报重叠（`ok:false` 为负例**期望**行为） | 07 日志 `ok 164`（盒级夹具真实执行）同批 |
| apply 备份 | `backup-2026-11-08T08-45-04-187Z` | 目录实存：`_locks`(2) / `definitions`(45M) / `index.json`(4.7M) / `fixtures`(2) / `fixtures-collision` / `overrides`(含 `_archive`) / `profiles` |
| S4 重冻结 | `refrozen: 24`、`revisionReclassifications: 20` | 重冻结计数口径 = 14 处锁条目（9 份契约夹具 + 计划 5 个 taskPackage）+ 10 个文件（9 夹具文件 + 计划文件），对应 `tools/catalog-migration-lib.mjs:230/:242` 两处 push；重分类机读报告 `out/catalog-migration-shadow/revision-reclass-evidence-2026-11-08T08-45-04-187Z.json` 实读 **20 条**，全部 `plan-task-package`、全部 `r1-extracted→r1-curated`，与许可清单精确到件 |
| 红线复核 | — | `git diff -U0` 精确计数：计划文件 69 行增 = 20 条 revision + 49 条 contentHash；9 份夹具 + report 共 18 行增，**全部为 contentHash**（0 条其他字段）；证据哈希逐件对上（如 11303 `8a2b6912…→194799f9…`） |
| 幂等 no-op | 第二次 apply：`alreadyMigrated: true`、`refrozen: 0`、`s1.byCategory: {}`、无新备份 | 磁盘现势 `shadow-diff.json`（generatedAt 08:47:49）：`hashMismatchFindings:0 / revisionMismatchFindings:0 / totalFindings:14`、`apply.note` 明文「幂等 no-op，重复 --apply 安全」 |

### 2.1 源新鲜度（本会话实算）

`catalog/assets-v1/index.json`（version 1.0.0 / format `brickkit-asset-index` / profileId `default-2026-10-26` / generatedAt 2026-11-08T08:44:57.172Z）登记的 4 个 `sourceHashes`，用与 `tools/catalog-migration-lib.mjs:26-31` 同口径的 CRLF 归一 sha256 对磁盘现势复算：**curated / extracted / colors / geometry 四项全部 FRESH**。注：curated 源用原始字节哈希比对会显示不一致，但字节数相同（132646），差异仅为行尾风格，索引登记口径即归一哈希——迁移前 K2 过期态（geometry `a863b0a0…` vs 现势 `ba87d42f…`）已被 S3 重编译消除。

---

## 3. 人仔审计口径更正（推翻「真实悬臂缺陷」旧结论）

**旧结论**（`docs/catalog-semantics-delivery.md` §7.2②，已在该文就地加注勘正）：把 P17-C⑹/P18⑴ 的两条 warning 称为「2 条真实结构发现」，并建议「p161↔p162 换 ≥2 颗凸点」「微调配重」。该结论已被两步推翻：① `docs/60239-minifig-audit-diagnosis.md` §1 证实 `cantilever-single-stud` 对任何按官方场景搭建的站立人仔 512/512 组合必然触发，是盒宽启发式把竖直腰部接合误判为横向悬臂，且人仔接口机械上不存在「换成 ≥2 颗凸点」的自由度；② core 审计修正落地后，最终口径如下（本会话实读代码 + 实跑探针）：

- **重力判据双层边界**：`GRAVITY_TOPPLE_RESOLUTION = 0.05`（`src/core/core.js:2529`，普通分量的真实失稳边界）；`GRAVITY_TOPPLE_PROXY_BOUND = 0.25`（`:2545`，人仔/薄壳等不可靠质量代理分量的不确定带上界）；`assertBound = proxyUnreliable ? 0.25 : 0.05`（`:2611`），越界 `> assertBound` 才断言倾覆（`:2612`）。**0.25 只作用于 proxyUnreliable 分量，不存在全局放宽**。
- **不确定带显式留痕（未知 ≠ 安全）**：proxyUnreliable 分量越界落在 `(0, 0.25]` 时**既不断言倾覆、也不当稳定**，uncertain 条目带 `{com, supportHull, overhangDist, parts, resolution: 0.05, uncertainAbove: 0.25}`（`:2627-2628`），经 `gravity-overhang-uncertain` info 通道输出（`:3620-3626`），并计入 `stats.gravityOverhangUncertain`（`:4131-4132`）。该 stats 字段仅在审计实际运行时写入——**缺字段 = 审计未跑，不是「安全」**；gravity 断言本身是 opt-in（`--motion-audit` / `gravityAudit`），默认路径无重力结论同为「未知」，不是「已验证稳定」。
- **实测闭环**（本会话实跑）：`node cli/brickkit.mjs validate examples/60239.brick.json --seam-audit --motion-audit` → `ok: true`、**0 errors、0 warnings**、infos 中恰 1 条 `gravity-overhang-uncertain`（`overhangDist: 0.073, resolution: 0.05, uncertainAbove: 0.25, parts: [p161,p162,p163,p164]`）、`stats.gravityOverhangUncertain: 1`。人仔分量走 info 通道而非 warning，因此 P17-C⑹（`ok 528`）与 P18⑴（`ok 534`）的零警告断言在全量套件内自然保持，未降低任何门槛。
- **检出能力未损失**：0.05..0.25 带外的真实倾覆负例仍必报（`test/physics-audit.test.mjs` 灯笼单凸点悬臂 / gravity-topple 检出+配重归零 / bar↔clip 悬挑三类负例在全量套件内全过；`test/minifig-audit-semantics.test.mjs` 13 项专钉 0.167/0.250/0.389 两侧边界，07 套件内同批全绿）。

---

## 4. 4740 与「44 盒」诚实口径

- 覆盖条目现势（`catalog/assets-v1/overrides/4740.json` 实读）：`spec: "brickkit-asset-override@2"`、`units: "ldu"`、**44 盒**、`state: "measured"`、`evidence.grade: "measured"`、author `catalog-migration/S2`。
- **44 盒是官方几何的近似量化分解，不是精确几何**：条目 `evidence.mesh.limitations` 四条如实记载——① 底面安装管显式不入代理（合法堆叠，非漏测）；② 套筒孔/毂环内孔按保守**过覆盖**处理（宁多报不漏报）；③ 弧线量化残余 ~1.9% 材质采样点未覆盖、方向偏「**少盖**」（即明确承认存在少盖残余，绝对保守的内缩方案已记载、未采用）；④ 盒级正反例执行器为资产层比较器，core 引擎不读覆盖盒。
- 全仓无 `complete: true`、无「零漏检/zero-miss」断言；`coverage: 0.9812 / solidSamples: 3412`（01 号日志）是**采样证据，不是验收阈值**（实施文档 §2.3 原文「采样只做证据不做验收阈值」）。**本交付不声称 4740 碰撞代理精确零漏检**。

---

## 5. 资产覆盖到 core 常驻消费：未完成（C2 边界仍开）

- 实码核证（本会话 grep）：`src/core/core.js`、`src/core/builder.js`、`src/core/candidates.js` 对 `assets-v1` **零引用**——core 引擎不消费资产覆盖层（碰撞盒、能力、接口证据均不入引擎判定路径）。
- 桥接换算 `lduBoxesToCoreGridBoxes` 仅出现在 `src/core/assets-v1/units.js`、`src/core/assets-v1/collision-fixtures.js`、`tools/catalog-migration-shadow.mjs`、`test/catalog-migration.test.mjs`——**影子桥接只存在于迁移工具与测试，不是常驻引擎路径**，本交付不将其写成常驻消费。
- 引擎可见的如实差异被保留而非掩盖：`assets audit` 对 4740 报 `box-count-mismatch`（能力层 44 盒 vs 引擎 1 盒）+ `coordinateAudit { assetToEngineCovered: 44/44, engineToAssetCovered: 0 }`（引擎单盒含碗内虚空），05 号日志 `B2.audit-tri-compare` PASS 即建立在该如实差异上。

---

## 6. 「一期语义测试缺位」的历史口径（只写有证据事实）

涉及文件：`docs/catalog-migration-implementation.md` §7.1 勘误称一期断言文件「在当时的工作区与 git 历史中均不存在（后被移出 test/）」，而 `docs/catalog-semantics-delivery.md` §2/§6 记录一期会话实跑过 `node --test test/catalog-semantics.test.mjs` 9/9 并把它列为「新增(??)」。两说并存，本会话可证事实如下：

1. **git 全历史零命中**（本会话实跑 `git log --all --oneline -- test/catalog-semantics.test.mjs` 与 `--diff-filter=A` 均为空；`git show HEAD:test/catalog-semantics.test.mjs` 不存在）：该文件**从未进入任何提交**，任何历史口径都只能落在未跟踪文件层面。
2. **现势**：文件存在于 `test/`（`git status` = `??` 未跟踪，mtime 2026-11-08 16:15），即回植后状态；本期套件 04 号 9/9、07 号全绿均基于此文件。文件头注释自述「一期落盘时以未跟踪文件存在，后被移出 test/（仅存 .tmpwork/ab-catalog-semantics.test.mjs 作为 A/B 探针）……本次按独立审查决议回植」。
3. **两个中间态各有其一侧证据**：一期交付文档记录了该路径 9/9 的实跑（文件当时在 test/ 存在的一侧证据）；二期文档与 `.tmpwork/ab-catalog-semantics.test.mjs`（现存磁盘、`git log --all` 零命中）记录了迁移窗口时 test/ 内无此文件的一侧证据。**两个会话之间不存在任何快照类证据，谁在何时把文件移出 test/ 无法证明，本文不做臆测**；唯一可硬证的是「从未入库 + 现已回植且 9/9 全绿」。
4. 风险登记：该文件至今未跟踪，历史分段（一二期文档）对其存在性的表述差异已在两文就地加注指向本文 §6；后续任何提交应将其纳入版本控制，否则该钉住断言仍有单点丢失风险。

---

## 7. 测试命令与结果（本收口会话实际执行面）

- **未重跑全套件**（约束：全量回归由主脚本执行）；07 号 TAP 尾部与 `not ok` 计数为**日志实读**，非本次执行。
- 本会话实跑的只读短探针（均不写盘）：① CRLF 归一哈希复算 4 项 sourceHashes → 全 FRESH；② definitions 4609 份 schemaVersion/revision 全量扫描 → 全 1.1.0；③ `git diff -U0` 精确计数（计划 69 行 = 20 revision + 49 contentHash；夹具 18 行全 contentHash）；④ `node cli/brickkit.mjs validate examples/60239.brick.json --seam-audit --motion-audit` → 0E/0W/恰 1 条 gravity-overhang-uncertain（0.073）+ `stats.gravityOverhangUncertain: 1`；⑤ 备份目录/重分类报告/幂等报告三份机读产物实读。
- 迁移前后的命令级结果对照：迁移前 07 号曾 711/707/4 fail（4 条全部 `asset-lock-index-stale`，K2 同源，apply S3 自愈）；迁移后 711/711/0。

---

## 8. 备份与恢复路径

- 备份目录：`out/catalog-migration-shadow/backup-2026-11-08T08-45-04-187Z/`（完整覆盖 apply 前磁盘现势：index.json、definitions 4609 份、profiles、overrides 含 `_archive`、fixtures、fixtures-collision、_locks 2 份）。
- 恢复机制：迁移任一步失败自动 `restoreFromBackup` + 恢复后自检（`verifyStore` + 锁取证），恢复自身失败也接住上报（`tools/catalog-migration-lib.mjs:394-424`；故障注入测试 E3/C3 在 03 号 13/13 内）。已知边界：夹具目录备份不含 `make-fixtures.mjs` / `fixtures-report.json`（二者非锁、迁移不写它们，恢复范围 = 写入范围）。
- 当前无需恢复：正式目录已是迁移后状态且幂等 no-op 通过；备份仅作回滚保险。

---

## 9. 剩余限制（真实遗留，非已完成项）

1. **C2 未完成**：core 引擎仍不消费资产覆盖层（§5），影子桥接非常驻；引擎侧碰撞判定依旧使用目录单盒/多盒近似，4740 的 44 盒代理只作用于资产审计与夹具执行。
2. **P6 残余**：仅 4740 完成单位归一（spec@2/ldu）；无 spec 的 legacy 格/片条目保持只读兼容 + 显式 `collision-boxes-unit-mixed` 告警路径（当前 overrides 顶层仅 4740 一份，实读）。
3. **4740 无零漏检声明**：~1.9% 弧旁少盖残余、底管排除、套筒孔过覆盖均如实登记（§4）；如需绝对保守需另行立项内缩方案。
4. **重力不确定盲区**：proxyUnreliable 分量 overhang=0 或缺审计字段时无可判据输出（§3 的「未知≠安全」边界）；根治依赖质量代理升级，属移交项。
5. **`test/catalog-semantics.test.mjs` 未跟踪**：从未入库，现势仅在磁盘（§6.4）。
6. **工作区未提交**：迁移产物（index/definitions/overrides/夹具/计划的重冻结）与本文档均停留在工作区；按约束本会话不提交、不推送。
