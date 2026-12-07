# BrickKit P0–P3 Optimization & Verification Readiness (`TEST_READY`)

**Status（本轮唯一数字真源，2026-12-08）:** 继 Phase 4 收口（`90d1195a`）后，本轮完成 **Phase 5 四个并行包（A/B/C/D）+ F22 子模块补齐** 全部合入 `main`（`f4b9c80f..d34411d7`）：① 包 A 升级无 BOM 精确拟合的连接器家族推断（目录 `chiralPair` 平衡 / `detectRoundColumns` / `inferCourseHeights` / 碎片上限 ≤180 / `snot-channel` 接入 `snotHints` 聚类排序与按意图事务审计）；② 包 B 修复纯照片 Visual Hull 整轴内蚀坍缩（`mecha` `4×4×17 → 8×4×20`）并加固双轴 `stud-pitch` 可靠性门禁与 `absoluteScaleVerified: false` 诚实降级；③ 包 C 补齐 `60239` 六向 `synthetic-control` 控制图与真实 B2 上界夹具（消除 `ceiling-missing`，明确保留 `syntheticControlSamples` 与 `pendingRealPhotoEvidence`）；④ 包 D 落地 `src/core/convert/vlm/reconstruct-with-priors.js` 闭环桥接与 `tools/vlm-ab-eval.mjs` A/B 评测框架（无凭证零网络 `pending-live-llm-api`）；⑤ F22 增补 4 个 Phase 4/5 子模块入预算与解析门禁。
测试口径严格区分「历史全量基线」与「Phase 5 收尾全量复跑」：
- **Phase 4 收口全量实跑（2026-12-07，`90d1195a`）**：`npm test` **2,142 / 2,142 PASS（11 suites，758.7s）**、`npm run test:e2e` **140 / 140 PASS（106.9s）**、`test/part-fit-accurate.test.mjs` **32 / 32 PASS**。日志见 [out/phase4-closeout/REPORT.md](out/phase4-closeout/REPORT.md)。
- **Phase 5 全量联调复跑（2026-12-08，`d34411d7`）**：`npm test` **2,191 / 2,191 PASS（11 suites，0 fail / 0 cancelled / 0 skipped / 0 todo，732.3s）**、`npm run test:e2e` **140 / 140 PASS（109.1s）**、Phase 5 专项 + F22 + 规范三副本套件 **53 / 53 PASS**、`catalog-verify` **4,609 / 4,609（`hardErrors: []`）**、三份冻结基准 `--only hash` 全部 `bench-passed`、`eval-holdout.mjs` **`exit 4`（0 字节 ledger）**。
- **Phase 5 独立白盒 + 黑盒对抗审查（2026-12-08，裁定 `READY`）**：由独立跨模型工兵（`pi / magpie/codex/gpt-6.2-sol`）对 `90d1195a..d34411d7` 只读审查并执行全部黑盒探针，报告见 [out/phase5-audit/AUDIT-REPORT.md](out/phase5-audit/AUDIT-REPORT.md)：**`P0 = 0 / P1 = 0 / P2 = 1`**（唯一 P2 为 `60239` `synthetic-control` 深度 Z 跨度截断标定缺口，已纳入 Phase 6 计划）。
**零件级还原进展与真实缺口（本轮如实报出，不粉饰）**：
- **区分两项不同口径**：`outsideBom === 0` 仅代表「未出现库存清单之外的件号」，真正的严格零超用口径是逐件 `used[id] <= provided[id]` 且 `deficits === {}`。
- **最新 Phase 5 实测（`bench-model-tiers --suite --pred-dir out/phase5-preds`，四模型 4/4 非自比独立评测，`selfCompareSamples: []`、`pendingSamples: []`）**：
  - **包 A（无 BOM `--part-accurate` 提质降碎）**：四模型均值 Part-only F1 由 Phase 4 的 `0.2368` 提升至 **`0.2834`（+0.0466）**、均值 Graph F1 由 `0.0310` 升至 **`0.0327`**；其中 `lantern` 件数由 `245 → 174`（-29%）、Part-only 由 `0.2943 → 0.3511`（+0.0568）、Part+Color 由 `0.2042 → 0.2672`（+0.0630，达标）；`mecha` Part-only 由 `0.1727 → 0.2585`（+0.0858 / +50%）、Part+Color `0.0288 → 0.0408`、Connection `0.0034 → 0.0103`（3×），且稳定覆盖 `snot` / 双手性对 `wedge` / `barplate` / `clip` / `round`；`cottage`（`0.4371 / 0.2517 / 0.1095`）继续全过 3 项 Part F1 门禁；但 `lantern`、`mecha` 与 `60239` 无 BOM 仍未过门禁（如实留白）。
  - **BOM 守恒率（严格逐件零超用 `deficits: {}`，`spanOk: true`）**：三模型全线保持 ≥ 90%：`lantern` **`100.0%`（88/88）**、`cottage` **`90.91%`（70/77）**、`mecha` **`93.10%`（81/87）**。
  - **包 B（纯照片 Visual Hull & 尺度诚实性）**：修复严格投票导致的整轴内蚀坍缩（`mecha` 纯照片 `4×4×17 → 8×4×20`，`maxEdgeErosion = 0`）；单轴 `stud-pitch` 显式判 `reliable: false (single-axis-period)` 并回退至 `baseline-proportional`，无物理锚点时一律 `absoluteScaleVerified: false`，绝不伪造绝对尺度。
  - **包 C（`60239` `synthetic-control` 与 B2 上界）**：补齐六向 320×320 控制图与真实 B2 上界条目（`reach 6/91`、`partOnlyMax 0.124`、`partColorMax 0.022`、`connMax 0`、`provenance.source: "synthetic-control"`），`60239` 在 `--suite --pred-dir` 中由 `ceiling-missing` 转为实测 `0.0870 / 0.0174 / 0`（`part-only-low`），并明确保留 `syntheticControlSamples: ["60239"]` 与 `pendingRealPhotoEvidence`（控制图≠实拍复原）。
  - **包 D（VLM v2 先验闭环与 A/B 框架）**：新增 [`reconstruct-with-priors.js`](src/core/convert/vlm/reconstruct-with-priors.js) 与 [`tools/vlm-ab-eval.mjs`](tools/vlm-ab-eval.mjs)。离线通用几何先验 A/B 实测（0 网络调用）：`lantern` Part-only `0.3511 → 0.4580`（**+0.1069**，跨过 `0.3908` 门限，`round` 家族 F1 `0.1579 → 0.4783`）；`mecha` Part-only `0.2585 → 0.2857`（**+0.0272**，`snot` 家族 F1 `0.7368 → 0.8000`，`wedge` `1.0000`）。无凭证运行退出码 `3`、`pending-live-llm-api`、`networkCalls: 0`、B 组 `null`。

**Verification Date:** 2026-12-08（Node 22.22.2 / npm 10.9.7 / Windows）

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
| mecha 合成基准自动复原（无 `--dims`） | 解出 `8×4×20` | `4×4×17`（Phase 4 前整轴内蚀坍缩） | **`8×4×20`**（Phase 5 包 B 修复，`maxEdgeErosion = 0`） | 无物理锚点下 `absoluteScaleVerified: false`（与反解尺寸自洽） |

后两行**不是**本轮的修复成绩，而是 gate 新暴露出来的**未解决建模问题**：自动复原在灯笼/机甲上仍会偏小，
gate 现在会拦住而不是让 diff 面积归一掩盖它。要真正解决需要改 Visual Hull 拟合/视角标定，属独立工作项。

## 3.2 Part 级还原现状（本轮的核心结论：轮廓分高 ≠ 零件对）

这是本轮最该被读到的一节。三份基准全绿、`scale.ok` 全绿，**与此同时**零件级还原几乎是零：

| 模型 | 变体 | 产出件数 | 真值件数 | **Part+Color F1** | **Part-only F1** | **Connection F1** |
|---|---|---|---|---|---|---|
| lantern | 默认无 BOM / `--part-accurate` 无 BOM | 244 / **174** | 88 | 0.0663 / **0.2672** | 0.1928 / **0.3511** | 0.0099 / **0.0109** |
| lantern | 默认有 BOM / `--part-accurate` 有 BOM（`deficits: {}`，`spanOk: true`，**100.0%**） | 261 / **88** | 88 | 0.0000 / **0.2841** | 0.1834 / **1.0000** | 0.0155 / **0.0845** |
| cottage | 默认无 BOM / `--part-accurate` 无 BOM | 62 / **74** | 77 | 0.0432 / **0.2517** | 0.1583 / **0.4371** | 0.0000 / **0.1095** |
| cottage | 默认有 BOM / `--part-accurate` 有 BOM（`deficits: {}`，`spanOk: true`，**90.91%**） | 97 / **70** | 77 | 0.1494 / **0.5306** | 0.6092 / **0.9524** | 0.0147 / **0.0621** |
| mecha | 默认无 BOM / `--part-accurate` 无 BOM | 48 / **60** | 87 | 0.0000 / **0.0408** | 0.1333 / **0.2585** | 0.0036 / **0.0103** |
| mecha | 默认有 BOM / `--part-accurate` 有 BOM（`deficits: {}`，`spanOk: true`，**93.10%**） | 46 / **81** | 87 | 0.0000 / **0.2619** | 0.1353 / **0.9643** | 0.0000 / **0.0276** |
| 60239 | `--part-accurate` 无 BOM（`synthetic-control` `16×8×15`） | **139** | 91 | **0.0174** | **0.0870** | **0.0000** |

> 2026-12-08 Phase 5 最新 CLI 实测口径（`out/phase5-closeout/bench-model-tiers.json` + `test/part-fit-accurate.test.mjs` 32/32 + `test/part-fit-accurate-phase5.test.mjs` 5/5）：所有 `--part-accurate` 产物均通过 `validate --seam-audit --motion-audit`（0 errors、6 结构审计码全 0、单连通、`status` 全 `inferred`），3 个 BOM 变体保持逐件严格零超用（`deficits: {}`）与 ≥ 90% 守恒率；无 BOM 变体 `scaleGate` 与 `diffGate` 全绿。`lantern` 与 `mecha` 在离线 `observations v2` 通用几何先验下通过 `tools/vlm-ab-eval.mjs` 进一步提升至 `lantern Part-only 0.4580 (+0.1069)`、`mecha Part-only 0.2857 (+0.0272)`。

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
| Phase 4 收尾全量复跑（2026-12-07） | `npm test` + `npm run test:e2e` | `2,142` + `140` | `2,142 / 2,142` + `140 / 140` | 0 | `0` |
| **Phase 5 收尾全量复跑（2026-12-08 最新）** | `npm test`（`node --test --test-concurrency=2 "test/*.test.mjs"`，202 顶层测试文件） | **2,191**（11 suites，732.3s） | **2,191 / 2,191**（`fail 0` / `cancelled 0` / `skipped 0` / `todo 0`） | 0 | `0` |
| Phase 5 收尾 E2E 复跑（2026-12-08） | `npm run test:e2e` | **140**（109.1s） | **140 / 140** | 0 | `0` |
| Phase 5 专项 + F22 + 规范一致性（2026-12-08） | `node --test test/m4-optimizations.test.mjs test/docs-spec-consistency.test.mjs test/phase5-scale-and-vh.test.mjs test/phase5-60239-ceiling.test.mjs test/phase5-vlm-ab-harness.test.mjs test/part-fit-accurate-phase5.test.mjs` | **53**（194.1s） | **53 / 53** | 0 | `0` |
| Phase 5 独立对抗审查（2026-12-08，**[AUDIT-REPORT.md](out/phase5-audit/AUDIT-REPORT.md)** 裁定 `READY`） | 白盒审查 `90d1195a..d34411d7` + 包 A/B/C/D 黑盒探针 + 3 份 `--only hash` + `eval-holdout` | `P0=0 / P1=0 / P2=1`（60239 Z-span 标定缺口） | **READY** | 0 | `0` |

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

- **零件级还原（主线，已有提升但仍未过门禁）**：无 BOM `--part-accurate` 的 Part-only F1 现为 `lantern 0.3511` / `cottage 0.4371` / `mecha 0.2585` / `60239 0.0870`（可达上界 `0.977` / `0.923` / `0.792` / `0.124`），相对 Phase 4 均值由 `0.2368` 升至 `0.2834`（+0.0466），但仍仅 `cottage` 过 Part F1 门禁。**Connection F1 是全仓最大瓶颈**（无 BOM `lantern 0.0109`、`mecha 0.0103`、`60239 0`，即便有 BOM 也仅 `0.0276–0.0845`）。
- **颜色通道仍受小件体积主导**：`src/core/visual-hull.js` 的默认路径 `resolvePlacementColor` 依旧按**整盒体积**多数票；按外露面取样只在 `partAccurate === true` 分支生效，默认路径未改。
- **`60239` 实拍证据仍 pending 且存在 Z 跨度截断（审计 P2）**：Phase 5 包 C 已补齐六向 `synthetic-control` 控制图与真实 B2 上界（消除 `ceiling-missing`），但 `16×8×15` 实搭 Z 跨度仅 `5`、`16×12×12` 实搭 Z 跨度仅 `7`（均通过结构校验，需显式深度跨度诊断）；且 `60239` 仍无真实多角度实拍照片（`pendingRealPhotoEvidence` 保留）。
- **自动复原绝对尺度**：`mecha` 纯照片 Visual Hull 整轴坍缩已在包 B 修复（`4×4×17 → 8×4×20`），但灯笼无标定垫仍解出 `8×10×31` vs 实物 `10×10×36`；无物理标定垫 / 双轴 `stud-pitch` 时 `autoScaleGate.absoluteScaleVerified` 恒为 `false`。
- **`bench-model-tiers --suite --pred-dir out/phase5-preds` 仍非全绿**：4/4 样本均已独立评测（`selfCompareSamples: []`、`pendingSamples: []`），均值 Part-only F1 `0.2834` / Graph F1 `0.0327`，`partF1Summary.allEvaluatedPassed: false`（仅 `cottage` 通过，`lantern` / `mecha` / `60239` 均如实报 `part-only-low`）。
- **`holdout` 留出集与线上 VLM 实测仍未采集**：`eval-holdout.mjs` 仍为 **exit 4 / `holdout-not-collected`**（ledger **0 字节**）；线上 VLM（`tools/vlm-ab-eval.mjs` 无凭证）仍诚实返回 **exit 3 / `pending-live-llm-api`**（`networkCalls: 0`）；第三方盲拼与实物物理签收同样待采集。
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

**Phase 4/5 新增子模块均已补齐列入 F22 门禁（`6f6d4035`）**：`src/core/convert/photo-io.js`、`src/core/convert/parts/surface-color.js`、`src/core/convert/vlm/observation-priors.js`、`src/core/convert/vlm/reconstruct-with-priors.js` 均已加入 `test/m4-optimizations.test.mjs` 的 `submodules` 与 `nodeSubmodules` 列表并通过预算与解析检查（`5/5 PASS`）。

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
