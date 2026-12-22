# Phase 56A — 全局装配求解器：opt-in `complete` 证据策略（含复核修订）

本文件记录 `docs/phase54-global-assembly-abstention.md` 五个 `SUITES.quick` 合成控制全部「截断弃权」的
根因定位、opt-in 的通用改进（`evidencePolicy: 'complete'`）、前后实测对照与明确边界。
**默认协议的行为不变**（阈值、预算、候选域、判定语义逐项未动）；**输出新增披露字段，因此本文不宣称
“逐字节不变”**——兼容性以第 4 节的 before/after JSON 结构对比为准。

| 版本 | 日期 | 内容 |
|---|---|---|
| 56A 初版 | 2026-12-20 | 根因定位、`complete` 策略初版实现、quick 五场景对照 |
| 56A 复核修订 | **2026-12-21** | 解析行改为**推导**而非编造全 0；不完整证据显式标记并阻止唯一推荐；声明预期显式计账；新增真平局对照；文档改为 before/after JSON 结构对比；full 套件 default/complete 对照 |

> 复核日期以仓库工作区时钟（Asia/Shanghai）为准：2026-12-21。
> 复现命令见第 10 节；全部脚本只读，不写 `out/`、不写留出集、不提交。

---

## 1. 根因定位（初版实测，2026-12-20；复核沿用）

复现命令（改动前）：

```bash
node tools/bench-global-assembly.mjs --suite quick
# 五个场景全部 decision:'ambiguous' / bestId:null / truncated:true
```

用真实 A/B/C 逐场景诊断（`.tmp/p56-solver/`，夹具在 `os.tmpdir()` 生成，不改仓库），
得到五个场景的**共同**截断链，与场景名无关：

| # | 根因 | 观测证据 |
|---|---|---|
| 1 | **栅格预算 starvation**：A 按生成顺序为每个候选、每个视角花 2 张 raster（`measureOutlineResidual`），`maxPhotoRasters=96` 只够 8 个候选 × 6 视角 — 实际只测了 8 个候选（`used:true`），其余 21–52 个候选完全没有测量（`used:false`） | translationBom: hyp 49 / used 8 / unmeasured 41；noChange: 52 / 8 / 44 |
| 2 | **tier 忽略符号**：`residualTier(groupCount, residual)` 只数「被测量的组数」，零增益和负增益也计入 `supported`。真实修复排不到前面，而全零增益的旋转/重扣（`postA rotate +y/180`，6 组全 0）先拿到 `supported` 并消耗队首预算 | 未限预算时 postA rotate 180 的 `byGroup.1..6.gainPixels` 全 0，却 `tier:'supported'`、score 30.75 |
| 3 | **无去重 / 无缓存**：同一世界包围盒签名（`boxesSignature(partBoxes(after))`）的候选（resnap↔translate 孪生、rot 90/270 孪生）被重复测量；每个候选每视角都重新投影一次 baseline 减去该实例的模型，丢弃 A 已经验证过的 `ctx.baseRaster` | 每场景 19–38 个 box class 里 2–4 个与基线相同，仍需每类 6 raster |
| 4 | **截断不传播**：`stats.views.truncated` 在预算恰好打满时不置位，A 顶层 `truncated` 也保持 `false` → C 只能靠事后推导的 `evidence-coverage-truncated` 门弃权 | C `decisionReasons` 含 `evidence-coverage-truncated` + `budget-truncated` |

`name` 无关的通用结论：**问题在证据「采样顺序 + 复用 + 符号语义」，不在预算不够，
也不在阈值太严**。因此不放宽 `maxPhotoRasters=96`、不动任何阈值、不硬编码场景名。

---

## 2. 改进：`evidencePolicy: 'complete'`（opt-in）

A（`global-position-candidates.js`）新增 `EVIDENCE_POLICIES = ['default', 'complete']`；
C（`solve-global-assembly.js`）转发 `evidencePolicy`；`tools/review-global-assembly.mjs` 与
`tools/bench-global-assembly.mjs` 新增 `--evidence-policy default|complete`。全部 fail-closed：
未知值报 `invalid-evidence-policy`。

`complete` 策略做六件通用、可证明的事（**同预算、同探针、同物理检查**）：

1. **按精确世界包围盒签名去重（class）**：类的键是**未取整**的盒集合签名
   （`exactBoxesSignature`），因此「同盒 ⇒ 同轮廓 ⇒ 同残差行」的前提成立；取整签名不足以支撑该前提。
2. **最近移动优先排序**：class 按 `displacementOf` 升序（平移格距 + 旋转 1 + 换件 2）测量，
   让预算先花在最可能的修复上。
3. **负组早停**：一个 class 在某个独立视角组出现负增益即停测 — 冲突已成立且不可能被后续组
   撤销，后续组无法改变 `tier`（`conflict`）、分数或结论。诚实披露 `stoppedEarly:true`。
4. **同盒候选的残差行改为「推导」而不是「编造」**（复核修订，详见第 3 节）。
5. **失败与部分证据显式标记**（复核修订，详见第 4 节）。
6. **零代价解析判定**保留，但语义被收紧：解析只在**能证明**时使用，推不出来就退回实测。

**tier 语义（仅 `complete` 策略）**：`residualTierPositive` 只把**正增益**的独立组计为支持
（零增益组不再算票，负增益组仍为 `conflict`）；`single-group` 1 组、`supported` ≥2 组，
与既有阈值相同（`minIndependentSupportViews=2` 不变）。

C 侧（仅 `complete` 策略）：组合候选不再取成员 `max` 位置分，而是**取较弱成员**的
tier 位置分；`evidence.tier` 取最弱成员、`conflict` 任一成员冲突即冲突。`default` 策略保持 Phase 51 的
`max` 语义逐字不变。

A 的 `stats.views` 披露字段：`classes` / `measuredClasses` / `unmeasuredClasses` /
`analyticClasses` / `incompleteClasses`；`stats.evidence.policy` 记录策略名、`stats.evidence.incomplete`
记录是否存在不完整证据。

---

## 3. 复核修订一：同盒候选的残差行必须「推导」，不能披露全 0 的假实测

### 3.1 初版的问题

初版把「候选盒集合与基线实例盒集合相同」的 class 当作**同义反复**直接判成
`used:true, strength:0`，并披露 `mine=0 / sourceMissing=0 / sourceSurplus=0 / gainPixels=0`。
这是错的：

* 「候选轮廓 = 基线轮廓」只能推出**候选与基线的差**为 0，推不出**残差行**为 0。
  残差行是「候选自己拥有的像素中，有多少落在照片缺失区、多少落在照片多余区」；
* 候选拥有的像素正是**基线实例自己的像素**，它们落在基线掩膜之内，
  因此**永远不可能**是「missing」（missing = 照片 ∧ ¬基线），只可能是「surplus」；
* 所以正确值是 `gain = −(基线实例自有像素中落在照片之外的像素数) ≤ 0`。
  只要该实例自身区域含多余像素，初版的全 0 行就是**错的**，而且会把真实的**冲突**掩盖成中性。

### 3.2 复核后的实现（可证、无近似）

`complete` 策略新增 `analyticOwnerEquivalenceRow(view, partId)`：
直接用**已校验的基准 owner 栅格**（`ctx.baseOwners / baseMask / photoMask`）推导该行，
`gainPixels = −sourceSurplus`、`sourceMissing ≡ 0`。前提与守卫：

* 候选盒集合与基线实例盒集合**逐元素相等**（未取整签名）；
* 该视角的基准投影**没有越出固定画面**（否则候选栅格会 expand，与基准的 photo 空间映射不再一致）；
* 该实例在基准栅格里可观测（`baseIds` 中存在）。

任一前提不成立 → **退回实测**（花 raster），解析捷径绝不编造行。

### 3.3 对照核实（实测，2026-12-21）

`.tmp/p56-solver/r3/analytic_vs_measured.mjs`：对 `translationBom / ambiguousAbstain /
wrongConnection / noChange / technicLegal` 五个夹具的全部 102 个（视角 × 实例）组合，
把「实测行」（`stripInstance + after` 再栅格化）与「解析推导行」逐字段比较：

```
checked 102  equal 102  diff 0
```

`test/phase56-solver-evidence-integrity.test.mjs` 把这条对照固化为回归断言
（`mine / sourceMissing / sourceSurplus / gainPixels / strength` 逐字段相等），
并断言：

* 解析行带 `analytic:true, measured:false` —— 解析跳过与实际测量**明确区分**，不再冒充实测；
* 至少存在一行**非 0**（证明初版的全 0 行确实是错的）；
* 解析行 `sourceMissing ≡ 0`、`strength ≤ 0` —— **不得误计支持**：解析行永远不会给任何 class 贡献支持票。

### 3.4 与默认策略的一致性

初版的解析捷径让 `complete` 与 `default` 在同一 class 上给出**不同**的数（0 vs 实测的负值）。
复核后两者一致：`translationBom` 夹具上用**默认策略**跑 A，与 Phase 51 基线产物
（`.tmp/p56-solver/translationBom-a.json`）逐字段对比，结果是 **49 个假设、decision 相同，
仅新增两个披露字段**（`stats.evidence.policy`、`stats.evidence.incomplete`），其余逐字节相同。

---

## 4. 复核修订二：失败 / 部分证据必须显式标记，并阻止唯一推荐

### 4.1 初版的问题

`measureClassResidual` 的 `catch` 包住整个视角循环：某个视角测量抛异常时，
已经测到的**部分组**仍然 `used:true`，而既不标截断也不标不完整 —— 部分证据被当成完整证据。

### 4.2 复核后的实现

* 逐视角 `try/catch`：某视角测量抛异常 → `failedViews++`，该组计入 `partialGroups`，
  class 标 `incomplete:true`；**不**再把「部分组」当作完整投票。
* 候选实例在该视角**不可观测**（栅格 `ids` 里没有它）时，**不是「实测为 0」**，
  而是「没有测到」→ 同样计入 `failedViews` 并标 `incomplete`。
* 预算在 class 内部切断 → `capped:true` + `incomplete:true`（截断即不完整）。
* **已证冲突的早停保留**：负增益组一旦成立，冲突不可撤销，后续组无法改变 `tier`/分数/结论，
  因此早停是**终局判定**而不是「部分测量」，不额外标 `incomplete`。
* C 侧：`readPositionEvidence` 读出 `incomplete / failedViews / partialGroups / evidenceMethod`；
  只要**任一**候选的证据不完整，证据集合即判定为不完整 → `decision:'ambiguous'`、
  `bestId:null`、理由 `evidence-incomplete`（截断同时存在时追加 `budget-truncated`），
  **即使领先候选分数明确也不给唯一建议**。

### 4.3 实测断言（真实多视角、真实预算）

* `test/phase56-solver-evidence-integrity.test.mjs`：
  * 「真实多视角下预算截断会标记不完整证据，并阻止唯一推荐」—— 用 4×8 底板 + 6 块 1×1 砖的**真实
    夹具**（渲染 6 张真实视图、真实登记上下文），实测 `stats.views.truncated === true`、
    `rasters ≤ 96`，且存在 `views.incomplete === true` 的候选，C 侧 `bestId === null`。
    （初版测试只有「没有视角所以什么都没发生」，**证明不了**部分组与预算截断。）
  * 「C 侧对不完整证据 fail-closed」—— 注入带 `incomplete:true` 的 A 行（生产 B 参与物理核验），
    C 必须 `ambiguous` + `bestId:null` + 理由含 `evidence-incomplete`，且假设行必须披露该标记。

---

## 5. 复核修订三：声明预期必须显式计账（`failedCases=0` ≠ 预期满足）

### 5.1 问题

夹具 `ambiguousAbstain` 声明 `expectedAbstention:true`（Phase 51E 既有声明，**未修改**），
而在 `complete` 策略下它给出唯一建议。初版基准只报 `summary.failedCases = 0`，
读者会误以为「声明预期全部满足」—— 运行失败计数**不能**代替「声明预期是否满足」。

### 5.2 现在的计账

基准报告新增 `summary.expectation` 与逐场景 `expectation`：

| 字段 | 含义 |
|---|---|
| `declared` | 有声明预期的场景数 |
| `met` | 实际满足声明预期的场景数 |
| `satisfied` | **是否全部满足**（字面量；有偏差即 false） |
| `deviationCases` / `deviations` | 偏差场景 id 与逐条明细（预期 / 实际 / 决策 / bestId / 决策理由 / 原因） |
| `unexplainedDeviationCases` | **没有机器可核对原因**的偏差（应为空） |

每条偏差必须带一个可核对的 `explainedBy`：

* `complete-evidence-policy-resolved-the-declared-abstention`
  —— opt-in 完整证据把一个声明为「弃权对照」的夹具唯一解出（**是偏差，不是满足**）；
* `evidence-insufficient:<reason>` —— 声明要修复却弃权，原因取自机器可核对的理由码白名单
  （`no-position-support` / `single-view-support` / `budget-truncated` / `evidence-coverage-truncated` / …）。

`failedCases` 仍然是**运行/完整性**失败计数，报告里明确写着它不能代替预期满足。

---

## 6. 复核修订四：真正的平局对照（新增夹具 `symmetricTie`）

初版把 `ambiguousAbstain` 当作「对称平局」控制，但它在完整证据下唯一可解，**不是**平局；
用它冒充平局是不诚实的。现新增**独立**夹具：

* 4×8 底板（3035）+ **两块完全相同**的 1×2 砖（b1、b2）；
* 真值只移动其中一块（`b1` 移位、`b2` 不动）；
* 固定相机证据**无法分辨是哪一块移动**：候选「b1 → 真值位姿」与「b2 → 真值位姿」
  拥有**完全相同**的照片缺失像素 ⇒ 残差逐视角相同 ⇒ 分数完全相同。

实测（`complete` 策略，6 个独立视角组，未截断）：

```
symmetricTie  decision=ambiguous  bestId=null  truncated=false
reasons=["top-candidates-tied"]
stats.views: registered=6  independentGroups=6  unmeasured=0
```

两个并列候选 `total` 与 `posScore` 完全相等、`support` 均 ≥2、位姿**不同**；
`bestId` 为 null 的原因是 `top-candidates-tied`，**不是**预算截断
（`budget-truncated` / `evidence-coverage-truncated` 均不出现）。
真值候选本身就在并列集合里 —— 也就是说：**证据不足以区分两个同样受支持的不同可行姿态时，
求解器必须弃权，而不是挑一个。**

`translationBom` 的唯一正确建议保持不变（`bestId=P51-slotB-83be1de19e7027d9`，`decision=review-candidate`），
**没有任何硬编码**：并列与唯一都由证据与分数决定。

---

## 7. 前后对照（before / after JSON 结构对比）

### 7.1 对比口径

* **before** = 56A 初版（2026-12-20/21 的第一轮实现）产出的基准报告：
  `.tmp/p56-solver/r2/full-before-default.json`（`sha256 1084938d8a594689…`）、
  `.tmp/p56-solver/r2/full-complete.json`（`sha256 2b6895d1dc9ed8b4…`）；
* **after** = 本次复核修订后的基准报告：
  `.tmp/p56-solver/r3/final-full-default.json`（`sha256 8086bd63c264547c…`）、
  `.tmp/p56-solver/r3/final-full-complete.json`（`sha256 5890cfd312034e43…`）；
* quick 套件 after：`final-quick-default.json`（`sha256 b12bc0bd0c156657…`）、
  `final-quick-complete.json`（`sha256 939c0796e6898735…`）。

### 7.2 实测结构差异（`--suite full`，两种策略）

对 10 个**共有场景**逐字段对比（脚本 `.tmp/p56-solver/r3/before_after_diff.mjs`）：

| 策略 | 共有场景的差异 | 汇总差异 |
|---|---|---|
| default | **只有新增字段**（每场景 `abstention.decisionReasons`、`abstention.evidence`、`expectation`），**没有任何既有字段的值发生变化** | 场景计数 10→11（新增 `symmetricTie`）、`summary.expectation` 新增、两个均值因分母变化而变（`positionAccuracy 0.83→0.815155`、`partF1 0.97778→0.9798`） |
| complete | **只有新增字段**（同上），**没有任何既有字段的值发生变化** | 场景计数 10→11、`summary.expectation` 新增、`positionAccuracy 0.92→0.896973`、`partF1 0.97778→0.9798` |

即：**默认协议下每个场景的 decision / bestId / truncated / scores / safety 全部逐字段不变**；
报告整体**不是**逐字节一致（新增披露字段 + 新增一个场景），因此本文**不宣称**逐字节一致。

### 7.3 求解器自身输出的前后对比（默认策略）

* A 模块（`enumerateGlobalPositionCandidates`）：与 Phase 51 基线产物逐字段对比，
  **仅新增** `stats.evidence.policy` 与 `stats.evidence.incomplete` 两个字段；
* C 模块（`solveGlobalAssembly`）：把本次修订新增的字段回退成「before」副本后同夹具对跑，
  差异为 **每条假设新增 4 个披露字段**（`positionEvidence.incomplete / failedViews / partialGroups /
  evidenceMethod`）+ `limitations` 数组 8→9 条（新增一条“不完整证据不给唯一建议”的边界说明），
  **没有任何既有字段的值发生变化**。

### 7.4 明确不成立的主张

* ❌ “默认输出与改动前逐字节一致” —— 不成立（新增披露字段；基准报告另有新增场景）。
  初版文档里“逐字节不变”与“仅新增字段”并列本身就是自相矛盾，本次改为上面的结构对比。
* ❌ “`failedCases=0` 即预期全部满足” —— 不成立（见第 5 节）。
* ✅ “默认协议的行为不变（阈值、预算、候选域、判定语义逐项未动）” —— 成立且逐项实测（见第 8 节）。

---

## 8. full 套件 default / complete 对照（2026-12-21 实测）

命令：

```bash
node tools/bench-global-assembly.mjs --suite full                            # default（旧协议）
node tools/bench-global-assembly.mjs --suite full --evidence-policy complete  # opt-in
```

| 场景 | 声明预期 | default 决策 | complete 决策 | complete bestId | complete 截断 | 决策理由（complete） |
|---|---|---|---|---|---|---|
| `ambiguousAbstain` | 弃权 | ambiguous | **review-candidate** | `P51-slotB-b19c170f31807a0f` | false | `unique-review-candidate`（**预期偏差**） |
| `extraPart` | 修复 | ambiguous | ambiguous | null | false | `no-position-support` |
| `missingPart` | 修复 | ambiguous | ambiguous | null | false | `top-candidates-tied` |
| `noChange` | 修复 | ambiguous | ambiguous | null | false | `no-position-support` |
| `rotationBom` | 修复 | ambiguous | ambiguous | null | false | `no-position-support` |
| `rotationPhoto` | 修复 | ambiguous | ambiguous | null | false | `no-position-support` |
| `symmetricTie` | 弃权 | ambiguous | ambiguous | null | false | `top-candidates-tied`（**真平局**） |
| `technicLegal` | 修复 | ambiguous | ambiguous | null | false | `no-position-support` |
| `translationBom` | 修复 | ambiguous | **review-candidate** | `P51-slotB-83be1de19e7027d9` | false | `unique-review-candidate` |
| `translationPhoto` | 修复 | ambiguous | **review-candidate** | `P51-slotB-83be1de19e7027d9` | false | `unique-review-candidate` |
| `wrongConnection` | 修复 | ambiguous | ambiguous | null | false | `single-view-support` |

汇总：

| 指标 | default | complete |
|---|---|---|
| `summary.totalCases` | 11 | 11 |
| `summary.abstentionCases` | 11 | 8 |
| `summary.failedCases`（运行失败） | 0 | 0 |
| `summary.expectation.declared / met / satisfied` | 11 / 2 / **false** | 11 / 3 / **false** |
| `summary.expectation.unexplainedDeviationCases` | `[]` | `[]` |
| `summary.meanProposedPositionAccuracy` | 0.815155 | **0.896973** |
| `summary.meanProposedPartF1` | 0.9798 | 0.9798 |
| `summary.meanProposedConnectionF1` | 0 | 0 |

### 8.1 逐场景栅格预算（`complete`，A 阶段；`default` 全部在 96 处截断）

| 场景 | 类数 | 已测 | 未测 | 解析类 | 不完整类 | raster | 截断 |
|---|---|---|---|---|---|---|---|
| `ambiguousAbstain` | 20 | 20 | 0 | 1 | 0 | 27 | false |
| `extraPart` | 38 | 38 | 0 | 4 | 0 | 62 | false |
| `missingPart` | 31 | 31 | 0 | 3 | 0 | 66 | false |
| `noChange` | 38 | 38 | 0 | 4 | 0 | 75 | false |
| `rotationBom` | 36 | 36 | 0 | 3 | 0 | 61 | false |
| `rotationPhoto` | 36 | 36 | 0 | 3 | 0 | 61 | false |
| `symmetricTie` | 37 | 37 | 0 | 2 | 0 | 71 | false |
| `technicLegal` | 19 | 19 | 0 | 2 | 0 | 30 | false |
| `translationBom` | 36 | 36 | 0 | 4 | 0 | 67 | false |
| `translationPhoto` | 36 | 36 | 0 | 4 | 0 | 67 | false |
| `wrongConnection` | 33 | 33 | 0 | 3 | 0 | 43 | false |

`complete` 在**同样 96 raster 硬帽**下覆盖了全部准入类（`unmeasured:0`），
`default` 则每个场景都在 96 处截断（`evidence-coverage-truncated` + `budget-truncated`）。

### 8.2 阈值与预算（一个未动）

`minSupportViews=2`、`totalMarginMin=0.05`、`positionMarginMin=0.02`、`wPosition=0.75`、
`wConnection=0.25`、`tierBase.supported=0.85`、`maxPhotoRasters=96`、`maxCandidates=64`、
`maxChanges=3`、`maxInstances=24`、`maxProbes=4000`、`comboBudget=16`、`maxTrials`（基准 32）。
`test/phase56-solver-evidence-policy.test.mjs` 逐项断言这些常量未被放宽。

### 8.3 回归与反例

* **回归**：Phase 51 `position / connections / solver / bench`、Phase 52 executors、
  Phase 54 abstention、Phase 56A 全部测试通过（`node --test …` 全绿）；
  default 策略下 11/11 场景仍按 Phase 51 协议弃权（行为未变）。
* **反例（歧义）**：`symmetricTie`（真平局）、`missingPart`（两个候选同分）——
  两者都给出 `bestId=null`，理由是 `top-candidates-tied` 而非截断。
* **反例（预期偏差）**：`ambiguousAbstain` 在 `complete` 下给出唯一建议，
  与夹具声明的 `expectedAbstention:true` 冲突 → 计入 `summary.expectation.deviationCases`，
  `satisfied=false`；夹具声明**未改**。
* **反例（证据不足）**：`noChange` / `technicLegal` / `rotationBom` / `rotationPhoto` /
  `extraPart`（`no-position-support`）、`wrongConnection`（`single-view-support`）——
  完整证据下仍无足够正增益，诚实弃权。

---

## 9. 明确边界

- **默认 `default` 策略 = Phase 51 旧协议**：行为不变；输出新增披露字段（见第 7 节），
  因此**不宣称**逐字节一致。
- **`complete` 是 opt-in 证据规划**：只改「哪些类被测、按什么顺序、测几组、何时停、
  同盒类如何求残差行、证据不完整时如何处置」，不改物理核验、硬门、评分权重、margin、
  支持票门槛、raster 硬帽或候选枚举域。
- **解析行的三条前提**（精确盒相等 / 基准未越界 / 实例可观测）任一不成立即退回实测；
  解析行永远 `sourceMissing ≡ 0`，不会给任何 class 贡献支持票。
- **早停只发生在负增益组**（冲突已成立且不可撤销）；正增益/零增益类仍测满独立组。
- **合成控制不是准确率、不是正式证据**：`synthetic:true`；`inspectFormalEvidence({ benchReport })`
  仍 `bench-passed:failed`、`verdict != release-ready`。不写 `out/`、不写留出集/账本/实物证据、
  不提交、不推送。
- **`ambiguousAbstain` 的声明未改**：它不再是「对称平局」控制；真平局由新增的 `symmetricTie` 承担。
  `ambiguousAbstain` 在 `complete` 下唯一可解这一事实，以**预期偏差**形式显式披露。
- **`rotationBom` / `rotationPhoto` 仍无唯一建议**：A 阶段真值姿态不在候选集（A 的原地旋转域固定锚点），
  属 A 的候选设计域限制，本阶段不解决（如实记录，未隐藏）。
- **`parseGlobalReviewParams`**（`tools/session-cycle-executors.mjs`，out of scope）未新增
  `evidencePolicy` 白名单键；通过 cycle 入队的只读执行器仍走 `default`。

---

## 10. 改动清单与复现

改动文件（仅限 56A 范围）：

- `src/core/repair/global-position-candidates.js`：`exactBoxesSignature`；`analyticOwnerEquivalenceRow` /
  `analyticClassResidual`（同盒类的**推导**残差行）；`measureClassResidual` 逐视角失败处理
  （`incomplete` / `failedViews` / `partialGroups` / 不可观测即失败）；`measureCompleteEvidence`
  精确类键 + 解析类 + 统计披露；`cloneResidual` 新字段；`decideOutcome` 不完整证据 → ambiguous；
  `stats.evidence.incomplete`、`stats.views.analyticClasses/incompleteClasses`。
- `src/core/repair/solve-global-assembly.js`：`readPositionEvidence` 读出
  `incomplete / failedViews / partialGroups / evidenceMethod`；假设行披露这四个字段；
  证据不完整 → `ambiguous` + `evidence-incomplete`；`limitations` 增加一条边界说明。
- `tools/bench-global-assembly.mjs`：新增 `symmetricTie` 夹具（真平局对照）；
  `summary.expectation` 与逐场景 `expectation` 声明预期计账；逐场景披露 `decisionReasons` 与
  `evidence`（注册视角数 / 独立视角组 / 未测量数 / 视图截断）；导出 `buildScenarioFixture`、
  `writeFixture` 供测试用真实夹具驱动生产模块。
- `tools/review-global-assembly.mjs`：未改（`--evidence-policy` 白名单已在初版加入）。
- `test/phase56-solver-evidence-policy.test.mjs`：新增 2 项（声明预期计账、逐场景证据披露）。
- `test/phase56-solver-evidence-integrity.test.mjs`（新增，6 项）：解析行对照核实、解析行不得计支持、
  真平局对照（`complete` 与 `default`）、真实预算截断 → 不完整证据、C 侧 fail-closed。
- `docs/phase56-solver.md`：本文档。

复现：

```bash
node --check src/core/repair/global-position-candidates.js
node --check src/core/repair/solve-global-assembly.js
node --check tools/bench-global-assembly.mjs
node --test test/phase51-position.test.mjs test/phase51-connections.test.mjs \
           test/phase51-solver.test.mjs test/phase51-bench.test.mjs \
           test/phase52-executors.test.mjs \
           test/phase54-global-assembly-abstention.test.mjs \
           test/phase56-solver-evidence-policy.test.mjs \
           test/phase56-solver-evidence-integrity.test.mjs

# 前后对照（真实生产者）
node tools/bench-global-assembly.mjs --suite full                              # 11 弃权（旧协议）
node tools/bench-global-assembly.mjs --suite full --evidence-policy complete   # 3 唯一建议 + 8 诚实弃权
node tools/bench-global-assembly.mjs --suite quick --evidence-policy complete  # quick 五场景
```
