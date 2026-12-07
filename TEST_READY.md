# BrickKit P0–P3 Optimization & Verification Readiness (`TEST_READY`)

**Status（本轮唯一数字真源，2026-12-07）:** 继提交 `31548933` 后，本轮完成 4 项核心工程任务闭环（① 无 BOM `lantern` 抖动板合并降噪；② 三模型 BOM 守恒率全线突破 ≥90% 且严格 `deficits: {}`；③ 纯照片无 `--dims` 标定垫/凸点周期尺度锚点与 `scaleAnchor`/`autoScaleGate` 透传；④ 真实多模态 HTTP VLM Adapter + `bench-model-tiers` `partF1Summary` + `fix-underside-thumbs` 并行时间预算确定性修复），并在 Phase 4 继续落地 Phase 4A 按件外露表面取色 `src/core/convert/parts/surface-color.js`（472 行）、Phase 4B `observations v2` 软先验编译器 `src/core/convert/vlm/observation-priors.js`（495 行）与 P1-3 照片输入边界抽离 `src/core/convert/photo-io.js`（249 行）。
测试口径严格区分「改前全量实跑」与「本轮集成复验 / 收尾全量复跑」：
- **提交 `31548933` 全量实跑（2026-12-05）**：`npm test` 2,059 / 2,060（11 suites，唯一并发时间预算抖动 `fix-underside-thumbs.test.mjs:440` 现已通过确定性假时钟彻底修复）；`npm run test:e2e` **140 / 140 PASS（exit 0，3m06s）**。
- **本轮 4 项任务集成复验（2026-12-06）**：覆盖全部 4 条轨道的 20 文件集成套件 **242 / 242 PASS** + `test/part-fit-accurate.test.mjs` **32 / 32 PASS**（合计 **274 / 274 PASS，0 fail**）。
- **Phase 4A / 4B / P1-1 / P1-2 / P1-3 独立复审（2026-12-06，最终裁定 `READY`）**：裁定见 [out/phase4-audit/REAUDIT-REPORT.md](out/phase4-audit/REAUDIT-REPORT.md)（前一轮 [AUDIT-REPORT.md](out/phase4-audit/AUDIT-REPORT.md) 的 3 项 P1 已全部闭环——极端空腔不再产出空模型/悬空模型，`diagnoseConversion` 对非法 `photoDir` 与越界路径 fail-closed 且零读盘）。复审定向套件 **235 / 235 PASS（exit 0，98.951s）**、4 个极端空腔案例 `validate.errors = 0` 且六项结构审计码全 0、`src/core/photo-convert.js` **544 行**（≤ 550）且导出 **30** 个符号、`src/core/convert/photo-io.js` 249 行、5 项 VLM fail-closed 探针全关；三份 manifest 仅重冻 `code.photoConvert` 代码绑定（`blob c5cce6b1… → 7646c54d…`、`bytes 24734 → 26555`），`expectation` / `gateProbes` / `negatives` / `expectationDigest` 未漂移。
- **本轮收尾全量复跑（2026-12-07，Phase 4 收口）**：`npm test` **2,142 / 2,142 PASS（11 suites，0 fail / 0 cancelled / 0 skipped，758.7s）**、`npm run test:e2e` **140 / 140 PASS（106.9s）**、`test/part-fit-accurate.test.mjs` **32 / 32 PASS（218.0s）**、`catalog-verify` **4609/4609（`hardErrors: []`，34.0s）**、三份冻结基准 `--only hash` 全部 `bench-passed`、`eval-holdout.mjs` `exit 4`（ledger 0 字节）、`docs-spec-consistency` + `m4-optimizations` **8 / 8 PASS**、`git diff --check` 零告警。日志与逐条命令表见 [out/phase4-closeout/REPORT.md](out/phase4-closeout/REPORT.md)。
**零件级还原进展与真实缺口（本轮如实报出，不粉饰）**：
- **区分两项不同口径**：`outsideBom === 0` 仅代表「未出现库存清单之外的件号」，真正的严格零超用口径是逐件 `used[id] <= provided[id]` 且 `deficits === {}`。
- **最新 CLI 实测（三模型 6/6 全部 `spanOk: true`，BOM 3/3 守恒率全部 ≥ 90% 且 `deficits === {}`）**：
  - **Task 2（BOM 守恒率全线突破 ≥ 90%）**：通过零侵入 SNOT 砖（含 `h=5`/`h=2` 对齐降级）、外凸净空守卫 `barplate`/`clip` 与雕刻壳内腔事务回填，三模型严格零超用守恒率全部达标：`lantern` **`100.0%`（88/88，`Part-only 1.0000` / `Part+Color 0.2841`）**、`cottage` **`90.91%`（70/77，`Part-only 0.9524` / `Part+Color 0.5306`）**、`mecha` **`93.10%`（81/87，`Part-only 0.9643` / `Part+Color 0.2619`）**。
  - **Task 1（无 BOM F1）**：`cottage` 无 BOM（`0.4371 / 0.2517 / 0.1095`）全过 3 项 Part F1 门禁；`lantern` 无 BOM 通过空心剥壳抖动板合并从 307 件压至 245 件，升至 `0.2943 / 0.2042 / 0.0112`（`Part+Color` 突破旧 `0.128` 上界 +60%）；`lantern`/`mecha` 无 BOM 的 Part-only 与 Connection F1 仍未过门禁（如实留白）。
  - **Task 3（纯照片无 `--dims` 自动尺度）**：[photo-baseline.js](src/core/convert/photo-baseline.js) 新增 `calibration-mat` / `stud-pitch` / `baseline-proportional` 三档诚实尺度锚定（合成 12×8×36 标定垫实测精确解出并搭出 12×8×36，`absoluteScaleVerified: true`），无物理锚点时绝不伪造绝对尺寸；三模型纯照片无 `--dims` 产物与反解自洽（误差 ≤3.5%、0 validate error）。
  - **Task 4（VLM HTTP Adapter / `partF1Summary` / 并发 flake 清零）**：[live-adapter.js](src/core/convert/vlm/live-adapter.js) 新增零依赖 OpenAI/Anthropic 双协议 `createHttpVlmAdapter` 与端到端 `runVlmReconstructionPipeline`（默认仍 fail-closed `pending-live-llm-api`）；[bench-model-tiers.mjs](tools/bench-model-tiers.mjs) 新增 `--pred-dir` `partF1Summary`；[fix-underside-thumbs.test.mjs](test/fix-underside-thumbs.test.mjs) 并行时间预算抖动已彻底清零。
  - **Phase 4A / 4B / P1（2026-12-06，复审 `READY`）**：Phase 4A 新增按件外露表面取色 [surface-color.js](src/core/convert/parts/surface-color.js)（472 行，`partAccurate` 分支才调用，默认路径逐位不变）；Phase 4B 新增 `observations v2` 软先验编译器 [observation-priors.js](src/core/convert/vlm/observation-priors.js)（495 行，schema 不合法整份 fail-closed）配合 `hollow-shell.js` / `surface-classifier.js` / `part-accurate-fitter.js` / `vh-diagnose.js` 的极端空腔硬拒收；P1-3 把照片目录/文件边界从 [photo-convert.js](src/core/photo-convert.js) 抽到 [photo-io.js](src/core/convert/photo-io.js)（249 行，越界路径**零读盘**即拒）。三项改动新增 3 个测试文件（`photo-convert-boundary` 14 例 / `surface-color-projection` 11 例 / `vlm-observation-priors` 24 例），`test/` 顶层套件由 195 个文件增至 **198** 个。

**Verification Date:** 2026-12-07（Node 22.22.2 / npm 10.9.7 / Windows）

> **历史基线对照说明**：
> - 2026-11-30（上一交付快照，`docs/交付状态.md`）：`npm test` 1,835/1,835 + E2E 140/140。
> - 2026-12-04（Track A 竞态修复与量纲门禁后，空载实测）：`npm test` 1,986/1,986（exit 0）+ E2E 140/140。
> - 2026-12-05（Track B + 审计 P0/P1 修复后）：详见 §3.2 与 §4，本文件为全仓唯一数字真源，`README.md` 与 `docs/交付状态.md` 均引用本文件。

---

## 1. Build & Catalog Integrity

| Check | Command | Verified Result |
|---|---|---|
| Viewer & Geometry Asset Build | `npm run build`（`node build.mjs`） | exit `0`，`1.7s`；`dist/viewer.html` `9989 KB`，`baked parts: 120`；精选包 `724` 个 `.dat` / `229` 件（`gzip 231 KB`）；按件懒加载清单 `4609` 件（声明 `13792k` 三角形 / `gzip 93.5 MB`）；可添加零件 `3958`（全库 `4609`，剔除 `651`）。重建后 `dist/viewer.html` SHA-1 仍为 `8c0cb138e307af820ea08829949bf4f5a3337ec2`（可复现，无新增 dist 漂移） |
| Catalog Verify | `node cli/brickkit.mjs catalog-verify` | exit `0`：`ok: true`、`total: 4609`、`verified: 4609`、`missing: 0`；`byStatus` `stud-offset: 1134` / `protrudes: 599` / `height-error: 1894` / `match: 430` / `smaller: 552`（与上一版一致，本轮未改目录/几何） |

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
| mecha 合成基准自动复原（无 `--dims`） | 解出 `8×4×20` | `4×4×17`（未被发现） | `4×4×17` | **不通过**（X −50%、体积比 0.425）→ photo-loop scaffold `scale-mismatch` |

后两行**不是**本轮的修复成绩，而是 gate 新暴露出来的**未解决建模问题**：自动复原在灯笼/机甲上仍会偏小，
gate 现在会拦住而不是让 diff 面积归一掩盖它。要真正解决需要改 Visual Hull 拟合/视角标定，属独立工作项。

## 3.2 Part 级还原现状（本轮的核心结论：轮廓分高 ≠ 零件对）

这是本轮最该被读到的一节。三份基准全绿、`scale.ok` 全绿，**与此同时**零件级还原几乎是零：

| 模型 | 变体 | 产出件数 | 真值件数 | **Part+Color F1** | **Part-only F1** | **Connection F1** |
|---|---|---|---|---|---|---|
| lantern | 默认无 BOM / `--part-accurate` 无 BOM | 244 / **245** | 88 | 0.0663 / **0.2042** | 0.1928 / **0.2943** | 0.0099 / **0.0112** |
| lantern | 默认有 BOM / `--part-accurate` 有 BOM（`deficits: {}`，`spanOk: true`，**100.0%**） | 261 / **88** | 88 | 0.0000 / **0.2841** | 0.1834 / **1.0000** | 0.0155 / **0.0845** |
| cottage | 默认无 BOM / `--part-accurate` 无 BOM | 62 / **74** | 77 | 0.0432 / **0.2517** | 0.1583 / **0.4371** | 0.0000 / **0.1095** |
| cottage | 默认有 BOM / `--part-accurate` 有 BOM（`deficits: {}`，`spanOk: true`，**90.91%**） | 97 / **70** | 77 | 0.1494 / **0.5306** | 0.6092 / **0.9524** | 0.0147 / **0.0621** |
| mecha | 默认无 BOM / `--part-accurate` 无 BOM | 48 / **52** | 87 | 0.0000 / **0.0288** | 0.1333 / **0.1727** | 0.0036 / **0.0034** |
| mecha | 默认有 BOM / `--part-accurate` 有 BOM（`deficits: {}`，`spanOk: true`，**93.10%**） | 46 / **81** | 87 | 0.0000 / **0.2619** | 0.1353 / **0.9643** | 0.0000 / **0.0276** |

> 2026-12-06 最新 CLI 实测口径（`test/part-fit-accurate.test.mjs` 32/32）：上述 6 个 `--part-accurate` 变体全部通过 `validate --seam-audit --motion-audit`（0 errors、6 结构审计码全 0、单连通、`status` 全 `inferred`），**6/6 全部 `spanOk: true`**，且 3 个 BOM 变体均满足**逐件 `used[id] <= provided[id]`（`outsideBom === 0` 且 `deficits === {}`）**、守恒率全线突破 ≥ 90%（lantern `100.0%` / cottage `90.91%` / mecha `93.10%`）；无 BOM 变体 `scaleGate` 与 `diffGate` 全绿。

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
| Track A 历史全量单测（2026-12-04） | `npm test` | 历史基线 | 1,986 / 1,986 | 0 | `0` |
| Track B 最新全量单测（2026-12-05 全部改动后） | `npm test`（`node --test --test-concurrency=2 "test/*.test.mjs"`） | **2,060**（含 11 suites，21m18s） | **2,059** + `fix-underside-thumbs` 单跑 **8/8** | 1（并发时间预算抖动，单跑 `0`） | 全量 `1` / 单跑 `0` |
| Track B 最新全量 E2E Tier 1–5（2026-12-05 全部改动后） | `npm run test:e2e`（`node --test --test-concurrency=1 "test/e2e/**/*.test.mjs"`） | **140**（3m06s） | **140 / 140** | 0 | `0` |
| 本轮 4 项任务集成复验（2026-12-06） | 20 文件集成套件（`242/242`）+ `test/part-fit-accurate.test.mjs`（`32/32`）+ 3 份冻结 `--only hash` + `eval-holdout` | 覆盖全部 4 项任务与冻结安全（未重跑 21 分钟全量 `npm test`） | **274 / 274** | 0 | `0` |
| Phase 4 独立复审定向套件（2026-12-06，**[REAUDIT-REPORT.md](out/phase4-audit/REAUDIT-REPORT.md)** 裁定 `READY`） | 11 文件审计定向套件（含极端空腔、region 越界、`photoDir:null`/越界零读盘、损坏图片 fail-closed）+ 4 个极端拟合案例 + 5 项 VLM 对抗探针 + `git diff --check` + 3 份 `--only hash` + `eval-holdout` | 见 [out/phase4-audit/REAUDIT-REPORT.md](out/phase4-audit/REAUDIT-REPORT.md) | **235 / 235**（98.951s） | 0 | `0` |
| **本轮收尾全量复跑（2026-12-07 最新）** | `npm test`（`node --test --test-concurrency=2 "test/*.test.mjs"`，覆盖当前工作区全部 Phase 4 改动） | **2,142**（11 suites，758.7s） | **2,142 / 2,142**（`fail 0` / `cancelled 0` / `skipped 0` / `todo 0`） | 0 | `0` |
| 本轮收尾 E2E 复跑（2026-12-07） | `npm run test:e2e` | **140**（106.9s） | **140 / 140** | 0 | `0` |
| 本轮收尾定向复跑（2026-12-07） | `node --test test/part-fit-accurate.test.mjs`（218.0s） | 32 | **32 / 32** | 0 | `0` |
| 本轮收尾文档一致性（2026-12-07，文档编辑前 + 编辑后各跑一次） | `node --test test/docs-spec-consistency.test.mjs test/m4-optimizations.test.mjs`（6.0s / 6.3s） | 三副本逐字一致 + F22 行数/导出/子模块预算 | **8 / 8**（两次均全过） | 0 | `0` |

历史口径（保留对照，勿与本轮 2,142 混读）：Track B 全量 2,060 中的 2,059 + `fix-underside-thumbs` 单跑 8/8（2026-12-05）；Phase 3 审计定向 113/113（`out/phase3-4tasks/AUDIT-REPORT.md`，2026-12-06，9 文件套件 + 5 项对抗探针）。用例数从 **2,060 增至 2,142（+82）**，其中可逐文件核对的增量是：Phase 4 新增 3 个测试文件（`photo-convert-boundary` 14 例 + `surface-color-projection` 11 例 + `vlm-observation-priors` 24 例 = **+49**），既有文件新增顶层断言 `vlm-live-adapter` **+19**、`scaffold-absolute-scale` **+4**、`eval-gt-and-tiers` **+1**（**+24**），合计 **+73**，与顶层 `test()` 声明数从 HEAD 的 2,004 增至 2,077 吻合。余下 **+9** 未逐条归因（`npm test` 的总数包含 `t.test()` 嵌套子用例，两套计数口径不同），此处如实留白而不编造归因。`test/` 顶层文件数由 195 增至 **198**。

> **基线口径差异（重要）**：2026-12-05 的 2,060 是「Phase 3 收尾时点」的用例总数，当时工作区没有 Phase 4 的 3 个新测试文件；本轮 2,142 是在同一工作区**含全部 Phase 4 改动**下跑出的。两者可直接比较的前提是代码基线不同，因此**不能**把 2,142 > 2,060 读成「无回归」，只能读成「当前工作区全绿」；无回归的判据是同一份改动前后各跑一次，本轮没有做那种对照。

**入口语义（与 README 一致）**：`npm test` = 只跑 `test/*.test.mjs`；`npm run test:e2e` = 只跑 `test/e2e/**/*.test.mjs`；
`npm run test:all` = 依次执行两者。glob 以双引号传入（Windows `cmd.exe` 不展开 glob，Node 自己解析）；
**不能**只传 `test/e2e` 目录——Node 22.22 会把它当模块解析并报 `MODULE_NOT_FOUND`。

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

- **零件级还原（主线，未完成）**：无 BOM `--part-accurate` 的 Part-only F1 仍是 lantern `0.2943` / cottage `0.4371` / mecha `0.1727`，可达上界是 `0.977` / `0.923` / `0.792`，差距没有收敛。
  Phase 4A / 4B 提高的是**取色方式**与**先验消费**（`surface-color.js` 按件外露表面加权、`observation-priors.js` 把 `observations v2` 喂给拟合器），**不是**件号/位置还原本身；三模型 Part+Color F1 实测仍为 `0.2042` / `0.2517` / `0.0288`（与 Phase 4A 前的基线 floor 持平，未退化也未突破）。
- **颜色通道仍受小件体积主导**：`src/core/visual-hull.js` 的默认路径 `resolvePlacementColor` 依旧按**整盒体积**多数票；Phase 4A 的按外露面取样只在 `partAccurate === true` 分支生效，lantern 的 Part+Color 上界仍只有 `0.128`（1×1 / 2×2 小件体积被邻件颜色主导）。默认路径的这一项未修。
- **`--part-accurate` 无 BOM 门禁仍只 cottage 一处通过**：`lantern`（`part-only-low`）与 `mecha`（`part-only-low`）在 `bench-model-tiers --suite` 的 Part F1 门禁下仍是失败，受实心剪影内埋与投影串色制约。
- **`60239` 仍 fail-closed**：没有 `part-f1-ceilings.v1.json` 上界条目，门禁按 `ceiling-missing` 判失败；它也没有仓库内的多角度实拍照片集，本轮仍未采集。
- **自动复原绝对尺度**：灯笼自动解出 `8×10×31` vs 实物 `10×10×36`、mecha 自动脚手架 X 只到声明的一半（§3）。`scaleGate` 已能拦住，但模型本身没修好。纯照片（无标定垫 / 无 stud-pitch）路径的 `autoScaleGate.absoluteScaleVerified` 仍为 `false`——只有合成标定垫案例能精确解出。
- **`bench-model-tiers --suite` 的样本状态已变，但仍不是全绿**：Phase 4C 用 `--suite --pred-dir out/phase4-preds` 跑出 `evaluatedSamples: ["cottage","60239","lantern","mecha"]`、`pendingSamples: []`、均值 Part-only F1 `0.2368` / Graph F1 `0.0310`、`partF1Summary.allEvaluatedPassed: false`（见 [out/phase4-readiness/REPORT.md](out/phase4-readiness/REPORT.md)）。即：pending 已消灭，但门禁仍未全过。
- **`holdout` 留出集未采集**：本轮 `node tools/eval-holdout.mjs --dataset bench/fixtures/dataset.dev.v1.json --plan bench/fixtures/holdout.plan.v1.json --ledger bench/fixtures/holdout.run.v1.ledger.jsonl --report out/phase4-closeout/holdout-report.json`
  → **exit 4 / `holdout-not-collected`**，`pending 原因: holdout-objects-empty / holdout-plan-status-declared`，跑完 ledger 仍是 **0 字节**。多档位线上 VLM（`pending-live-llm-api`）、第三方盲拼与实物物理签收同样未采集。
- **`bench/manifests/*.json` 的代码绑定**：P1-3 改了 `src/core/photo-convert.js`（抽 `photo-io.js`），三份清单的 `code.photoConvert` 绑定已**先实跑后重冻**（`blob c5cce6b1… → 7646c54d…`、`bytes 24734 → 26555`，`frozen.reason: "P1-3: diagnoseConversion photoDir fail-closed & path boundary guard"`）；`expectation` / `gateProbes` / `negatives[].expect` / `expectationDigest` 均未改动。后续再改这些文件仍必须重跑再冻，顺序不能颠倒。

---

## 6. Modular Decoupling Metrics（F22，`test/m4-optimizations.test.mjs`）

预算**未上调**：

| 文件 | 实测行数 | 预算 | 说明 |
|---|---|---|---|
| `src/core/photo-convert.js` | `544`（测试内计数 `545`） | `<= 550` | 计数口径：`544` 是 `wc -l`（换行符数），`test/m4-optimizations.test.mjs` 用 `split(/\r?\n/).length` 得 `545`（末行无换行也算一行）；预算 550 以测试口径判定，`545 <= 550` 通过。照片目录/文件 fail-closed 边界在 `src/core/convert/photo-io.js`（Phase 4 P1-3 抽离，249 行）；纯照片基准在 `photo-baseline.js`、量纲判定在 `scale-gate.js`。facade 导出数仍为 **30**（`Object.keys(await import(...))` 实测 30） |
| `src/core/convert/photo-io.js` | `249` | 无独立预算（新子模块） | P1-3 抽出的照片读取边界：`normalizePhotoDir` / `resolveSafePhotoPath` / `readPhotoBufferSafe` / `extractMaskWithRescue` / `readPhotoMask` / `isPhotoPathSafe` / `toPhotoWarning`。越界路径**不做任何 fs 调用**就拒绝 |
| `src/core/core.js` / `builder.js` / `diff.js` / `tools/photo-loop.mjs` / `src/viewer/main.js` | `1553` / `1998` / `560` / `544` / `6242` | `<=1600` / `<=2000` / `<=570` / `<=650` / `<=6300` | 全部在 F22 预算内（`test/m4-optimizations.test.mjs` 实测通过） |

新增子模块（已加入 F22 子模块清单，2026-11-30 那批）：`src/core/convert/scale-gate.js`、`src/core/convert/photo-baseline.js`。

**Phase 4 新增但**未**列入 F22 子模块清单的文件（如实记账）**：`src/core/convert/parts/surface-color.js`（472 行）、`src/core/convert/vlm/observation-priors.js`（495 行）、`src/core/convert/photo-io.js`（249 行）。三个文件都超过 F22「子模块内容 > 100 字节」的下限，但 `test/m4-optimizations.test.mjs` 的 `submodules` / `nodeSubmodules` 数组本轮**没有**被追加（该文件在任务禁改范围内），因此这三项没有被行数预算与导入解析门禁覆盖；`photo-convert.js` 的 ≤550 预算仍然生效且实测 544 行通过。

---

## 7. 复现命令（本轮实际执行顺序）

```bash
# ── Track A 历史全量 / Track B 冻结基准与目录复验
npm test                      # 2026-12-04 Track A 1,986/1,986；2026-12-05 Track B 审计前 2,052/2,053 + 定向 16/16
npm run test:e2e              # 140 / 140，exit 0
node bench/run-photo-benchmark.mjs --manifest bench/manifests/lantern-gt.v1.json --runs-dir out/_sync_bench_runs
node bench/run-photo-benchmark.mjs --manifest bench/manifests/cottage.v1.json   --runs-dir out/_sync_bench_runs
node bench/run-photo-benchmark.mjs --manifest bench/manifests/mecha.v1.json     --runs-dir out/_sync_bench_runs
node cli/brickkit.mjs catalog-verify                                                    # 4609/4609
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
