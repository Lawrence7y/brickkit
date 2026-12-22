# BrickKit P0–P3 Optimization & Verification Readiness (`TEST_READY`)

**Status（本轮唯一数字真源，2026-12-22）:** 在 Phase 16 之后，Phase 40–57 的 9 个提交（`6cd4dde1`…`cfc3b2ed` + `92de7eec`）已落地并跑通全量验证：**`npm test` 5,927 项 / 5,919 pass / 4 fail（4 项均因 3020 的 assetLock 旧 contentHash，已在 `92de7eec` 重钉，修复后 `assets-assembly` + `catalog-semantics` 58/58 通过）、`npm run test:e2e` 143/143 pass、`npm run test:fast` 295/295 pass（26 文件）**；`catalog-verify` **4,714 / 4,714（`hardErrors: []`）**，`dist/viewer.html` **10,501 KB / baked parts 120 / SHA-1 `2252c7c7…`**，三份冻结基准 `--only hash` 全 `bench-passed`，`eval-holdout` 仍 **exit 4（0 字节 ledger）**，`--check-fixture` exit 0（4/4 复算匹配），规范三副本 4/4 PASS。下方保留 2026-12-11 Phase 16 及更早的历史记录作对照。

**Status（2026-12-11，上一版唯一数字真源）:** 继 Phase 5–15 与收口止损合入后，本轮完成 **按零件爆炸图物理连通修复（`193f1dea`）+ Phase 16 双包（`e4a66277` P16-A + `262a92f6` P16-B + `1a6eaaed` 脚手架表头逐字节对齐）** 并跑通全量验证：
- **按零件爆炸图物理连通修复（`193f1dea`）**：修复 `src/viewer/assembly-offsets.js` 中 `multidirExplodeOffsets` 仅按 `snap.on`/`mount` 划分连通块导致显式 `at` 坐标堆叠模型（如灯笼 50/89 件、黄灰小飞船 57/90 件）被误判为 `detachedRoots` 锁死 `Y=0` 粘连重叠的缺陷；改为 Union-Find 物理连通分量（`snap`/`mount` + `partsConnected` + 接触相邻）+ 主体最底层 `mainRank` + 对称径向发散 + 48 轮 3D 零穿模松弛，重建 `dist/viewer.html`（`10,030 KB`，`baked parts: 120`）；`lantern` / `spaceship` / `cottage` / `mecha` / `60239` 展开全部 **0 碰撞重叠**，新增 `test/explode-multidir-offsets.test.mjs`（3 项）。
- **Phase 16（真实桌面白纸 `subject-ring` 掩膜救援 + 结构化零件形态处方 + 3 项 CLI 假绿/闭环修复 + AI 模型能力分级标准与统一评测工具，`e4a66277` / `262a92f6` / `1a6eaaed`）**：
  - **P16-A（`subject-ring` 低对比度掩膜与结构化处方，`e4a66277` / `1a6eaaed`）**：① 在 `src/core/convert/low-contrast-mask.js` / `photo-io.js` / `vh-diagnose.js` 新增显式 `subject` 框内环形带亮背景救援（`scope: 'subject-ring'`，严守不碰冻结 `mask-extract.js` 且默认逐像素不变）：合成暗桌面白翼恢复 `2,707/2,707` 像素且框外零泄漏；真实桌拍黄灰小飞船 `top_88`（关闭旧白底自动救援时）由 `7,039 → 22,653` 前景像素（`5.15% → 16.58%`，框外 `+0`）；非白纸 14 张图与无框 `60239` 逐位零变化；② 在 `src/core/convert/seam-symmetry.js` 与 `scaffold-plan.js` 为 `|thicknessMismatch| >= 0.18` 等处方生成可执行标准件形态建议 `partSuggestions` 并随脚手架注释输出（`1a6eaaed` 恢复无处方纯朝上模型表头逐字节一致性）。新增 `test/phase16-subject-low-contrast-and-prescriptions.test.mjs`（9 项）。
  - **P16-B（3 项 CLI 闭环缺陷修复 + AI 模型能力分级标准与评测工具，`262a92f6`）**：① `cli/brickkit.mjs` 修复 `diff` 恒带 `degradedAudit` 并新增 `--strict-degraded` 拦截关键视角降级假绿、`eval-gt` 接入 `--ceilings`/`--model` 走 `tools/part-f1-gate.mjs`（缺上界 fail-closed `ceiling-missing`）、`booklet` 改用 `pdfjs-dist` 读取真实 PDF `numPages` 作 `pages`（原 DOM 计数降为 `domPages` 并附 `pageCountNote`）；② 新增 `docs/model-tier-standard.md`（定义固定双题盲测考卷 + 四维硬门槛 D1–D4 + Tier A/B/C 准入分级）与 `tools/eval-agent-tier.mjs`（导出 `evaluateSingleModelRun` / `classifyAgentTier`，fail-closed 拦截假绿/自比/缺证据，支持 `--json` / `--md`）；③ 将新单测纳入 `tools/run-fast-tests.mjs`（20 文件）。新增 `test/phase16-cli-gates-and-model-tier.test.mjs`（28 项）。
  - **全量回归实测（`main@1a6eaaed`，2026-12-11）**：单条命令 `npm run test:all`（31m45s）全绿 exit 0——`npm test` **2,532 / 2,532 PASS（11 suites，0 fail / 0 skip / 0 cancelled，1,755.4s）** + `npm run test:e2e` **142 / 142 PASS（147.5s）**，合计 **2,674 / 2,674 PASS**；`npm run test:fast` **227 / 227 PASS（20 文件，0 fail / 0 skip）**；`--check-fixture` 严格模式 exit 0（4/4 全复算匹配）、三份冻结基准 `--only hash` 全 `bench-passed`（`lantern 35/35`、`cottage 29/29`、`mecha 29/29`）、`eval-holdout.mjs` exit 4（0 字节 ledger）、规范三副本 3/3 PASS；`phase16-pkg-a/b` worktree 与分支已清理。
- **Phase 15（屋顶 BOM 颜色一致性 + 窄翼板层识别 + SNOT 2a/2b 边界修复 + 低对比度/白底白件掩膜增强通道 + `npm run test:fast` 与文档口径清理，`ea53c81e` / `013a89df`）**：
  - **P15-A（下游零件拟合与 SNOT 边界修复，`ea53c81e`）**：① 在 `src/core/convert/parts/part-accurate-fitter.js` 为显式 `preserveRoofSlopes` 的 BOM 路径增加弱颜色一致性代价，将 `cottage BOM` 进一步抬升至 **Connection F1 `0.1661`**（P14 `0.1429` → `0.1661`）、**PosAcc `0.2208`**（`0.1948 → 0.2208`）、Part+Color `0.5563 → 0.5695`（仍低于默认 `.6093` 约 `0.0398`，诚实保持 opt-in）；② 在 `src/core/convert/parts/course-phase.js` 与 `part-accurate-fitter.js` 新增显式 `inferLateralPlateLayers: true`（横向成对窄翼板层识别），固定锐利壳上 `mecha.plain` 从 `0.3066 / 0.0876 / 0.0141` 升至 **`0.3401 / 0.1224 / 0.0202`**（同样诚实保持 opt-in）；③ 在 `src/core/convert/parts/snot-channel.js` 修正通路 `2a` 负轴整格边界相邻搜索、清理不可达死分支，并按法向平面隔离 `2b` 薄皮游程；④ 默认 8 格照片产物逐字节一致、GT-Voxel 6 格逐项一致，14 格全 0 error / 6 结构码全 0 / 单连通 / BOM `deficits: {}`。新增 `test/phase15-bom-conn-and-snot.test.mjs`（7 项）。
  - **P15-B（通用低对比度/白底白件掩膜增强通道 + `npm run test:fast` + 文档口径清理，`013a89df`）**：① 新增 `src/core/convert/low-contrast-mask.js`（已纳入 F22 门禁）并经 `photo-io.js` / `vh-diagnose.js` / `photo-baseline.js` / CLI `--low-contrast-mask` 透传显式 `lowContrastRescue: true`（**不触碰冻结文件 `src/core/diff/mask-extract.js`**，默认 `false` 逐像素不变）：在 `60239` 六向控制图上，逐视角完美投影召回 **`19%–63% → 45.6%–83.9%`**、`carveVisualHull` 3D IoU **`0.0611 → 0.4620`**、端到端 `plain` 3D IoU **`0.3868 → 0.5415`**（Part-only `0.0600 → 0.0853`，0 error / 6 结构码全 0 / 单连通）；`lantern`/`cottage`/`mecha` 全部 14 张图被亮背景门禁拒收、掩膜 SHA 与默认逐位一致；如实披露并正向钉住 `60239 BOM` 在更完整掩膜上 Part-only `0.6107 → 0.2667` 的已知退化；② 新增 `npm run test:fast`（`tools/run-fast-tests.mjs`，19 文件、纯前台 `windowsHide: true` 无黑窗，不改 `test`/`test:e2e`/`test:all`）；③ 同步清理 `README.md` / `TEST_READY.md` §5 / `docs/交付状态.md` 的历史过期红项。新增 `test/phase15-low-contrast-mask-and-fast-test.test.mjs` 与 `test/phase15-fast-entry-contract.test.mjs`（合计 13 项）。
  - **全量回归实测（`main@013a89df`，2026-12-11）**：单条命令 `npm run test:all`（33m58s）全绿 exit 0——`npm test` **2,492 / 2,492 PASS（11 suites，0 fail / 0 skip / 0 cancelled，1,886.2s）** + `npm run test:e2e` **142 / 142 PASS（149.3s）**，合计 **2,634 / 2,634 PASS**；`npm run test:fast` **199 / 199 PASS（19 文件，0 fail / 0 skip，70.0s）**；`--check-fixture` 严格模式 exit 0（4/4 全复算匹配）、三份冻结基准 `--only hash` 全 `bench-passed`（`lantern 35/35`、`cottage 29/29`、`mecha 29/29`）、`eval-holdout.mjs` exit 4（0 字节 ledger）、规范三副本 3/3 PASS；`phase15-pkg-a/b` worktree 与分支已清理。
- **Phase 14（双坡屋顶观测阶梯课程锚定 + SNOT 通路 1 侧甲候选轮换回退 + 一键全模型 Part-F1 基线复测工具，`890d4100` / `83c3d223` / `8ccf0b91`）**：
  - **P14-A（双坡屋顶观测阶梯课程锚定，`890d4100`）**：在 `src/core/convert/parts/surface-classifier.js`、`course-phase.js` 与 `part-accurate-fitter.js` 落地观测屋脊双坡三片阶梯课程锚定（`roofCourseStarts`）与首次铺砌/补铺/重铺/BOM 回填斜坡朝向校验；显式开启 `preserveRoofSlopes: true` 时 **`cottage BOM`** Connection F1 **`0.0743 → 0.1429`（1.92×）**、PosAcc **`0.0649 → 0.1948`（3.0×）**、屋面斜坡召回 `7/10 → 8/10`，**`cottage plain`** Part-only `0.5333 → 0.5578`、Part+Color `0.4533 → 0.4626`、斜坡召回 `0/10 → 8/10`；因 `plain` 伴随 Connection `0.1242 → 0.1027`、`BOM` 伴随 Part+Color `0.6093 → 0.5563` 的权衡，诚实保持显式 opt-in，默认 14 格与 28 份回放逐位零退化。新增 `test/phase14-roof-phase-and-slope.test.mjs`（5 项）。
  - **P14-B（SNOT 侧甲候选表轮换回退 + 一键全模型基线复测工具，`83c3d223` / `8ccf0b91`）**：① 在 `src/core/convert/parts/snot-channel.js` 将通路 1 侧甲层改为整张候选表轮换回退（`cladRotate = 0` 与旧实现逐位一致，失败轮次原子回滚），修复发现多件侧甲却只试首件 `3023` 的通用缺口，GT-Voxel `mecha plain` Part+Color `0.1633 → 0.1769`，默认照片 8 格与 `60239` 冻结上界零退化；② 新增纯确定性 CLI 工具 `tools/refresh-part-f1-suite.mjs`（支持 `--out-dir`/`--models`/`--no-bom`/`--json`/`--md`），一条命令复跑四模型×双变体真重建 + `validate` + `eval-gt --ceilings` + `bench-model-tiers --suite --pred-dir`，实测确认 **`lantern.plain` 与 `cottage.plain` 现已双双 PASS 全部 Part-F1 门禁**（`mecha` / `60239` 如实报 `part-only-low`），并已同步刷新下文 §3.2 对比表；③ 新增 `test/phase14-snot-symmetry-and-suite.test.mjs`（14 项，`8ccf0b91` 修复 Windows 跨盘临时路径拼接）。
  - **全量回归实测（`main@8ccf0b91`，2026-12-11）**：单条命令 `npm run test:all`（31m05s）全绿 exit 0——`npm test` **2,472 / 2,472 PASS（11 suites，0 fail / 0 skip / 0 cancelled，1,716.0s）** + `npm run test:e2e` **142 / 142 PASS（146.8s）**，合计 **2,614 / 2,614 PASS**；`--check-fixture` 严格模式 exit 0（4/4 全复算匹配）、三份冻结基准 `--only hash` 全 `bench-passed`（`lantern 35/35`、`cottage 29/29`、`mecha 29/29`）、`eval-holdout.mjs` exit 4（0 字节 ledger）、规范三副本 3/3 PASS；`phase14-pkg-a/b` worktree 与分支已清理。
- **Phase 13（下游恢复立柱跨接闭合 + 双坡屋顶支撑行 opt-in 保护 + `60239` 低仰角雕刻归因与守卫，`62e0815c` / `bfc9dce3` / `ff5ff90b`）**：
  - **P13-A（恢复立柱跨接闭合 + 屋顶保护 opt-in，`62e0815c`）**：① 在 `src/core/convert/parts/part-accurate-fitter.js` 落地 `closeRecoveredPillarSpans`（针对上游 `restoredColumns` 在端盖真实凸点/底孔平面间闭合 1×1 连续立柱，逐段重拍几何快照、保护侧装/强制板层/非 round 提示与完整结构审计回滚），使 **`lantern plain`（真实实拍无 BOM）** 实现巨大跃升——**Part-only `0.4595 → 0.6216`（`+0.1621`）**、**Connection F1 `0.0909 → 0.2022`（2.22×，逼近 GT-Voxel Oracle 的 `0.2472`）**、**PosAcc `0.1250 → 0.2386`（1.91×）**；在带 `observations v2` 先验下进一步升至 **Part-only `0.6623` / Connection `0.2604`**；② 在 `surface-classifier.js` / `hollow-shell.js` 落地双坡屋顶内侧支撑行保护并设为显式 `opts.preserveRoofSlopes`（默认关闭以避免 `cottage` 连接/落位回退）。新增 `test/phase13-pillar-connection-and-slope.test.mjs`（10 项），14 格零回归。
  - **P13-B（低仰角与 `60239` Visual Hull 归因与回归守卫，`bfc9dce3`）**：逐视角反投影证明 `getCameraProjection` 与小仰角（`el=0/5/10/15°`、`±88°` 顶底）几何投影链本身正确（换完美掩膜 `60239` 雕刻 IoU 由 `0.0611 → 0.5217`），真正根因是 **`60239` 白车（`L*=81`）拍在纯白背景（`L*=100`）上导致上游 `src/core/diff/mask-extract.js` 逐视角掩膜仅覆盖真值投影的 19%–63%**，且在冻结上界硬门禁（`reachColor >= 7 / partColorMax >= 0.143`）下与抬高 3D IoU 互斥，故诚实保持 `src/` 零 diff，新增 `test/phase13-low-elevation-visual-hull.test.mjs`（18 项归因与 8 格守卫）。
  - **测试口径同步（`ff5ff90b`，如实披露）**：Phase 5 实心粗壳时代 `test/phase5-vlm-ab-harness.test.mjs:496` 曾用单向代理式 `armB.length <= armA.length`（当时 `245 → 203` vs 真值 `88`）；Phase 13 锐利空心壳下 `armA` 缩至欠件 `60` 件、`armB` 补齐真实柱/板至 `66` 件（更逼近真值 `88` 且 `F1 0.6216 → 0.6623`、`Conn 0.2022 → 0.2604`），已修正为对过碎/欠件双向均严格的 `|armB - truth| <= |armA - truth|`。
  - **全量回归实测（`main@ff5ff90b`，2026-12-10）**：单条命令 `npm run test:all`（30m39s）全绿 exit 0——`npm test` **2,453 / 2,453 PASS（11 suites，0 fail / 0 skip / 0 cancelled，1,683.5s）** + `npm run test:e2e` **142 / 142 PASS（153.5s）**，合计 **2,595 / 2,595 PASS**；`--check-fixture` 严格模式 exit 0（4/4 全复算匹配）、三份冻结基准 `--only hash` 全 `bench-passed`（`lantern 35/35`、`cottage 29/29`、`mecha 29/29`）、`eval-holdout.mjs` exit 4（0 字节 ledger）、规范三副本 3/3 PASS；`phase13-pkg-a/b` worktree 与分支已清理。
- **Phase 12（上游 Visual Hull 柱证据恢复与 BOM 安全晋升 + 逐线自相关与 2D 相位折叠双轴 `stud-pitch` 检测，`754ad47b` / `5e5c32ac`）**：
  - **P12-A（上游 Visual Hull 柱证据与锐利壳选择器，`754ad47b`）**：在 `src/core/convert/vh-diagnose.js`、`src/core/convert/vh-scale-policy.js` 与 `src/core/visual-hull.js`（仅雕刻/重投影段）落地对向斜视两端受支撑立柱段恢复与柱间空隙重雕、高置信水平左右轴独立复核及 BOM 安全晋升至 `sharp` 锐利壳（不破坏非 `partAccurate` 默认路径与 `vlm-observation-priors` 冲突空腔裁剪保护）。**关键跃升**：① **`lantern plain`（真实实拍，无 BOM）** 3D Voxel IoU **`0.6148 → 0.7109`**、4 根外围立柱 100% 命中（独立细段 `0 → 8`）、**Part-only `0.3919 → 0.4595`**（跨过 `0.3908` 门限）、Part+Color `0.2703 → 0.2838`、**Connection F1 `0.0303 → 0.0909`（3.0×）**、**PosAcc `0.0568 → 0.1250`（2.2×）**；② **`cottage bom`** 成功从 `legacy` 晋升 `sharp`，Part-only `0.9664 → 0.9801`、Part+Color **`0.5638 → 0.6093`**、Connection `0.0669 → 0.0743`、BOM 守恒率 **`0.9351 → 0.9610`**（`deficits: {}`）。新增 `test/phase12-visual-hull-selector.test.mjs`（4 项）。**如实权衡**：`lantern` 端面斜坡精确召回由 `12/33 → 0/33`；`lantern/mecha/60239` 三个 BOM 变体暂保留基线路径以避免守恒率或着色退化。
  - **P12-B（逐线自相关 + 2D 折叠双轴 `stud-pitch` 检测，`5e5c32ac`）**：① 在 `src/core/convert/layer-profile.js` 新增 `estimateStudPitchPooled`（逐线 3 抽头平滑 + 高通归一化自相关按「方差 × 线长」加权投票、各向同性检验、`foldGridEvidence` / 2×2 子窗 `foldEvidenceTiled` 2D 相位折叠、显式优先级谐波抑制与 `rotatedExtent` 旋转无关格数，45° 斜拍长方形底面显式 `lattice-rotation-ambiguous` fail-closed；旧 1D 口径保留为无 RGBA 合成掩膜回退 `estimateStudPitchLegacy` 且永不判 `reliable`）；② 在 `src/core/convert/photo-baseline.js` 将 `corroborateStudPitch` 掩膜高度升至 `640` 并限定仅 `reliable: true` 视角计票。新增 `test/phase12-stud-pitch-scale.test.mjs`（20 项，11 项高难合成凸点正例 100% 精准检出，5 类反例与 45° 长方形 100% fail-closed）。**如实物理边界**：仓内 4 份夹具顶/底图本身缺乏可辨识凸点阵列（渲染图为单色面/粗描边、实拍稀疏且运动模糊，逐线支持率 `< 1%–26%`），因此仍诚实保持 `baseline-proportional` / `absoluteScaleVerified: false`，无假阳性。
  - **全量回归实测（`main@5e5c32ac`，2026-12-10）**：单条命令 `npm run test:all`（37m43s）全绿 exit 0——`npm test` **2,425 / 2,425 PASS（11 suites，0 fail / 0 skip / 0 cancelled，2,110.3s）** + `npm run test:e2e` **142 / 142 PASS（149.6s）**，合计 **2,567 / 2,567 PASS**；`--check-fixture` 严格模式 exit 0（4/4 全复算匹配）、三份冻结基准 `--only hash` 全 `bench-passed`（`lantern 35/35`、`cottage 29/29`、`mecha 29/29`）、`eval-holdout.mjs` exit 4（0 字节 ledger）、规范三副本 3/3 PASS；`phase12-pkg-a/b` worktree 与分支已清理。
- **Phase 11（锐利壳细柱抖动恢复 + SNOT 2a 证据门槛扩容 + 去斑自证闸门与色度补偿归因，`01a35f3f` / `a6af132f` / `0d2caa78`）**：
  - **P11-A（锐利壳拓扑与 SNOT 2a 默认预算，`01a35f3f` / `a6af132f`）**：① 在 `src/core/convert/parts/part-accurate-fitter.js` 落地锐利壳连续细柱检测（`detectIsolatedColumns` 新增 `recoverJitter`，按每片水平连通分量识别细截面并在柱心不中断且前后两片一致时跨越单层膨胀）；② 在 `src/core/convert/parts/snot-channel.js` 与 `part-accurate-fitter.js` 将 `2a` 默认预算由 `0/1` 扩至 `3`，对 BOM 第 1 件及无 BOM 第 2–3 件施加观测占据（≥2/3）与外露面色一致（≥2/3 且 ≥2 格）双自证门槛（`2b`/`2c` 经消融无正收益维持默认 `0`）；③ 集成测试检出初版 `longBrickRetile` 仅靠压分母抬 `mecha` 无先验基线却破坏 `vlm-observation-priors` `P4B.5` 不劣化防线，已在 `a6af132f` 诚实撤回。新增 `test/phase11-realphoto-topology-and-snot.test.mjs`（4 项）。**如实定位**：`lantern` 实拍 Connection F1 未升的根因已锁定在上游 Visual Hull sharp 候选选择器（另一候选已恢复 4 根外围立柱，被水平侧视对称约束否决），留作后续上游 Visual Hull 专项。
  - **P11-B（去斑自证闸门 + 彩色件色度补偿归因，`0d2caa78`）**：① 在 `src/core/convert/parts/surface-color.js` 为 `regularizeColorBuffer` 新增自身像素自证闸门（`selfEvidenceK`，生产路径 `K=2`，无 `rgbColors` 时退回旧行为），在 `mecha` 无 BOM 精准否决 5 格被邻域票误改的体素，修复 Phase 10 遗留回归使 **`mecha` 无 BOM `Part+Color` 从 `0.0730 → 0.0876（+0.0146）`**（同步上调 Phase 10 防线下限锁住不倒退）；② 落地纯观测、无真值、确定性的 `recoverChromaBuffer` / `shouldAcceptChromaRecovery`（赤字闸门 + 有界恢复 + 单调写回）并完成三类朴素色度方案消融证否（实拍夹具 `C*obs/C*pal` 中位 `0.7–0.8`，合成控制图 `1.0–1.3`，纯观测无法无损分开），故 `surfaceColorChromaRecovery` 默认保持关闭；③ 核实 `partAccurate` 默认与显式 `surfaceColor: true` 已走同一通路，14 格（6 变体 + 60239）除 `mecha plain +0.0146` 外全部持平，Part-only / Connection / 6 项结构码 / `60239` 冻结上界（`reachColor 7 / partColorMax 0.143`）零退化。新增 `test/phase11-chroma-and-color-channel.test.mjs`（20 项）。
  - **全量回归实测（`main@0d2caa78`，2026-12-10）**：单条命令 `npm run test:all`（24m57s）全绿 exit 0——`npm test` **2,401 / 2,401 PASS（11 suites，0 fail / 0 skip / 0 cancelled，1,355.5s）** + `npm run test:e2e` **142 / 142 PASS（139.0s）**，合计 **2,543 / 2,543 PASS**；`--check-fixture` 严格模式 exit 0（4/4 全复算匹配）、三份冻结基准 `--only hash` 全 `bench-passed`（`lantern 35/35`、`cottage 29/29`、`mecha 29/29`）、`eval-holdout.mjs` exit 4（0 字节 ledger）、规范三副本 3/3 PASS；`phase11-pkg-a/b` worktree 与分支已清理。
- **Phase 10（脚手架 SNOT 挂接重放 + 光度响应曲线与双估计量表面颜色共识，`a00ea6a6` / `76bea46d`）**：
  - **P10-A（脚手架 SNOT 挂接重放与 2a 默认激活，`a00ea6a6`）**：① 修复 `part-accurate-fitter.js` 中 `normalizeIdsAndSteps` 对 `mount`/`snap.on` 的同步重映射、修剪阶段保护被引用父件、以及零件替换后 `snap.stud` 索引同步；② 修复 `snot-channel.js` 回放/回滚保留挂接元数据、已占用侧凸点检查、SNOT 层级编码与低于地面拦截；③ 修复 `scaffold-plan.js` 仅在存在侧装/依赖引用时发射必要 `id`/`mount`/`snap`/非派生 `rootAt` 并按父先子后拓扑排序，纯朝上模型输出逐字不变；④ 无 BOM 拟合默认开启 1 件 `2a` 侧凸点挂甲（`lantern plain` SNOT `2 → 3`、Part-only **`0.3784 → 0.3919`**、Conn `0.0300 → 0.0303`，其余 5 格与 GT-Voxel 6 格零退化；BOM `2a`/`2b`/`2c` 经实测保持显式开启）。新增 `test/phase10-scaffold-snot-replay.test.mjs`（10 项，含 10 份脚手架 `.mjs` round-trip 与 `recompute` 实体盒不变式校验）。
  - **P10-B（光度响应曲线 + 双估计量颜色共识，`76bea46d`）**：在 `src/core/convert/parts/surface-color.js` 与 `src/core/visual-hull.js` 落地单调分段线性光度响应曲线（`estimatePhotometricResponse`，纯观测/无真值/确定性 2 轮收敛，仅限灰阶↔灰阶重判缓冲区）与分布集中度采纳守卫（`shouldAcceptPhotometricResponse`，守住 `60239` 冻结基准 `reachColor 7 / partColorMax 0.143`），将 `applySurfaceColors` 升级为「外露面取样 + 体素缓冲区表层多数票」双估计量共识并新增掩膜内缩（`maskInterior`）与采样窗（`sampleAperture`）。显式开启 `surfaceColor` 时 **`cottage` 无 BOM `Part+Color` `0.3733 → 0.4533（+0.0800）`**，其余 5 变体与 Part-only / Connection / 6 项结构码零退化；新增 `test/phase10-surface-color-fidelity.test.mjs`（19 项）。**如实缺口**：`mecha` 与 `60239` 因守卫拒绝亮度响应曲线而暂未改善，彩色件色度衰减（如红 `4 → 320`）需后续独立做色度补偿。
  - **全量回归实测（`main@76bea46d`，2026-12-10）**：单条命令 `npm run test:all`（22m26s）全绿 exit 0——`npm test` **2,377 / 2,377 PASS（11 suites，0 fail / 0 skip / 0 cancelled，1,204.1s）** + `npm run test:e2e` **142 / 142 PASS（139.5s）**，合计 **2,519 / 2,519 PASS**；`--check-fixture` 严格模式 exit 0（4/4 全复算匹配）、三份冻结基准 `--only hash` 全 `bench-passed`、`eval-holdout.mjs` exit 4（0 字节 ledger）、规范三副本 3/3 PASS；`phase10-pkg-a/b` worktree 与分支已清理。
- **Phase 9（真实照片 Visual Hull 保真度 + 能力驱动 SNOT 通道，`b2c1f59c` / `db234043` / `b492f1aa`）**：
  - **P9-A（真实照片 Visual Hull 保真度，`b2c1f59c`）**：在 `src/core/visual-hull.js`、`src/core/convert/vh-diagnose.js` 与 `src/core/convert/vh-scale-policy.js` 落地 `carveFidelity: 'sharp'` 锐利视觉壳雕刻（含纯斜视近距针孔透视修正、多视角对称性联合校核 `auditBuiltSilhouettes` 与 `chooseSharperVisualHull` 候选门禁，无硬编码套装分支）。新增 `test/phase9-visual-hull-fidelity.test.mjs`（10/10 PASS）。**真实照片无 BOM `--part-accurate` 实测大幅跃升**：
    - `lantern`：3D Voxel IoU **`0.1905 → 0.6148`**（体素填充率 `64.06% → 18.56%`，逼近 GT `15.44%`），Part-only **`0.3511 → 0.3784`**、Part+Color `0.2672 → 0.2703`、Connection **`0.0109 → 0.0300`（2.75×）**、PosAcc `3.41% → 5.68%`、`diff 0.8871`（门禁全过）。
    - `cottage`：3D Voxel IoU **`0.4682 → 0.6182`**（填充率 `100% → 68.97%`，屋顶斜坡识别 `0 → 40` 对齐 GT `39`），Part-only **`0.4371 → 0.5333`**、Part+Color **`0.2517 → 0.3733`**、Connection `0.1095 → 0.1242`、`diff 0.9721`（门禁全过）。
    - `mecha`：3D Voxel IoU `0.7177 → 0.7266`，Part-only **`0.2721 → 0.3066`**、Part+Color `0.0544 → 0.0730`、Connection `0.0103 → 0.0141`、`diff 0.8777`（门禁全过）。
  - **P9-B（能力驱动 SNOT 通道，`db234043`）**：重写 `src/core/convert/parts/snot-channel.js`（+1,572 行），以目录元数据（`sideStuds`/`sideFaces`/`kind`）动态发现核心件（`discoverSnotCores`，覆盖 `30414`/`4070`/`99206`/`99780`/`99781`/`36840` 等）与侧甲件（`discoverSnotCladdings`，覆盖板/光面瓦/圆件/楔形/斜坡/跳板/夹板），新增三条带原子回滚与严格 BOM 零超用校验的通道（`2a` 裸露侧凸点直接挂甲、`2b` 1 格薄皮换核心+侧甲、`2c` 原地重定向）。显式开启 `snotMaxSideCladdings: 8` 时 `mecha BOM` 产出 2 件真实 `up !== '+y'` 侧甲（`Part-only 0.9643 → 0.9765`，0 error / 0 结构警告）；新增 `test/phase9-snot-channel.test.mjs`（14/14 PASS）。**如实缺口**：`src/core/convert/scaffold-plan.js` 生成脚本尚未透传 `mount` 属性（按裸 `at` 重放侧装件会报面接触穿模），因此 `2a`/`2b`/`2c` 默认预算保持 `0`（显式参数开启），留作 Phase 10 首要工作项。
  - **Phase 9 集成对齐修复（`b492f1aa`）**：修复锐利壳上线后暴露的 4 项真实边界——① `part-accurate-fitter.js` 显式非连接件 `observations.surfaces`（如 `round`/`plate`）且无 `snotHints` 时抑制低填充率盲猜注入机翼/夹板家族；② `trimPlainToCap` 补齐接地守卫（`minY <= 0`）与 `gravity-topple` 不劣化守卫；③ `snot-channel.js` 在 `perIntentAudit` + `snotHints` 下按意图数适度扩充默认尝试预算（上限 48，每簇 ≥12）；④ `vh-scale-policy.js`/`vh-diagnose.js` 对称重试在显式 `hasPriors` 时传 `allowPriorAsymmetry: true`，防止调用方非对称空腔/侧装误触发对称性否决退回粗壳。
  - **全量回归实测（`main@b492f1aa`，2026-12-09）**：单条命令 `npm run test:all`（20m23s）全绿 exit 0——`npm test` **2,348 / 2,348 PASS（11 suites，0 fail / 0 skip / 0 cancelled，1,083.9s）** + `npm run test:e2e` **142 / 142 PASS（137.5s）**，合计 **2,490 / 2,490 PASS**；`--check-fixture` 严格模式 exit 0（4/4 全复算匹配）、三份冻结基准 `--only hash` 全 `bench-passed`、`eval-holdout.mjs` exit 4（0 字节 ledger）、规范三副本 3/3 PASS；`phase9-pkg-a/b` worktree 已清理。
- **Phase 8（几何特征检测 + 课程相位重同步 + 拓扑感知铺砌，`65e358fd` / `fe0ed492` / `44c6beb7`）**：
  - **P8-A（几何与课程相位，`65e358fd`）**：`surface-classifier.js` 修复 `detectRoundColumnCells` 全高否决 Bug（按连续窄截面子段提取，灯笼独立细柱 `0 → 5` 根且立方体恒为 `0`），新增斜坡向下传播（`slopeRuns`，cottage 屋顶斜坡格 `32 → 96`）与对称双坡汇聚屋脊检测（`ridges`）；`course-phase.js` 新增中间过渡薄板/屋檐相位重同步（cottage 精确切出 `y=19/1`，屋顶恢复 `20/3, 23/3, 26/3` 对齐，且仅在紧接整砖课程或带连续屋坡时重置相位）；`hollow-shell.js` 保护细柱端头与平台壳面连通。新增 `test/phase8-geometry-and-phase.test.mjs`（8/8 PASS）。
  - **P8-B + 协同集成（拓扑感知铺砌与屋脊接通，`fe0ed492` / `44c6beb7`）**：修复 `part-catalog-index.js` 无精选目录时 `fitPartsAccurate` 回落空模型的边界 bug；在 `part-accurate-fitter.js` 落地 `refineCourses`（塔架证据 + 薄臂否决）、`detectIsolatedColumns`（柱位垂直连续对齐与跨柱惩罚）、BOM 窄格预留、`aggregateCourseSurface`（课程级表面聚合）及 `surface.ridges` 屋脊带评分接通。新增 `test/phase8-connection-topology.test.mjs`（21/21 PASS）。
  - **GT-Voxel Oracle 6 格联合实测（`c110e92f` → 仅 P8-B → P8-A+P8-B 叠加）**：6 格均值 **Connection F1 `0.1000 → 0.1259 → 0.1620`**（相对旧基线 `0.0306` 提升 **5.3×**），**Part+Color F1 `0.4289 → 0.4642 → 0.4914`**，**Position Accuracy 均值 `20.85%`**（其中 `lantern plain` Conn `0.2472` / Pos `30.7%`、`lantern BOM` Conn `0.3048` / PC `0.7500` / Pos `30.7%`、`cottage plain` Conn `0.2338` / PC `0.5379` / Pos `40.3%`、`cottage BOM` Conn `0.1688` / PC `0.6400`）；真实照片 6 格（`lantern`/`cottage`/`mecha` plain+BOM）全部 0 error、6 结构审计码全 0、BOM `deficits: {}` 且零退化。
  - **全量回归实测（`main@44c6beb7`，2026-12-09）**：单条命令 `npm run test:all`（18m40s）全绿 exit 0——`npm test` **2,324 / 2,324 PASS（11 suites，0 fail / 0 skip / 0 cancelled，975.2s）** + `npm run test:e2e` **142 / 142 PASS（139.3s）**，合计 **2,466 / 2,466 PASS**；`--check-fixture` 严格模式 exit 0（4/4 全复算匹配）、三份冻结基准 `--only hash` 全 `bench-passed`、`eval-holdout.mjs` exit 4（0 字节 ledger）、规范三副本 3/3 PASS；`phase8-pkg-a/b` worktree 已清理。
- **收口止损双包（`c8cd449e` / `f5250662` / `5193a7d`）**：
  - **包 A（Fresh-clone 碰撞覆盖根治 + Phase 7 P2 清零）**：`src/core/minifig-native-interfaces.js` 与 `tools/build-minifig-collision-covers.mjs` 将 76 个 `.dat` 源指纹统一为行尾无关 `sha256Text`（CRLF→LF 归一化），重建 `src/core/minifig-collision-covers.json` 且不改 `.gitattributes` 与 `catalog/ldraw/manifest.json`；新增 `test/minifig-collision-cover.test.mjs` 回归（5/5 PASS），真实 `git clone --no-hardlinks` 下 `build-minifig-collision-covers.mjs --check` exit 0、`test/part-f1-ceiling.test.mjs` **13/13 PASS**。同步关闭 `out/phase7-audit/REAUDIT-REPORT.md` 全部 4 项 P2（`NEW-1` 跨轴填充读 `out.colors`/`out.rgbColors`、`NEW-2` 显式 `provenance` 契约、`NEW-3` 模型清单完整校验、`P2-D` 补齐 `cottage`/`mecha` 完整可复现命令）。
  - **包 B（`src/viewer/main.js` 架构瘦身）**：沿用显式 `ctx` 工厂模式抽离 `src/viewer/booklet-host.js`（`createBookletHost`，251 行）与 `src/viewer/workbench-panels.js`（`createWorkbenchPanels`，511 行）并纳入 F22 门禁，`src/viewer/main.js` 从 `6,285` 行降至 **`5,648` 行**（净减 637 行，F22 预算由 `6,300` 收紧至 **`5,800`**，留 152 行缓冲）；重建 `dist/viewer.html`（`10,028 KB`，`baked parts: 120`，SHA-1 `cf132cdf7fde4d7267728efe16c99ecd29d47535`）。
  - **全量回归实测（`main@5193a7d`，2026-12-08）**：单条命令 `npm run test:all`（17m11s）全绿 exit 0——`npm test` **2,295 / 2,295 PASS（11 suites，0 fail / 0 skip / 0 cancelled，886.8s）** + `npm run test:e2e` **142 / 142 PASS（142.3s）**，合计 **2,437 / 2,437 PASS**；`catalog-verify` **4,609 / 4,609**、`--check-fixture` 严格模式 exit 0（4/4 全复算匹配）、三份冻结基准 `--only hash` 全 `bench-passed`、`eval-holdout.mjs` exit 4（0 字节 ledger），13 个已合并残留 child worktree 已清理。
- **3D 展示态阶段动画与纯乐高 VFX（`134e6992..45e26368`）**：
  - 模块化拆分 `src/editor/showcase/{classifier,director,choreography,lego-vfx}.js` + 门面 `src/editor/showcase-motion.js`，`src/` 下保持零套装名/套装号硬编码。
  - 双层品类识别（优先读 `.brick.json` 可选 `showcase` 字段，缺省离线按零件几何/能力/机关识别 `vehicle / aircraft / rocket / creature / architecture` 与锚点）；五态阶段状态机与五次 Hermite `0.20×` 子弹时间引擎（快速入场 → 静止 → 12s 闲置彩蛋 → 任意交互 `0.28s` 平滑让权，`?shot=1` 无头模式与 `prefers-reduced-motion` 强制零偏移隔离）；纯乐高积木对象池 VFX（1×1 圆板/凸点胎烟与火箭烟圈、圆锥尾焰、28 段双翼尖空气划痕、警灯原位脉冲）与横切角色（掀盖人仔打招呼 + 车辆随机撞路障锥抛物线弹跳）。
  - 实测验证：`test/showcase-classifier-director.test.mjs`（19 项）+ `test/showcase-choreography.test.mjs`（14 项）+ `test/showcase-lego-vfx.test.mjs`（2 项）+ `test/m4-optimizations.test.mjs`（5 项）+ `test/phase7-hygiene-and-ceilings.test.mjs`（11 项）+ `test/docs-spec-consistency.test.mjs`（3 项）**54 / 54 PASS**；`npm run test:e2e` **142 / 142 PASS（139.5s）**，含新增 Playwright 真实浏览器 E2E `test/e2e/tier4-browser-workflows/02-showcase-fx-e2e.test.mjs`（2/2 PASS）。
- **P7-B（仓库治理与上界夹具可复现契约，`eb6f7db4` / `7fab597a` / `53fb11e4`）**：
  - 彻底清除 `src/manual-v2/extractor.js`（改为数据驱动 `src/manual-v2/set-registry.json`）与 `src/mcp/server.js`（`catForModel` 改为 `minifigCalibrationPolicy(model)` 三项模型数据能力判定）的历史 `60239` 条件分支；全仓 `src/**/*.{js,mjs}` 运行期套装名/套装号条件分支清零，由 `test/phase7-hygiene-and-ceilings.test.mjs` 建立静态回归绊线。
  - 在 `tools/part-reach-ceiling.mjs` 新增 `validateCeilingFixture` 与 `--check-fixture` CLI，并将 `bench/fixtures/part-f1-ceilings.v1.json` 中 `60239` 条目的 `occupancy` 与 `reproduce[]` 统一到 canonical 路径 `out/phase6-preds/60239.pa.brick.json`（保留冻结数值与 `synthetic-control` 标注，`lantern`/`cottage`/`mecha` 逐字不动）。经审计加固后，`--check-fixture` 在产物本地缺失时默认 **fail-closed（`[ceiling-unverified]`，exit 1）**（仅显式 `--allow-unverified` 降级为 warning），并对合成控制图 `provenance` 做了防篡改校验。
- **P7-A（体素双边正则化与对称配对实激活，`31c028b0` / `53fb11e4`）**：
  - 在 `src/core/convert/parts/symmetry-tiler.js` 落地 `regularizeVoxelSymmetry`（8 条硬不变量：证据门槛 `0.72` / 4 面凹坑 / `opts.hull` 上限 fail-closed / 6 连通分量守卫 / 不挖 `y=0` 地面 / `cavities` 优先 / 可旁路 / 确定性，移除同步清空 `colors`/`rgbColors` 并兼容 `Array` 与 TypedArray 底层）。
  - 在 `src/core/convert/parts/part-accurate-fitter.js` 修正对称配对 tie-break（`<` → `<=`），彻底解决 Phase 6「`symmetryCourses` 11–19 条而 `symmetryPlacements` 恒为 0」的问题，并新增 `symmetryRegularization` / `symmetryActivation` 可观测字段。
  - **如实边界（经独立对抗审计核实）**：① 4 面凹坑 + `hull` 上限在 1 格厚壳层上极为保守，四套冻结无 BOM 基准上正则化实测修改 `0` 格（零回归，完整保留 8 条契约与 19 项单测）；② 对称配对在 **`cottage BOM` 变体上三项全升**（Part-only `0.9524 → 0.9664`、Part+Color `0.5306 → 0.5638`、Connection `0.0621 → 0.0669`、守恒率 `0.9091 → 0.9351`），其余 7 个完整管线变体及四套冻结无 BOM 基准均零回归；③ 通过 `lantern BOM`（88/88 件全对 `Part-only = 1.0000`、边数 `101 vs 112`，但仅 `21/88` 落位、`meanPositionErrorStuds = 2.0014`）定性证明 **Connection F1 的核心瓶颈是全局刚体位姿配准残差，而非局部铺砌拓扑**。
- **全量联调与 Phase 7 独立复审（2026-12-08）**：
  - `main@31c028b0` 全量复跑：`npm test` **2,251 / 2,251 PASS（11 suites，207 顶层测试文件，0 fail / 0 skip，846.5s）**、`npm run test:e2e` **140 / 140 PASS（134.3s）**、`catalog-verify` **4,609 / 4,609（`hardErrors: []`）**、三份冻结基准 `--only hash` 全部 `bench-passed`、`eval-holdout.mjs` **`exit 4`（0 字节 ledger）**。
  - 独立对抗审查（[out/phase7-audit/AUDIT-REPORT.md](out/phase7-audit/AUDIT-REPORT.md)）首轮检出 `P0=0 / P1=2 / P2=4`（`--check-fixture` 缺失产物静默通过、`regularizeVoxelSymmetry` 四处边界 fail-open/克隆问题及 P2 项），全部在 `53fb11e4` 修复并补 5 项负例回归（全仓顶层用例升至 2,256 项）；独立复审（[out/phase7-audit/REAUDIT-REPORT.md](out/phase7-audit/REAUDIT-REPORT.md)）含真实 fresh-clone 对照，裁定 **`READY`（`P0 = 0 / P1 = 0 / P2 = 2`）**，8 个核心回归套件 **72 / 72 PASS**，`--check-fixture` exit `0`（4 模型全重算匹配），三份冻结基准 `--only hash` 与 `eval-holdout` exit `4` 均通过。
- **Phase 6 成果保留摘要（`075c446f..b6d3bd66`，复审 `READY`）**：P6-B `resolveAnchorBBox` + 逐轴截断诊断（`60239` 恢复 `16×11×14`，B2 上界 `0.600 / 0.143 / 0.389`）；P6-A `symmetry-tiler.js` 对称检测与对称 SNOT；P6-C `surface-color.js` 线性域照度不变匹配（快 4.3×）与抗离群 MAD 聚合；三份冻结基准全阶段实跑 `bench-passed`（`lantern-gt 0.9025` / `cottage 0.9917` / `mecha 0.9762`）。
**零件级还原进展与真实缺口（本轮如实报出，不粉饰）**：
- **区分两项不同口径**：`outsideBom === 0` 仅代表「未出现库存清单之外的件号」，真正的严格零超用口径是逐件 `used[id] <= provided[id]` 且 `deficits === {}`。
- **最新 Phase 7 实测（`bench-model-tiers --suite --pred-dir out/phase7-preds`，四模型 4/4 非自比独立评测，`selfCompareSamples: []`、`pendingSamples: []`）**：
  - 四模型无 BOM `--part-accurate`：`cottage`（74 件，`0.4371 / 0.2517 / 0.1095`）全过 3 项 Part F1 门禁；`lantern`（174 件，`0.3511 / 0.2672 / 0.0109`，加通用 `observations v2` 离线 A/B 升至 `0.4580` 跨过 `0.3908` 门限）；`mecha`（60 件，`0.2585 / 0.0408 / 0.0103`，加先验 `0.2857`）；`60239`（`16×11×14` `synthetic-control` 91 件，`0.0659 / 0.0330 / 0`，B2 上界 `0.600 / 0.143 / 0.389`，保留 `syntheticControlSamples` 与 `pendingRealPhotoEvidence`）；四模型均值 Part-only `0.2782`、Graph `0.0327`、`validatePassRate: 1.0`。
  - **BOM 守恒率（严格逐件零超用 `deficits: {}`，`spanOk: true`）**：三模型全线保持 ≥ 93%：`lantern` **`100.0%`（88/88）**、`cottage` **`93.51%`（72/77，P7-A 提升 +2.60%）**、`mecha` **`93.10%`（81/87）**。

**Verification Date:** 2026-12-11（Node 22.22.2 / npm 10.9.7 / Windows）

> **历史基线对照说明**：
> - 2026-11-30（上一交付快照，`docs/交付状态.md`）：`npm test` 1,835/1,835 + E2E 140/140。
> - 2026-12-04（Track A 竞态修复与量纲门禁后，空载实测）：`npm test` 1,986/1,986（exit 0）+ E2E 140/140。
> - 2026-12-05（Track B + 审计 P0/P1 修复后）：详见 §3.2 与 §4，本文件为全仓唯一数字真源，`README.md` 与 `docs/交付状态.md` 均引用本文件。

---

## 1. Build & Catalog Integrity

| Check | Command | Verified Result |
|---|---|---|
| Viewer & Geometry Asset Build | `npm run build`（`node build.mjs`） | exit `0`；`dist/viewer.html` `10501 KB`，`baked parts: 120`；精选包 `724` 个 `.dat` / `229` 件（`gzip 231 KB`）；按件懒加载清单 `4714` 件（声明 `14073k` 三角形 / `gzip 93.7 MB`）；可添加零件 `4079`（全库 `4714`，剔除 `635`）。`dist/viewer.html` SHA-1：`2252c7c7b43dd27405e8ade920c4dce059368251`（2026-12-22 重建，含 assets-v1 overrides 基础覆盖层与 6157 实测五盒） |
| Catalog Verify | `node cli/brickkit.mjs catalog-verify` | exit `0`：`ok: true`、`total: 4714`、`verified: 4714`、`missing: 0`；`byStatus` `stud-offset: 1145` / `protrudes: 615` / `height-error: 1943` / `match: 443` / `smaller: 568`（Phase 33 扩容 + Phase 40–57 后的现行口径） |

---

## 2. Frozen Photo Benchmark Suite

本轮**未改任何被冻结的源码、未冻任何新绑定、未动任何阈值**，直接对现有清单重跑
（`node bench/run-photo-benchmark.mjs --manifest … --runs-dir out/_sync_bench_runs`）：

| Manifest | Exit | Verdict | `diff.positive` Score | `scale.ok` | 负样本 / probes | 备注 |
|---|---|---|---|---|---|---|
| `bench/manifests/lantern-gt.v1.json` | `0` | `bench-passed` | `0.902495207149969` | `true`（`10×10×36`，`volumeRatio 1`） | 7 条 validate/flagisolation + 3 条 `lantern-v9`（norender/diff/render）全过；`negative.diff` `0.7935`；12 条 gateProbes 全匹配 | `35/35` 绑定全匹配（`bindingSlots` 期望 31，实际 35） |
| `bench/manifests/cottage.v1.json` | `0` | `bench-passed` | `0.9917258431911344` | `true` | `cottage-pin-incomplete` validate/flagisolation 过 | 绑定全匹配 |
| `bench/manifests/mecha.v1.json` | `0` | `bench-passed` | `0.9761994062399312` | `true` | `mecha-motion-defect` validate/flagisolation 过 | 绑定全匹配 |

> **2026-12-07 收尾只跑了 `--only hash`**：三份清单各执行 `--only hash --runs-dir out/phase4-closeout/bench-runs`，退出码全 `0`、`verdict.code = bench-passed`、`failures: []`，每个 run 只有 `hash` / `probes` / `preflight` / `preflight.bake` / `model.immutable` 五个 stage。绑定槽位、`expectationDigest`、`gateProbes` 与上表完全一致（lantern `35/35`、cottage `29/29`、mecha `29/29`，各 12 条 probes）；但**没有重跑打分 stage**，所以上表的三列分数仍是此前完整实跑的历史值，不是本轮重算结果。读「基准没退化」时只认 hash/probes 这一层。

**必须看清的口径**：`bench-passed` 是「已知参考模型的冻结基准没有退化」，**不**等于「真实照片自动复原正确」，
也**不**等于「绝对尺度正确」——`diff` 打分会按掩膜面积比缩放（`src/core/diff/attribution.js`），均匀偏小的模型轮廓照样重合。
两条独立证据要分开读：`scale.ok` 比对的是**产物 bbox vs 独立锚**（见 §3），Part 级正确性比对的是 Part F1（见 §3.2）。
表中的 `scale.ok: true` 在这里之所以成立，是因为这三份基准跑的就是**已知参考模型本身**（`reconstructed === expected`），
它证明的是 gate 的接线没坏，不是「复原做对了」。

---

## 3. 量纲 / 规模验收（本轮新增）

`src/core/convert/scale-gate.js` → `evaluateScaleGate` / `evaluateScale`（photo-loop 门禁结构）：

- 口径：逐轴相对误差 ≤ **15%**，且被比轴体积比 ≥ **0.55**；缺参照时返回 `skipped` / `available:false`，**不冒充通过**。
- 为什么需要：`pairWith` 打分前按掩膜面积比缩放（`src/core/diff/attribution.js`），均匀偏小的模型轮廓照样重合。
- 接入点：photo-loop `scaffold` 阶段读 CLI 回包的 `dimensions`（声明值）+ 生成脚本真实搭出的模型 bbox（`computeModelSpan`），
  不符即 `status: failed, code: scale-mismatch`，并落 `loop/scaffold.scale.json`；`--expected-dims WxDxH` 可再加一道真实尺寸校验。

本轮实测（同一命令，修复前后对比）：

| 场景 | 声明尺寸 | 修复前产物（`computeModelSpan`） | 修复后产物 | gate |
|---|---|---|---|---|
| CLI `scaffold --dims 10x10x30`（cottage 5 视角） | `10×10×30` | `4×4×15`（差 2.5 倍，但 diff 仍高分） | `10×10×29` | 通过（Y 3.4%） |
| CLI `scaffold -m … --dims 12x12x24` | `12×12×24` | `--dims` 被命令表整条丢弃 | `12×12×24` | 通过 |
| 灯笼实拍自动复原（无 `--dims`） | 实物 `10×10×36` | `4×5×15`（基准 8×8×15 自洽性缺失） | `8×10×31` | `--expected-dims 10x10x36` 下 **X −20% → 不通过（如实报出）** |
| mecha 合成基准自动复原（无 `--dims`） | 解出 `8×4×20` | `4×4×17`（Phase 4 前整轴内蚀坍缩） | **`8×4×20`**（Phase 5 包 B 修复，`maxEdgeErosion = 0`） | 无物理锚点下 `absoluteScaleVerified: false`（与反解尺寸自洽） |

后两行**不是**本轮的修复成绩，而是 gate 新暴露出来的**未解决建模问题**：自动复原在灯笼/机甲上仍会偏小，
gate 现在会拦住而不是让 diff 面积归一掩盖它。要真正解决需要改 Visual Hull 拟合/视角标定，属独立工作项。

## 3.2 Part 级还原现状（本轮的核心结论：轮廓分高 ≠ 零件对）

这是本轮最该被读到的一节。三份基准全绿、`scale.ok` 全绿，**与此同时**零件级还原几乎是零：

| 模型 | 变体 | 产出件数 | 真值件数 | **Part+Color F1** | **Part-only F1** | **Connection F1** | 门禁（`tools/refresh-part-f1-suite.mjs`） |
|---|---|---|---|---|---|---|---|
| lantern | 默认无 BOM / `--part-accurate` 无 BOM（**Phase 14 最新**） | 244 / **60** | 88 | 0.0663 / **0.2838** | 0.1928 / **0.6216** | 0.0099 / **0.2022** | **PASS**（加 `observations v2` 达 `0.6623 / Conn 0.2604`） |
| lantern | 默认有 BOM / `--part-accurate` 有 BOM（`deficits: {}`，**100.0%**） | 261 / **88** | 88 | 0.0000 / **0.2955** | 0.1834 / **1.0000** | 0.0155 / **0.0939** | FAIL(`conn-low`) |
| cottage | 默认无 BOM / `--part-accurate` 无 BOM（**Phase 14 最新**） | 62 / **73** | 77 | 0.0432 / **0.4533** | 0.1583 / **0.5333** | 0.0000 / **0.1242** | **PASS** |
| cottage | 默认有 BOM / `--part-accurate` 有 BOM（`deficits: {}`，**96.10%**，P12 晋升 `sharp`） | 97 / **74** | 77 | 0.1494 / **0.6093** | 0.6092 / **0.9801** | 0.0147 / **0.0743** | FAIL(`conn-low`；显式 `preserveRoofSlopes` Conn 升至 `0.1429`) |
| mecha | 默认无 BOM / `--part-accurate` 无 BOM（**Phase 14 最新**） | 48 / **50** | 87 | 0.0000 / **0.0876** | 0.1333 / **0.3066** | 0.0036 / **0.0141** | FAIL(`part-only-low`) |
| mecha | 默认有 BOM / `--part-accurate` 有 BOM（`deficits: {}`，**93.10%**） | 46 / **81** | 87 | 0.0000 / **0.2619** | 0.1353 / **0.9643** | 0.0000 / **0.0276** | FAIL(`conn-low`) |
| 60239 | `--part-accurate` 无 BOM / 有 BOM（`synthetic-control` `16×11×14`，`deficits: {}`） | **109** / **40** | 91 | **0.0300** / **0.0305** | **0.0600** / **0.6107** | **0.0000** / **0.0123** | FAIL（白车白底掩膜仅覆盖 19%–63%） |

> 2026-12-11 Phase 14 最新统一复测口径（`node tools/refresh-part-f1-suite.mjs`）：所有 8 变体均通过 `validate --seam-audit --motion-audit`（0 errors、6 结构审计码全 0、单连通、`status` 全 `inferred`、BOM 严格零超用 `deficits: {}`）；`bench-model-tiers --suite --pred-dir` 4/4 独立评测（`selfCompareSamples: []`、`pendingSamples: []`），**`lantern.plain` 与 `cottage.plain` 已双双通过全部 Part-F1 门禁**，`mecha.plain` / `60239.plain` 如实报 `part-only-low`。

**为什么会这样，以及为什么现在拦得住**：
- 旧口径下唯一的结构门禁是 `diff` 的轮廓分，而 `scaffold` 产出的体素在**轮廓上**本来就接近真值——
  所以「基准全绿 + 0 Part F1」同时为真是完全可能的，二者测的不是同一件事。
- 本轮落地了 **可达上界标定**（`tools/part-reach-ceiling.mjs` → `bench/fixtures/part-f1-ceilings.v1.json`）
  与 **Part 级门禁**（`tools/part-f1-gate.mjs`，`required = max(floor, ratio × ceiling)`，
  `ceiling-missing` 一律 `ok: false`）。上界说明「同一份产出体素理论上最多能对多少件」，
  门禁说明「现在离天花板还有多远」——两者一起才能判断该不该继续投入。
- 三模型的可达上界（`2026-12-04` 实测，与计划 §2.10 表逐数字一致）：

| 模型 | 层级 | reach / gtParts | Part-only 上界 | **Part+Color 上界** | 连接上界 | 当前 Part+Color F1 |
|---|---|---|---|---|---|---|
| lantern | `B1a` | 84 / 88 | `0.977` | **`0.128`** | `0.943` | `0.0663` |
| cottage | `B1b` | 66 / 77 | `0.923` | **`0.574`** | `0.642` | `0.1494`（有 BOM） |
| mecha | `B2` | 57 / 87 | `0.792` | **`0.311`** | `0.568` | `0.0000` |

- **颜色是独立瓶颈，不要当成「零件对了颜色就跟着对」**：lantern 的 Part+Color 上界只有 `0.128`——
  即使零件 100% 选对、位置 100% 对准，颜色也只能对 6/88 件（真值里 35 件是 1×1/2×2 圆砖，
  其体积被相邻件颜色主导）。所以 Part+Color 的目标只能是「不劣于基线且 ≥ 上界的 40%」，
  把它当主 KPI 会把工程师逼去调配色分。

**遗留缺陷（已定位、本轮未修完，不粉饰）**：`tools/bench-model-tiers.mjs --suite` 曾经 4 条样本里
3 条是「模型与自己比」（cottage/60239 同路径；mecha 两份文件 `parts` 逐字相同），唯一真比的 lantern
用的是**已被 v10 推翻的 v9**——于是 `strictF1` 清一色 1.0、`failureStage` 清一色 `ok`。
本轮已修：自比在评测前就被拒（`isSelfCompare` 同时查路径与 `parts` 签名），没有独立重建产物的样本
显式标 `pending-truth-model` 并且**不进均值分母**。修完后同一条命令如实报出
`evaluatedSamples: ["lantern"]` / `pendingSamples: ["cottage","60239","mecha"]`，
`lantern` 的 `failureStage` 从 `ok` 变成 `part-id-error`（`strictF1 0.4459 < 0.8`）——这才是它的真实状态。

---

## 4. Automated Test Suites

| Suite | Command | Scope | Pass | Fail | Exit |
|---|---|---|---|---|---|
| **2026-12-22 全量复跑（Phase 40–57 落地后，`92de7eec`）** | `npm test`（`node --test --test-concurrency=2 "test/*.test.mjs"`，484 顶层测试文件） | **5,927**（13 suites，66m36s） | **5,919 / 5,927**（4 fail 全部为 `asset-lock-hash-mismatch`：3020 夹具锁旧 contentHash，已在 `92de7eec` 重钉；修复后 `test/assets-assembly.test.mjs` 49/49 + `test/catalog-semantics.test.mjs` → 58/58 通过） | 4 → 0 | 4 → 0 |
| **2026-12-22 全量 E2E** | `npm run test:e2e`（`node --test --test-concurrency=1 "test/e2e/**/*.test.mjs"`） | **143**（153.9s） | **143 / 143** | 0 | `0` |
| **2026-12-22 快速入口** | `npm run test:fast`（`node tools/run-fast-tests.mjs`，26 文件） | 295 | **295 / 295**（86.1s，0 fail / 0 skip） | 0 | `0` |
| Track A 历史全量单测（2026-12-04） | `npm test` | 历史基线 | 1,986 / 1,986 | 0 | `0` |
| Track B 最新全量单测（2026-12-05 全部改动后） | `npm test`（`node --test --test-concurrency=2 "test/*.test.mjs"`） | **2,060**（含 11 suites，21m18s） | **2,059** + `fix-underside-thumbs` 单跑 **8/8** | 1（并发时间预算抖动，单跑 `0`） | 全量 `1` / 单跑 `0` |
| Track B 最新全量 E2E Tier 1–5（2026-12-05 全部改动后） | `npm run test:e2e`（`node --test --test-concurrency=1 "test/e2e/**/*.test.mjs"`） | **140**（3m06s） | **140 / 140** | 0 | `0` |
| 本轮 4 项任务集成复验（2026-12-06） | 20 文件集成套件（`242/242`）+ `test/part-fit-accurate.test.mjs`（`32/32`）+ 3 份冻结 `--only hash` + `eval-holdout` | 覆盖全部 4 项任务与冻结安全（未重跑 21 分钟全量 `npm test`） | **274 / 274** | 0 | `0` |
| Phase 4 独立复审定向套件（2026-12-06，**[REAUDIT-REPORT.md](out/phase4-audit/REAUDIT-REPORT.md)** 裁定 `READY`） | 11 文件审计定向套件（含极端空腔、region 越界、`photoDir:null`/越界零读盘、损坏图片 fail-closed）+ 4 个极端拟合案例 + 5 项 VLM 对抗探针 + `git diff --check` + 3 份 `--only hash` + `eval-holdout` | 见 [out/phase4-audit/REAUDIT-REPORT.md](out/phase4-audit/REAUDIT-REPORT.md) | **235 / 235**（98.951s） | 0 | `0` |
| Phase 4 收尾全量复跑（2026-12-07） | `npm test` + `npm run test:e2e` | `2,142` + `140` | `2,142 / 2,142` + `140 / 140` | 0 | `0` |
| Phase 5 收尾全量复跑（2026-12-08） | `npm test` + `npm run test:e2e` | `2,191` + `140` | `2,191 / 2,191` + `140 / 140` | 0 | `0` |
| **Phase 6 收尾全量复跑（2026-12-08，`2825acb7`）** | `npm test`（`node --test --test-concurrency=2 "test/*.test.mjs"`，205 顶层测试文件） | **2,224**（11 suites，804.3s） | **2,224 / 2,224**（`fail 0` / `cancelled 0` / `skipped 0` / `todo 0`） | 0 | `0` |
| Phase 6 收尾 E2E 复跑（2026-12-08） | `npm run test:e2e` | **140**（109.7s） | **140 / 140** | 0 | `0` |
| Phase 6 冻结基准全阶段实跑（2026-12-08） | 3 份 manifest 全阶段 `--verify`（刷新 `code.scaleGate` 后） | `lantern-gt 0.9025` / `cottage 0.9917` / `mecha 0.9762` | **3 / 3 `bench-passed`** | 0 | `0` |
| Phase 6 审计修复复审（2026-12-08，`b6d3bd66`，**[REAUDIT-REPORT.md](out/phase6-audit/REAUDIT-REPORT.md)** 裁定 `READY`） | Phase 6 三套件 + `surface-color-projection` + F22 + 规范三副本 + 3 份 `--only hash` + `eval-holdout` | `P0=0 / P1=0 / P2=1`（`60239` `occupancy` `out/` 路径记录） | **57 / 57**（含 35/35 Phase 6）+ **READY** | 0 | `0` |

历史口径（保留对照，勿与本轮 2,142 混读）：Track B 全量 2,060 中的 2,059 + `fix-underside-thumbs` 单跑 8/8（2026-12-05）；Phase 3 审计定向 113/113（`out/phase3-4tasks/AUDIT-REPORT.md`，2026-12-06，9 文件套件 + 5 项对抗探针）。用例数从 **2,060 增至 2,142（+82）**，其中可逐文件核对的增量是：Phase 4 新增 3 个测试文件（`photo-convert-boundary` 14 例 + `surface-color-projection` 11 例 + `vlm-observation-priors` 24 例 = **+49**），既有文件新增顶层断言 `vlm-live-adapter` **+19**、`scaffold-absolute-scale` **+4**、`eval-gt-and-tiers` **+1**（**+24**），合计 **+73**，与顶层 `test()` 声明数从 HEAD 的 2,004 增至 2,077 吻合。余下 **+9** 未逐条归因（`npm test` 的总数包含 `t.test()` 嵌套子用例，两套计数口径不同），此处如实留白而不编造归因。`test/` 顶层文件数由 195 增至 **198**。

> **基线口径差异（重要）**：2026-12-05 的 2,060 是「Phase 3 收尾时点」的用例总数，当时工作区没有 Phase 4 的 3 个新测试文件；本轮 2,142 是在同一工作区**含全部 Phase 4 改动**下跑出的。两者可直接比较的前提是代码基线不同，因此**不能**把 2,142 > 2,060 读成「无回归」，只能读成「当前工作区全绿」；无回归的判据是同一份改动前后各跑一次，本轮没有做那种对照。

**入口语义（与 README 一致）**：`npm test` = 只跑 `test/*.test.mjs`；`npm run test:e2e` = 只跑 `test/e2e/**/*.test.mjs`；
`npm run test:all` = 依次执行两者。glob 以双引号传入（Windows `cmd.exe` 不展开 glob，Node 自己解析）；
**不能**只传 `test/e2e` 目录——Node 22.22 会把它当模块解析并报 `MODULE_NOT_FOUND`。

**新增快速入口 `npm run test:fast`（Phase 15 包 B，2026-12-11）**：`node tools/run-fast-tests.mjs`，
挑 **26 个**（Phase 40–57 后新增 7 个）稳定、无需 Chromium 的核心文件跑一遍——核心物理校验（`core` / `builder*` / `defect-gates` /
`ground-support`）、F22 模块化、规范三副本一致、去硬编码守卫、照片掩膜边界与碎片化判据、
Part-F1 冻结上界、Phase 14 屋顶/侧甲对称、Phase 15 快速入口契约。
**实测 86.1 s（295 pass / 0 fail / 0 skip）**（2026-12-22 复跑，26 文件），落在「15–90 秒」目标内。它是**旁挂入口**：
`test` / `test:e2e` / `test:all` 三条脚本逐字未改，全量门禁仍按上面的 `npm test` 口径执行。
筛选是按**整文件实测耗时**做的，不是按「看起来像单测」猜——`--test-name-pattern` 只决定跑哪些用例，
不会省掉模块顶层 import，因此 `phase13-low-elevation-visual-hull`（**218 s**，8 格端到端重建）与
`phase15-low-contrast-mask-and-fast-test`（**186 s**，四模型端到端验收）都**刻意留在 `npm test` 里**，
只把它们的**信号**（Part-F1 冻结上界、快速入口契约）以轻量件形式收进快速清单。
Windows 下以 `spawnSync(process.execPath, …, { windowsHide: true })` 前景同步执行，不弹命令提示符窗口。

### 4.1 上一版的 `viewer-session-page` flake：根因与修复

上一版把它记成「CPU/浏览器争用下的等待超时」，证据是"两次失败落在不同断言点"。那个证据**指向的是症状**：
不同断言点恰好说明是**状态被回退**，而不是某一条断言太慢。

根因（确定性竞态，两处）：

1. **`src/viewer/session.js` 的并发刷新乱序覆盖**：SSE 的 `hello/update/photo/correction` 事件、手动「刷新会话」
   与上传完成会同时发起同一批 `/api/info` `/api/status` `/api/corrections` 请求，而**响应到达顺序不保证**——
   先发起的旧响应可能后到，把刚写好的新状态回退成旧值。服务端轮询只在「有变化」时才广播，
   所以一旦被回退就再没有人纠正它，页面表现为「提示条被清空后再也不出现」，等待只能超时。
   修复口径：按「后发起者胜」丢弃过期响应（`snapshotSeq/statusSeq/correctionsSeq` + `*Applied` 水位），
   且**只在更新的结果已落地时**才丢，不会白丢一次成功。
2. **`api()` 清错误太宽**：成功的**旁路**请求会把 `S.lastError` 无条件置空，于是模型解析失败后，
   状态/纠正/照片刷新仍会继续成功，把「模型文件不是合法 JSON」这条错误清掉。修复口径：只有**同一路径**
   恢复成功时才清除对应错误。

另外 `initSession()` 末尾补了 `startModelVerify()`——首帧渲染后要主动核验模型，否则首屏状态永远停在
「尚未核验」，`#sl-refresh-msg` 也就没有可显示的内容。

**修复后验证（2026-12-04 Track A 实测记录）**：竞态修复当轮 `npm test` 1,986/1,986 与 `npm run test:e2e` 140/140 均 exit 0；`test/fix-viewer-shell.test.mjs`
（含 `Chromium E2E: 六大问题全链路真机回归`）单独运行 7/7 通过（用例数由 2026-11-30 的 1,835 增至 Track A 的 1,986，再增至 Track B 的 2,053+），断言一条未减、等待时间一处未放宽、无一跳过。

---

## 5. 仍未复核 / 仍为红的项（不粉饰）

> 本节在 2026-12-11（Phase 15 包 B）做过一次**口径清理**：删掉已在 Phase 7–14 解决的过期条目
> （`src/manual-v2/extractor.js` / `src/mcp/server.js` 的 `60239` 硬编码、`lantern 0.3511` 未过门禁、
> `bench-model-tiers --pred-dir out/phase6-preds` 的旧均值），并换成 Phase 14 实测数字。
> 保留的每一条都是**当前仍成立**的项——不因为"看起来不好看"而删，也不因为"上轮写过"而留。

- **零件级还原（主线，仍未全过门禁）**：无 BOM `--part-accurate` 的 Part-only / Part+Color / Connection F1 现为
  `lantern 0.6216 / 0.2838 / 0.2022`、`cottage 0.5333 / 0.4533 / 0.1242`、`mecha 0.3066 / 0.0876 / 0.0141`、
  `60239 0.0600 / 0.0300 / 0`（可达上界 `0.977 / 0.923 / 0.792` / B2 `0.600 / 0.143 / 0.389`）。
  **`lantern` / `cottage` 已过全部 Part-F1 门禁**（Phase 13-A / 14-B 复测），**`mecha` / `60239` 仍未过**。
  **Connection F1 仍是全仓最大瓶颈**：Phase 13-A 把 `lantern` 从 `0.0909` 拉到 `0.2022`（2.22×，逼近 GT-Voxel `0.2472`），
  但 `cottage 0.1242` / `mecha 0.0141` / `60239 0` 仍低，BOM 口径亦仅 `0.028–0.094`。
- **BOM 口径在更完整掩膜上会退化（Phase 15 实测，必须先修拟合器再谈默认化）**：`60239 BOM` 在有 BOM 约束时
  `fitPartsAccurate` 本来就把声明 `16×11×14` 压成 `11×10×10`（守恒率 `0.4396`，Phase 6 记录在案）；
  开启低对比度增强后掩膜变完整，雕刻体素更大，BOM 拟合却进一步压到 `9×10×7`
  （`conservationRate 0.1538`、Part-only `0.6107 → 0.2667`、Connection `0.0123 → 0`）。
  结构面没有问题（两个口径下都是 0 error / 6 结构码全 0 / 单连通），退化只在 BOM 拟合的收敛上。
  因此 `--low-contrast-mask` 保持 **opt-in**，且该退化已在 `test/phase15-low-contrast-mask-and-fast-test.test.mjs`
  的 `P15B.4(bom)` 里**正向断言**（守恒率与 Part-only 必须低于默认口径），防止它被某次重冻悄悄抹成"已通过"。
- **白底白件掩膜仍是能力边界，且只在渲染控制图上验证过**：`60239` 白色车身（`L*≈81–99`）拍在纯白背景（`L*≈100`）上时，
  默认掩膜只抽出有颜色零件，逐视角覆盖真值投影 `19%–63%`（top 19% / flat_270 27% / flat_0 31% / flat_180 36% /
  bottom 41% / flat_90 63%，Phase 13-B 归因）。Phase 15 的 opt-in 通道在该控制图上把召回拉到 `45%–84%`、
  `carveVisualHull` 3D IoU `0.0611 → ≈0.46`（实测 `0.4620`）、端到端 `plain` IoU `0.3868 → 0.5415`。
  **但 `bench/fixtures/60239-synthetic-photos` 是仓库渲染器无头渲染的合成控制图，不是实拍**；
  真实照片的白件高光、阴影、白平衡偏移都未进入这组数字，**真实实拍是否同样受益仍未验证**。
  同时 `src/core/diff/mask-extract.js`（`diffMaskExtract` 哈希）与 `60239` 默认口径的
  `reachColor >= 7 / partColorMax >= 0.143` 双冻结决定了它**不能默认开启**。
- **颜色通道受上游件号上限主导**：`surface-color.js` 已有线性域照度不变匹配（快 4.3×）与抗离群 MAD 聚合，
  但 Oracle 实验证明 `mecha plain` 颜色完美也仅 `0.0816`，说明必须先解件号/骨架精度；
  `surfaceColor` 采样在默认路径保持关闭，仅在 `partAccurate === true` 分支生效。
- **`60239` 实拍证据仍 pending**：`resolveAnchorBBox` 已把跨度恢复至 `16×11×14`、B2 上界拉升至
  `reach 39/91 / partOnlyMax 0.600 / connMax 0.389`（Phase 6-B），但 `60239` 仍无真实多角度实拍照片
  （`pendingRealPhotoEvidence` 保留，`syntheticControlSamples` 也在）。
- **自动复原绝对尺度**：无物理标定垫 / 双轴 `stud-pitch` 时 `autoScaleGate.absoluteScaleVerified` 恒为 `false`；
  灯笼无标定垫仍解出 `8×10×31` vs 实物 `10×10×36`；Phase 12-B 的多视角凸点周期互证已落地但仓内夹具
  缺乏清晰凸点阵列，四份夹具诚实维持 `baseline-proportional`。
- **`bench-model-tiers --suite` 仍非全绿**：4/4 样本均已独立评测（`selfCompareSamples: []`、`pendingSamples: []`），
  `partF1Summary.allEvaluatedPassed: false`——Phase 13–14 后**只剩 `mecha` 与 `60239` 未过**
  （`lantern` / `cottage` 已由 `tools/refresh-part-f1-suite.mjs` 复测通过全套 Part-F1 门禁）。
- **`holdout` 留出集与线上 VLM 实测仍未采集**：`eval-holdout.mjs` 仍为 **exit 4 / `holdout-not-collected`**（ledger **0 字节**）；
  线上 VLM（`tools/vlm-ab-eval.mjs` 无凭证）仍诚实返回 **exit 3 / `pending-live-llm-api`**（`networkCalls: 0`）；
  第三方盲拼与实物物理签收同样待采集。
- **`bench/manifests/*.json` 的代码绑定**：Phase 15 包 B 改动了 `src/core/convert/photo-io.js`、`src/core/convert/vh-diagnose.js`
  与 `src/core/convert/photo-baseline.js`——**这三份文件都不在三份冻结清单的 `code.*` 绑定列表内**
  （清单冻结的是 `diff.js` / `diff-provenance.js` / `roll-consensus.js` / `external-photo-mask.js` / `core.js` /
  `photo-convert.js` / `convert/scale-gate.js` / `diff/*.js` / `viewer/pose-geometry.js` / `bench/*` / `test/photo-benchmark.test.mjs`），
  因此三份基准 `--only hash` 仍全部 `bench-passed`、**无需重冻**。后续若改动上述任一冻结文件，仍必须
  先实跑再重冻，顺序不能颠倒。

---

## 6. Modular Decoupling Metrics（F22，`test/m4-optimizations.test.mjs`）

预算**未上调**：

| 文件 | 实测行数 | 预算 | 说明 |
|---|---|---|---|
| `src/core/photo-convert.js` | `544`（测试内计数 `545`） | `<= 550` | 计数口径：`544` 是 `wc -l`（换行符数），`test/m4-optimizations.test.mjs` 用 `split(/\r?\n/).length` 得 `545`（末行无换行也算一行）；预算 550 以测试口径判定，`545 <= 550` 通过。照片目录/文件 fail-closed 边界在 `src/core/convert/photo-io.js`（Phase 4 P1-3 抽离，249 行）；纯照片基准在 `photo-baseline.js`、量纲判定在 `scale-gate.js`。facade 导出数仍为 **30**（`Object.keys(await import(...))` 实测 30） |
| `src/core/convert/photo-io.js` | `249` | 无独立预算（新子模块） | P1-3 抽出的照片读取边界：`normalizePhotoDir` / `resolveSafePhotoPath` / `readPhotoBufferSafe` / `extractMaskWithRescue` / `readPhotoMask` / `isPhotoPathSafe` / `toPhotoWarning`。越界路径**不做任何 fs 调用**就拒绝 |
| `src/core/core.js` / `builder.js` / `diff.js` / `tools/photo-loop.mjs` / `src/viewer/main.js` | `1553` / `1998` / `560` / `544` / `5648` | `<=1600` / `<=2000` / `<=570` / `<=650` / `<=5800` | 全部在 F22 预算内（`main.js` 抽出 `booklet-host.js` 与 `workbench-panels.js`，预算由 `6300` 收紧至 `5800`，`test/m4-optimizations.test.mjs` 实测通过） |

新增子模块（已加入 F22 子模块清单，2026-11-30 那批）：`src/core/convert/scale-gate.js`、`src/core/convert/photo-baseline.js`。

**Phase 4/5/6 新增子模块均已补齐列入 F22 门禁（`6f6d4035` / `2f909374`）**：`src/core/convert/photo-io.js`、`src/core/convert/parts/surface-color.js`、`src/core/convert/parts/symmetry-tiler.js`、`src/core/convert/vlm/observation-priors.js`、`src/core/convert/vlm/reconstruct-with-priors.js` 均已加入 `test/m4-optimizations.test.mjs` 的 `submodules` 与 `nodeSubmodules` 列表并通过预算与解析检查（`5/5 PASS`）。

---

## 7. 复现命令（本轮实际执行顺序）

```bash
# ── Track A 历史全量 / Track B 冻结基准与目录复验
npm test                      # 2026-12-04 Track A 1,986/1,986；2026-12-05 Track B 审计前 2,052/2,053 + 定向 16/16
npm run test:e2e              # 140 / 140，exit 0
node bench/run-photo-benchmark.mjs --manifest bench/manifests/lantern-gt.v1.json --runs-dir out/_sync_bench_runs
node bench/run-photo-benchmark.mjs --manifest bench/manifests/cottage.v1.json   --runs-dir out/_sync_bench_runs
node bench/run-photo-benchmark.mjs --manifest bench/manifests/mecha.v1.json     --runs-dir out/_sync_bench_runs
node cli/brickkit.mjs catalog-verify                                                    # 4714/4714（2026-12-22 复跑）
node tools/eval-holdout.mjs --dataset bench/fixtures/dataset.dev.v1.json \
  --plan bench/fixtures/holdout.plan.v1.json --ledger bench/fixtures/holdout.run.v1.ledger.jsonl   # exit 4

# ── Track B（B2）：可达上界 + Part 级门禁
node --test test/part-f1-ceiling.test.mjs test/part-f1-gate.test.mjs test/eval-gt-and-tiers.test.mjs \
             test/holdout-honesty.test.mjs test/optimize-dataset.test.mjs
node tools/part-reach-ceiling.mjs --truth examples/lantern.reconstructed.v10.brick.json \
  --occupancy out/_trackb_baseline/lantern.scaffold.brick.json --tier B1a --model lantern \
  --out bench/fixtures/part-f1-ceilings.v1.json
node tools/eval-gt.mjs <pred.brick.json> --gt <truth.brick.json> \
  --ceilings bench/fixtures/part-f1-ceilings.v1.json          # 不给 --ceilings 时回包不含门禁结论
node tools/bench-model-tiers.mjs --suite                      # evaluatedSamples / pendingSamples 必读
node tools/eval-dataset.mjs bench/fixtures/dataset.dev.v1.json --part-f1 <eval-gt报告.json> --strict
```
