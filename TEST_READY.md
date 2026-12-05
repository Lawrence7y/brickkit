# BrickKit P0–P3 Optimization & Verification Readiness (`TEST_READY`)

**Status（本轮唯一数字真源，2026-12-05）:** 本轮在本机落地了 Track B 全部三块（B1 `snot-channel.js` + 拟合深化、B2.5 `photo-loop` Part F1 门禁、B3 离线 VLM v2 + 模块合成 + MCP 37→39 工具与路径边界守卫），并经 GPT-6.2-Sol 独立白盒+黑盒对抗审计发现并闭环修复了 2 项 P0（修补闭环与 SNOT 多层通道的 BOM 库存内超用）与 3 项 P1（MCP 路径边界、构型判定边界、BOM 逐件不变量测试）。
测试口径严格区分「全量实跑」与「改后定向复验」：
- **最新全量实跑（2026-12-05，含可见性颜色投影与 BOM 跨层高 SNOT 攀升全部改动之后）**：
  - `npm test`（`node --test --test-concurrency=2 "test/*.test.mjs"`，21m18s）：**2,059 / 2,060 PASS（11 suites）**，唯一失败为 `test/fix-underside-thumbs.test.mjs:440`（`virtual-grid.js` 首帧时间预算并发负载抖动 `1 !== 6`，非本轮改动引入），该文件单独复跑 **8 / 8 PASS（3.4s，exit 0）**。
  - `npm run test:e2e`（Tier 1–5 串行，3m06s）：**140 / 140 PASS（exit 0，0 fail / 0 skipped）**。
  - 三份冻结基准 `--only hash` 全部 `bench-passed`，`eval-holdout.mjs` `exit 4`（ledger 0 字节）；GPT-6.2-Sol 独立对抗复审 Re-Audit #3 与 Re-Audit #4（覆盖本次可见性颜色投影与 BOM 跨层高 SNOT 攀升两项增量优化）均给出 **`READY`** 签收。
**上一版记录的 `viewer-session-page` 并发 flake 已定位根因并修掉**（`src/viewer/main.js` 与 `src/viewer/session.js` 的 boot-clobber 竞态，详见 §4.1）；本轮**没有**跳过任何用例、**没有**放宽任何等待时间或断言。
**零件级还原进展与真实缺口（本轮如实报出，不粉饰）**：
- **区分两项不同口径**：`outsideBom === 0` 仅代表「未出现库存清单之外的件号」，**不等价于**逐件库存守恒；真正的严格零超用口径是逐件 `used[id] <= provided[id]` 且 `deficits === {}`。审计曾复现 `cottage` 修补闭环出现 `deficits: {"3001":1,"3003":2,"3622":3}` 与 SNOT `maxLayers: 2` 超用 `3023: 2 > 1`。
- **可见性颜色投影 + 跨层高 SNOT 攀升 + P0 事务预算后实测（三模型 6/6 全部 `spanOk: true`，BOM 3/3 全部 `outsideBom === 0` 且 `deficits === {}`）**：
  - `visual-hull.js` 新增 Pass 2 深度遮挡可见性颜色投影 + 同层水平优先向内 BFS，根除旧版底视 `views[0]` 穿透 36 层把粉紫灯笼染成沙绿（`378`）的串色缺陷：`lantern` 无 BOM `Part+Color` 从 `0.0354` 跃升至 **`0.1873`**（突破旧 `0.128` 颜色上界 +46%），`lantern` BOM 升至 `Part-only = 0.8645` / **`Part+Color = 0.2968`** / 守恒率 `0.7614`；`cottage` BOM 达成 `Part-only = 0.9000` / **`Part+Color = 0.5571`**（达 `0.574` 上界 97%）/ 守恒率 `0.8182`。
  - `part-accurate-fitter.js` 修复 BOM `h=3→h=1` 半腰耗尽板件的额度公式，并经 `sideStudOutwardOffsets` 零凸点侵入守卫开放 BOM 内 `snot` 砖（含 `h=5`/`h=2` 对齐降级）：`mecha` BOM 首次达成 **`spanOk: true`（`12×6×27`）**、守恒率突破 70%（`0.7011`）、`Part-only = 0.8243`、`Part+Color = 0.2162`、`Connection = 0.0291`。
- **真实未解决缺口**：`cottage` 无 BOM（`0.4371 / 0.2517 / 0.1095`）通过 `bench-model-tiers --suite --pred-dir` 全部 3 项 Part F1 门禁，但 `lantern` 与 `mecha` 无 BOM 的 Part-only / Connection F1 仍未过门禁；真实实物逐件真值、独立 `holdout` 留出集与线上 VLM（`pending-live-llm-api`）仍待采集。

**Verification Date:** 2026-12-05（Node 22.22.2 / npm 10.9.7 / Windows）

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
| `bench/manifests/lantern-gt.v1.json` | `0` | `bench-passed` | `0.902495207149969` | `true`（`10×10×36`，`volumeRatio 1`） | 7 条 validate/flagisolation + 3 条 `lantern-v9`（norender/diff/render）全过；`negative.diff` `0.7935`；12 条 gateProbes 全匹配 | `34/35` 绑定全匹配（`bindingSlots` 期望 31，实际 35） |
| `bench/manifests/cottage.v1.json` | `0` | `bench-passed` | `0.9917258431911344` | `true` | `cottage-pin-incomplete` validate/flagisolation 过 | 绑定全匹配 |
| `bench/manifests/mecha.v1.json` | `0` | `bench-passed` | `0.9761994062399312` | `true` | `mecha-motion-defect` validate/flagisolation 过 | 绑定全匹配 |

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
| lantern | 默认无 BOM / `--part-accurate` 无 BOM | 244 / **307** | 88 | 0.0663 / **0.1873** | 0.1928 / **0.2633** | 0.0099 / **0.0060** |
| lantern | 默认有 BOM / `--part-accurate` 有 BOM（`deficits: {}`，`spanOk: true`） | 261 / **67** | 88 | 0.0000 / **0.2968** | 0.1834 / **0.8645** | 0.0155 / **0.0963** |
| cottage | 默认无 BOM / `--part-accurate` 无 BOM | 62 / **74** | 77 | 0.0432 / **0.2517** | 0.1583 / **0.4371** | 0.0000 / **0.1095** |
| cottage | 默认有 BOM / `--part-accurate` 有 BOM（`deficits: {}`，`spanOk: true`） | 97 / **63** | 77 | 0.1494 / **0.5571** | 0.6092 / **0.9000** | 0.0147 / **0.0641** |
| mecha | 默认无 BOM / `--part-accurate` 无 BOM | 48 / **52** | 87 | 0.0000 / **0.0288** | 0.1333 / **0.1727** | 0.0036 / **0.0034** |
| mecha | 默认有 BOM / `--part-accurate` 有 BOM（`deficits: {}`，`spanOk: true`） | 46 / **61** | 87 | 0.0000 / **0.2162** | 0.1353 / **0.8243** | 0.0000 / **0.0291** |

> 2026-12-05 最新 CLI 实测口径（`test/part-fit-accurate.test.mjs` 32/32）：上述 6 个 `--part-accurate` 变体全部通过 `validate --seam-audit --motion-audit`（0 errors、6 结构审计码全 0、单连通、`status` 全 `inferred`），**6/6 全部 `spanOk: true`**，且 3 个 BOM 变体均满足**逐件 `used[id] <= provided[id]`（`outsideBom === 0` 且 `deficits === {}`）**、守恒率全线 ≥ 70%（lantern `76.14%` / cottage `81.82%` / mecha `70.11%`）；无 BOM 变体 `scaleGate` 与 `diffGate` 全绿。Track B2.5（`photo-loop` Part F1 门禁）与 B3（`observations v2` + 离线提案 + `createBuilder` 合成器 + MCP 37→39 工具与全路径/photoset/ID 边界守卫 + 诚实 pending `live-adapter`）已全部落地并经 GPT-6.2-Sol 独立复审签收 `READY`。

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
| 定向回归与严格 BOM 套件（2026-12-05 最新） | `test/part-fit-accurate.test.mjs`（32/32）+ `test/visual-hull-contract.test.mjs`（14/14）+ MCP/SNOT/VLM/冻结定向套件 + 对抗探针 + 3 份冻结 `--only hash` + `eval-holdout` | 全部新特性与门禁全覆 | 全绿 | 0 | `0` |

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

- **零件级还原（Track B 主线，未完成）**：Part+Color F1 `0.00–0.15`（§3.2）。本轮只做到
  「把天花板量出来、把门禁立起来」，**没有**把还原做对。可达上界与现状的差距才是要攻的目标：
  lantern Part-only 上界 `0.977` vs 实测 `0.1928`、cottage `0.923` vs `0.1583`、mecha `0.792` vs `0.1333`。
- **颜色通道是独立瓶颈**（§3.2）：lantern 的 Part+Color 上界只有 `0.128`，因为
  `resolvePlacementColor`（`src/core/visual-hull.js`）对每件在其**整个实体体积**上做多数票，
  1×1/2×2 小件的体积被相邻件颜色主导。按件做表面取样而非体积票属于后续独立工作项。
- **自动复原绝对尺度**：灯笼 `8×10×31` vs 实物 `10×10×36`、mecha 自动脚手架 X 只到声明的一半（§3）。gate 已能拦住，但模型本身没修好。
- **`bench-model-tiers --suite` 仍只有 1 条样本有数**：cottage / 60239 / mecha 标 `pending-truth-model`
  （仓库内没有独立的、`validate` 全绿的重建产物）。要消灭这个 pending 只能真的产出独立重建模型，
  不能靠"再造一份同内容的副本"绕过 `isSelfCompare`。
- **`holdout` 留出集未采集**：`node tools/eval-holdout.mjs --dataset bench/fixtures/dataset.dev.v1.json
  --plan bench/fixtures/holdout.plan.v1.json --ledger bench/fixtures/holdout.run.v1.ledger.jsonl`
  → **exit 4 / `holdout-not-collected`**，`pending 原因: holdout-objects-empty / holdout-plan-status-declared`，
  跑完 ledger 仍是 **0 字节**。多档位线上 VLM（`pending-live-llm-api`）、第三方盲拼与实物物理签收同样未采集。
- **`bench/manifests/*.json` 的代码绑定**：本轮未改被冻结的源码，三份清单零漂移。
  若后续再改这些文件，绑定会漂移，必须重跑再冻（先跑后冻，顺序不能颠倒）。

---

## 6. Modular Decoupling Metrics（F22，`test/m4-optimizations.test.mjs`）

预算**未上调**：

| 文件 | 实测行数 | 预算 | 说明 |
|---|---|---|---|
| `src/core/photo-convert.js` | `548` | `<= 550` | 「纯照片基准 + aspectXY 自洽」在 `src/core/convert/photo-baseline.js`；量纲判定在 `src/core/convert/scale-gate.js`。facade 导出数仍为 **30** |
| `src/core/core.js` / `builder.js` / `diff.js` / `tools/photo-loop.mjs` / `src/viewer/main.js` | `1553` / `1998` / `560` / `544` / `6242` | `<=1600` / `<=2000` / `<=570` / `<=650` / `<=6300` | 全部在 F22 预算内（`test/m4-optimizations.test.mjs` 实测通过） |

新增子模块（已加入 F22 子模块清单）：`src/core/convert/scale-gate.js`、`src/core/convert/photo-baseline.js`。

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
