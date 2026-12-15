# `plan-repair`：有限预算的通用多步修复规划

> 一句话：**给定一份只读模型和可选锁定集合，把 `repair-visible` / `repair/seam` / `repair/hinge`
> 三族的单步候选串成「连续多个动作」的计划；每一步都跑完整 `validate`（`seamAudit + motionAudit`
> 全开）+ 铰链族严格审计，新增任何问题键即拒绝该候选；搜索宽度、深度、评估次数全部有界，
> 预算用尽与「没有候选」分开写。默认只出报告，写新模型必须显式 `--out`。**

| 入口 | 位置 |
|---|---|
| 内核（纯函数、零 I/O） | `src/core/repair/planner.js` |
| 展示层（步骤可读化 + 文本渲染） | `src/core/repair/planner-steps.js` |
| 命令行 / 文件读写护栏 | `tools/plan-repair.mjs` |
| 回归测试 | `test/general-planner.test.mjs`、`test/general-planner-cli.test.mjs` |
| 被复用的族模块 | `src/core/repair-visible.js`（单步落位/删除）、`src/core/repair/seam.js`（T1）、`src/core/repair/hinge.js`（T2）、`src/core/repair/visibility.js`（可见性自动保护） |

---

## 1. 它解决什么问题（以及它不解决什么）

单步族回答的是「这一刻能做什么」，而真实模型上的缺陷常常是**耦合**的：

- 两块相距很远的悬空件，各需一步，一步都只能修一处；
- 铰链叶片的落位要先把静叶挪到能形成杆夹的位置，才轮得到重算 `pivot/axis`；
- 竖直通缝的重铺会改变邻接关系，而改变后的邻接关系才是下一步的前提。

把候选列表硬拼成计划会踩三个坑，本模块就是为堵这三个坑而存在：

| 坑 | 本模块的做法 |
|---|---|
| **中间态没验过**：单步候选各自校验通过，两步串起来却撞在一起 | 每一步都在**上一步的模型**上重新走完整 `validate` + 铰链审计；与**根基线**按逐件问题键比较，新增任何键直接拒绝 |
| **组合爆炸**：三族 × 多个深度 × 多个候选，很快就是天文数字 | beam 搜索 + 三维预算（宽度/深度/门禁评估数/族内评估数），按指纹去重，超预算如实标注 `truncated` |
| **计划不可复现**：排序依赖 `Map` 插入序或候选生成顺序，重跑就变 | 全部比较器都有最终的指纹/字典序决胜项；同一步骤的字段顺序固定；`elapsedMs` 之外的报告逐字相同 |

它**不**做的（都交给既有模块，只调用、不重写）：

| 能力 | 既有实现 | 本模块怎么用 |
|---|---|---|
| 单步落位（凸点×底孔 → 精确 `at/up/rot/snot`）与删除 | `repair-visible.js` 的 `repairVisible` | 作为 `visible` 族整族接入，`allowRemove` 透传 |
| 跨缝重铺 | `repair/seam.js` 的 `proposeSeamRepairs` | 作为 `seam` 族接入（T1） |
| 杆夹接口与转轴推导 | `repair/hinge.js` 的 `proposeHingeRepairs` | 作为 `hinge` 族接入（T2） |
| 可见性（六面正交投影）与自动锁 | `repair/visibility.js` 的 `detectVisibleParts` + `visibilityLocks` | `autoProtect` 打开时把 `visible ∪ uncertain` 并入锁集合（T4） |
| 物理判据 | `core.js` 的 `validate` | 唯一验收口径，`VALIDATE_OPTS`（`seamAudit + motionAudit`）全开 |
| 逐件问题键与「不得新增」判据 | `repair-visible.js` 的 `issueKeysOf` / `newIssueKeys` | 门禁结论、步骤 delta 的「逐件问题键」都来自它 |
| 模型身份指纹 | `diff-provenance.js` 的 `modelFingerprint` | 状态去重键 |
| 锁定语义（证据/语义/几何三档） | `repair-visible.js` 的 `resolveLocks` + `LOCK_REASONS` | 报告里逐件解释「为什么它动不了」 |

它同样**不**改件号、不换色、不重排步序、不动 `meta`、不改校验阈值、不伪造 `allowFloat`
（见第 5 节门禁）。

---

## 2. 用法

```bash
# 只读规划：报告打到 stdout（人读文本），不写任何文件
node tools/plan-repair.mjs test/fixtures/astra-mecha/raw/model.brick.json

# 机器可解析报告（不含模型）
node tools/plan-repair.mjs model.brick.json --json --pretty

# 报告落盘 + 显式写出新模型（两者都只写新文件）
node tools/plan-repair.mjs model.brick.json \
  --report out/plan.json --out out/model.repaired.brick.json

# 锁定照片里已确认的零件；关掉自动保护，但手工锁仍然生效
node tools/plan-repair.mjs model.brick.json --no-auto-protect --lock r1,r2,r3

# 显式允许删除（破坏性动作，默认禁止）
node tools/plan-repair.mjs model.brick.json --no-auto-protect --allow-remove --out out/model.brick.json

# 收窄预算
node tools/plan-repair.mjs model.brick.json --max-depth 3 --beam-width 3 \
  --max-evaluations 24 --max-family-evaluations 64 --candidates-per-family 3
```

### 库调用

```js
import { planRepair } from '../src/core/repair/planner.js';
import { renderPlanText } from '../src/core/repair/planner-steps.js';

const report = planRepair(model, catalog, {
  lockedIds: ['p1', 'p2'],          // 手工锁：永远生效
  autoProtect: true,                // 默认开：可见 + 不确定件自动加锁
  allowRemove: false,               // 默认关：禁止删除
  includeModel: false,              // 默认关：只出报告
  limits: { maxDepth: 4, beamWidth: 4, maxEvaluations: 48, maxFamilyEvaluations: 128, candidatesPerFamily: 4 },
  maxExternalExpansion: 0,         // T1 端点层外扩：0（默认）|1，会原样传给 proposeSeamRepairs
  visibility: { resolution: 128 },  // 透传给 detectVisibleParts
});
console.log(renderPlanText(report)); // 人读文本
```

### 参数

| 参数 | 默认 | 含义 |
|---|---|---|
| `--out <path>` | 无 | 写出计划模型（**只写新文件**：等于输入或已存在即拒绝；零步骤时拒绝） |
| `--report <path>` | 无 | 把 JSON 报告写到新文件（同样不覆盖；不含模型） |
| `--json` / `--pretty` | 否 | stdout 输出 JSON（`--pretty` 才美化）；默认 stdout 是人读文本 |
| `--lock <id,id,...>` | 无 | 手工锁（可重复）；**任何开关都不能绕过它** |
| `--no-auto-protect` | 否 | 关闭「可见 + 不确定件」自动锁（只关这一层） |
| `--allow-remove` | 否 | 显式允许族模块删除零件（破坏性） |
| `--max-depth <n>` | 4 | 最多连续动作数 |
| `--beam-width <n>` | 4 | 每层保留状态数（0 = 只做诊断，不搜索） |
| `--max-evaluations <n>` | 48 | 门禁评估次数上限（一次 = 一次完整 `validate` + 铰链审计） |
| `--max-family-evaluations <n>` | 128 | 族内候选生成评估次数上限 |
| `--candidates-per-family <n>` | 4 | 每族每层最多接收的候选数 |
| `--max-external-expansion <0\|1>` | 0 | 接缝族（T1）端点层外扩开关：`0` 只许在原占地内重铺，`1` 额外允许端点层轮廓轴向多一格的普通砖/板。它会传进 `proposeSeamRepairs` 并写进 `policy.seam`；其它值直接报错 |

### 退出码

| 码 | 含义 |
|---|---|
| `0` | `solved`：计划完成，最终模型通过全部结构与机构审计 |
| `1` | `partial` / `no-solution`：报告仍完整可用，只是没修完或没找到 |
| `2` | 用法错误、模型读不出、写盘护栏拒绝 |

### 写盘的三条硬保证

1. **默认只出报告**：不传 `--out` / `--report` 时不写任何文件（`--report` 只写报告，不写模型）。
2. **不覆盖原稿**：`--out` / `--report` 解析到仓库内的相对路径统一按**调用目录**解析；
   目标等于输入模型（按 `realpath` 比对）或目标已存在，一律拒绝。
3. **不写白工**：计划没有任何步骤时拒绝 `--out`（写一份与输入逐字相同的副本没有意义）。

---

## 3. 报告契约（`format: "brickkit-repair-plan"`, `version: "1.0"`）

默认**不含** `model` 字段；只有 `includeModel: true`（CLI 传 `--out` 时）才附带最终模型。

| 字段 | 含义 |
|---|---|
| `status` | `solved` / `partial` / `no-solution` |
| `ok` | 仅 `solved` 为 `true` |
| `input` | `{ fingerprint, parts, name }`：输入身份（`stable-json-v1`） |
| `policy` | `{ autoProtect, allowRemove, includeModel, lockedIds, locks, validate, families, seam, limits }` |
| `policy.seam` | `{ maxExternalExpansion }`：T1 接缝族本次使用的端点层外扩档位（默认 `0`） |
| `policy.locks` | `{ manual[], autoVisible[], autoUncertain[], allowFloat[], structural[], frozen[], declared[], effective, reasons{} }`——逐件锁定理由是人类可读中文 |
| `diagnosis` | 根部诊断：`errors/warnings`（原始条目）、`codes`（按码计数）、`hingeCompatibility`、`localFaults`（`diagnoseFaults` 的逐处故障）、`visibility`（可见/不确定/隐藏 + 退化视角） |
| `steps[]` | 见下：每一步的可读动作、逐条变化、前后审计与 delta |
| `result` | `{ solved, partial, errors, warnings, hingeErrors, hingeWarnings, remaining }`，`remaining` 是剩余问题条目 |
| `retention` | `{ before, after, removed[], added[], rate }`，保留率 = 最终件数 / 输入件数 |
| `search` | 见下：预算、实际消耗、状态数、拒绝计数、逐层族诊断 |
| `noSolution` | 仅零步骤且未解决时出现：`{ reason, detail, evidence }`；`reason` 枚举见第 7 节，`evidence` 是逐条分项证据（原因清单 / 故障目标件归属 / 族内信号 / 门禁计数） |
| `notes[]` | 诚实说明（自动保护关闭、预算截断、删除开启、族抛错、allowFloat 声明件…） |
| `elapsedMs` | 墙钟耗时（唯一非确定性字段） |

`steps[]` 每条：

| 字段 | 含义 |
|---|---|
| `index` | 从 1 开始 |
| `family` / `familyLabel` | `visible` / `seam` / `hinge` |
| `action` | 主句，如 `移动 1 件：f1`、`新增 1 件 + 换件 2 件：seam-repair-1` |
| `reason` | 族模块给出的改动理由（中文，可能 `null`） |
| `changes[]` | 逐条：`{ id, target:'part'\|'declaration', action, fields[], part, color, atFrom, atTo, rotFrom, rotTo, upFrom, upTo, step, from, to, text }` |
| `declarationChanges[]` | 铰链族重算的 `pivot/axis`（模型里没有对应零件，`diffParts` 看不到这一层） |
| `edited/added/removed` | 改动的 id 集合（便于机器消费） |
| `audit` | 本步之后的条目计数 `{ errors, warnings, hingeErrors, hingeWarnings }` |
| `delta` | `errors`/`warnings`/`hingeErrors`/`hingeWarnings` 的 `[前, 后]`，外加 `issueKeyErrors` / `issueKeyWarnings` 的逐件问题键 `[前, 后]` |

为什么 delta 有两套计数：`errors` 是「条目」数（`validate.errors.length`），`issueKeyErrors` 是
**逐件问题键**总数（一个「8 件悬空」条目算 8 个键）。修掉其中一件时条目数可能不变，但逐件键会下降——
两套都写出来，才不会出现「明明修了却显示 1→1」的迷惑数字。

`search` 每条：

| 字段 | 含义 |
|---|---|
| `maxDepth`/`beamWidth`/`maxEvaluations`/`maxFamilyEvaluations`/`candidatesPerFamily` | 预算 |
| `evaluations` | 实际门禁评估次数（`≤ maxEvaluations`） |
| `familyEvaluations` | 实际族内评估次数（`≤ maxFamilyEvaluations`） |
| `statesVisited` / `statesAccepted` | 访问过的状态数（含根）/ 进入 beam 的候选状态数；无重复时 `statesVisited = statesAccepted + 1` |
| `depthReached` | 实际展开到的深度 |
| `truncated` / `budgetExhausted` | 是否被截断（任一预算用尽）/ 门禁评估预算用尽 |
| `rejected` | `{ noChange, locked, declaredMember, danglingReference, drift, forgedAllowFloat, duplicate, budget, newIssue }` 计数 |
| `rejectionExamples` | 最多 12 条拒绝样例（码 + 族 + 明细） |
| `familyDiagnostics[]` | 每层每个族的 `{ family, label, status, evaluations, candidates, truncated, … }`——族内部为什么零候选一目了然 |
| `familyErrors[]` | 族模块抛错时的 `{ family, message }`（不吞异常） |

---

## 4. 搜索算法与预算

```
根状态 = 完整审计(输入)
若根已干净 → solved（0 步）
beam = 根
for depth = 1..maxDepth:
  对 beam 中每个状态：
    三族各自生成候选（族内评估计入 familyEvaluations）
    每个候选过「五道门禁」（第 5 节）
    通过 → 记为子状态（记录一步）、更新 best
    若有子状态干净 → solved 并立刻停止
  beam = 子状态按 (错误数 → 警告数 → 步数 → 指纹) 排序后的前 beamWidth 个
```

要点：

- **best 不一定是最后一步**：中途找到的更好状态会被记住，报告里的 `steps` 就是到达该状态的路径；
  这样「修了两处、第三处反而更糟」不会污染计划。
- **去重**：`modelFingerprint` 的 `hash` 作为状态键；已在 `visited` 里的候选直接拒绝（成本为零，
  不消耗门禁评估）。重复状态永远不会进入 beam。
- **排序决胜**：错误数（逐件键，含铰链族）→ 警告数 → 步数 → 指纹。指纹是最后决胜项，
  所以同分状态在不同机器、不同 `Map` 插入序下也排成同一顺序。
- **族的改动形状**（展示层统一规范，见 `planner-steps.js`）：
  `visible` 是 `[{id, op, from, to}]`；`seam` 是 `{edited[], removed[], added[], replacement}`；
  `hinge` 是 `[{id, field, from, to}]`，其中 `field: pivot|axis` 是**声明级**改动。
- **族抛错不吞**：任何族抛异常都记入 `search.familyErrors` 并写入 `notes`，其余族继续跑。

---

## 5. 五道候选门禁（顺序固定，任一不过即拒绝）

| # | 检查 | 成本 | 拒绝码 |
|---|---|---|---|
| 1 | 真有改动（零件集合变了，或声明级改动变了）。**亚 EPS（< 1e-6 格）的位移**与「只改了 `snap` 声明」的候选视为无改动——它们实物上在同一位置，只是浮点推导/记录口径变了 | 免费 | `noChange` |
| 2 | 改动件不落在锁定集合 | 免费 | `locked` |
| 3 | 动了「声明成员」就必须同时更新它所在声明的 `pivot/axis` | 免费 | `declaredMember` |
| 4 | 不得造成声明的悬空引用（删掉被 `mechanisms`/`subassemblies`/`restSupports`/… 引用的件） | 免费 | `danglingReference` |
| 5 | 顶层字段漂移（`parts`/`mechanisms`/`subassemblies` 之外任何键变了，例如 `meta` 里的校验开关） | 免费 | `drift` |
| 6 | 不得给原本没有 `allowFloat` 的零件伪造该字段 | 免费 | `forgedAllowFloat` |
| 7 | 状态指纹没出现过（去重） | 免费 | `duplicate` |
| 8 | 门禁评估预算还有余量 | 免费 | `budget` |
| 9 | **完整 `validate(VALIDATE_OPTS)` + `auditHingeCompatibility`**，与根基线按**逐件问题键**比较，两套审计都不得新增键 | 一次评估 | `newIssue` |

为什么把花钱的第 9 道放最后：前 8 道都不需要跑 `validate`，先过它们才不会把预算浪费在明显违规的候选上。

为什么「声明成员」与「悬空引用」值得单独两道：`validate` 对「机关围着已被挪走的位置转」和
「声明里引用的零件已经不存在」并不总是报得出来，但它们在语义上就是**新问题**——
这正是 AGENTS.md 里「假连通 / 假声明」那一类缺陷。铰链族（T2）挪动叶片时本来就会重算 `pivot/axis`，
所以这条门禁不会把铰链接入卡死（见 `test/general-planner.test.mjs` 的铰链集成用例）。

**不改阈值**：所有 `validate` 调用都传冻结的 `VALIDATE_OPTS`，且 `drift` 门禁禁止候选改动任何
与校验相关的顶层字段——想「降门槛」在结构上就不可能。

---

## 6. 锁定：三层 + 两个声明约束

| 层 | 来源 | 语义 |
|---|---|---|
| `manual` | 库 `lockedIds` / CLI `--lock` | 调用方证据件：不删、不换色、不移动。**任何开关都不能绕过**（`autoProtect: false` 也不） |
| `autoVisible` / `autoUncertain` | `detectVisibleParts` + `visibilityLocks` | `autoProtect: true`（默认）时并入锁；可见性无法证伪的件同样锁住 |
| `allowFloat` | 模型里已有的 `allowFloat` 声明 | 那是调用方声明的容差，计划不擅自改动它 |
| `structural`/`frozen`/`declared` | `resolveLocks` + 模型声明 | 只写进报告供人核对；`frozen`（侧装/SNOT/非整数落位/姿势链）在族模块内部本来就不许移动 |

- `policy.locks.reasons` 给每个锁定件一句中文理由（手工锁 / 可见件 / 不确定件 / allowFloat / 语义声明件），
  使用者不必再翻代码就知道「为什么它不动」。
- `declared`（`mechanisms[].parts/groups` 与 `subassemblies[].parts`）**不是硬锁**：
  允许计划挪动它们，但必须同时更新对应声明的 `pivot/axis`（第 5 节门禁 3）。
- 关闭自动保护只去掉 `autoVisible`/`autoUncertain` 这一层；`manual` 与 `allowFloat` 仍然生效。

---

## 7. 诚实报告契约

| `status` | 条件 | 报告里必须能看到 |
|---|---|---|
| `solved` | 最终状态两套审计的**条目**与**逐件键**都为 0 | `steps`、`result.errors/warnings = 0` |
| `partial` | 有步骤，但仍有剩余问题 | `result.remaining`、`notes` 里的 partial 说明 |
| `no-solution` | 零步骤且未解决 | `noSolution.reason` + `detail`、`search.familyDiagnostics`（`solved` 时 `noSolution` 为 `null`） |

`noSolution.reason` 枚举（**与 `detail` 同源**：两者都由 `noSolution.evidence.causes` 这一份原因清单推导）：

| 值 | 含义 | 证据（`noSolution.evidence`） |
|---|---|---|
| `already-clean` | 模型本来就没有结构/机构问题 | `faultTargets` 为空 |
| `search-disabled` | `beamWidth`/`maxDepth` 为 0：只做了根状态诊断，**不代表无解** | — |
| `budget-exhausted` | **门禁**评估预算用尽，仍有候选没跑完 `validate`（不等于「没有候选」） | `gateRejections.budget > 0` |
| `locks-block-all` | **故障目标件全部**落在策略锁里（手工锁 / 自动可见·不确定保护 / allowFloat 声明件），且接缝族可重铺的对也全因锁定被放弃 | `causes = [locks…, seam-locked…]`、`faultTargets.policyLocked` 覆盖全部目标件 |
| `locks-partial` | 有锁定，但还有既没锁、结构上也能动的目标件同样没出候选 | `faultTargets.movable.length > 0` |
| `frozen-structural` | 故障目标件按结构规则不可移动（侧装 / SNOT / 非整数落位 / 姿势链 / 声明成员） | `causes[].reasons`（`non-upright` 等逐项计数） |
| `geometry-incompatible` | 接缝族相邻件不是普通矩形包络（特殊接口 / 非满格），不参与重铺 | `causes[].count`、`familySignals.geometryRejectedPairs` |
| `semantics-incompatible` / `references-incompatible` | 接缝族语义不一致 / 被外部声明引用 | 同名字段 |
| `family-invalid` | 族内**已生成**候选，但全部被完整 `validate` 否决（新增错误/警告） | `familySignals.familyInvalid` |
| `family-no-improvement` | 族内候选没能减少目标问题（对通缝无改善） | `familySignals.familyNoImprovement` |
| `no-effective-candidate` | 候选只是亚 EPS（<1e-6 格）位移或仅改 `snap` 声明，按「无实质改动」拒绝 | `gateRejections.noChange` |
| `gate-rejected` | 候选会新增问题键、动到声明成员、造成悬空引用、顶层漂移或伪造 `allowFloat` | `causes[].breakdown` |
| `family-budget-exhausted` | 族内扫描被切分上限截断（每族每层 `max(4, candidatesPerFamily×4)`），预算内没扫完 | `familySignals.truncatedFamilies` |
| `mixed-causes` | 上面多类原因**并存**：`detail` 逐条列证据，`reason` 不强行归到任何一类 | `causes[]` 每条带 `code`/`count` |

判据（这几条是本模块的硬约束，`test/general-planner.test.mjs` 逐条钉住）：

1. **只有证据支持才声称「全部锁定」**：`locks-block-all` 要求故障目标件**全部**落在策略锁里
   （`faultTargets.policyLocked` 覆盖全部，`frozen`/`movable` 为空），且没有几何/校验/预算类原因。
   只要有可动件同样没出候选，就降级为 `locks-partial`。
2. **策略锁与结构不可移动分开写**：`frozen`（侧装/SNOT/姿势链/声明成员）不是「解锁就能解决」的，
   单列为一条原因，绝不混进「全部落在不可动集合」的一句话里。
3. **不把「没生成」和「生成了但被否决」混为一谈**：`family-invalid` 明确写「已生成 N 个、全部被
   完整 `validate` 否决」，而不是笼统说「没有候选」。
4. **不给出盲目解锁建议**：`detail` 只陈述证据与计数；不再出现「缩小锁定范围」这类建议。
5. `truncated: true` 只表示「搜索没穷尽」；族内截断用 `family-budget-exhausted`，
   门禁用 `budget-exhausted`，两者不再互相覆盖。
6. 族模块抛错写进 `search.familyErrors` + `notes`，绝不静默当成「零候选」。

`noSolution.evidence` 形状：

| 字段 | 含义 |
|---|---|
| `causes[]` | `{ code, count, ids?, reasons?, breakdown?, families? }`：每条原因的结构化证据 |
| `faultTargets` | `{ total, policyLocked[], frozen[], movable[] }`：故障目标件逐件归属 |
| `frozenReasons` | 结构不可动件的理由计数（`non-upright` / `snot` / `declared`…） |
| `familyStatuses` | 每族最后一次的 `status`（`no-safe-candidate` / `no-validated-candidate` / `repair-candidate`…） |
| `familySignals` | 族内分项计数：几何/语义/引用不兼容对数、`familyInvalid`、`familyNoImprovement`、`truncatedFamilies`、`seamLockRejections` |
| `gateRejections` | 门禁逐码计数（`noChange`/`locked`/`newIssue`/`declaredMember`…） |
| `seam` | 接缝族最后一次的 `{ throughSeams, generated, incompatibleExamples }`（有限节选） |
| `limits` | 本次使用的预算上限，便于判断「截断」结论 |

> 兼容性：`status`/`steps`/`result`/`retention`/`search` 字段不变；`noSolution.reason` 新增了
> 上表里的细分码，旧码 `budget-exhausted` 现在**只**代表门禁预算（族内截断改用
> `family-budget-exhausted`），`locks-block-all` 的语义收窄为「证据支持的全锁」。

---

## 8. 可复现性

同一份模型 + 同一组参数（不含 `elapsedMs`）→ 逐字相同的报告。保证来自：

1. 锁集合、声明表、候选池都按显式排序（`localeCompare` / 字段序），不依赖 `Map` 插入序；
2. beam 排序有指纹决胜项；
3. 步骤文本、字段顺序、颜色名查表都是纯函数；
4. 只有 `elapsedMs` 用挂钟，测试断言时剔除。

---

## 9. 边界与已知局限（诚实声明）

- **不生成新零件号**：`visible` 族只移动/删除；`seam` 族会新增重铺件（在原占地内），`hinge` 族会
  在已知互补齿型之间换件（`44301 ↔ 44302`）。超出这些的「重新设计」不在本模块范围。
- **族能力就是上限**：`plan-repair` 只能串起三族给得出的候选。族给不出候选时，计划就给不出步骤——
  报告会在 `search.familyDiagnostics` 里写明族的 `status`，而不是笼统说「无解」。
- **合并目录的接缝族只放行可证满格的普通件**：`catalog/parts-ldraw.json` 给普通砖/板补的数值
  `studs` 不再让整族失效（`studs === size[0]*size[1]` + 实算连接器铺满顶面 + 只有底孔 + 单实体盒），
  但非满格/非数值/仍带侧凸点·夹·杆·孔·实测缺格的件（如 `22885`、`47457`、`11211`）继续拒绝。
  详见 `docs/general-seam.md`。所以真实机甲上的通缝对（`22885`+`3022`）仍然不是可重铺对象。
- **族内预算按族切分**：每族每层拿到的族内评估上限是 `max(4, candidatesPerFamily×4)`，
  不是整份 `maxFamilyEvaluations`；单个族扫描被切短会置 `truncated: true`，报告 `notes` 会写明
  两个可调旋钮。
- **层间耦合有限**：beam 宽度把「先往后退一步再前进两步」的路线砍掉；深度上限砍掉更长的链路。
  这不是最优规划器，是**有界、可解释、可复现**的规划器。
- **不优化视觉**：本模块只管结构/机构合法性，不调用 `diff`，不做照片对账（那是 `brickkit diff` 的活）。
- **删除永远破坏性**：`allowRemove: true` 时计划可能删件；此时 `retention.rate < 1`，
  `notes` 与 `retention.removed` 都会写明。

---

## 10. 测试与只读评测

```bash
# 内核 + 集成（含 astra 只读评测）
node --test test/general-planner.test.mjs
# CLI 护栏（临时目录里跑，验证相对路径不写错地方）
node --test test/general-planner-cli.test.mjs
```

内核用例覆盖：两步修两处独立错误、重复状态去重、稳定重放、输入只读、锁定不可解、
只锁一件时 partial、自动保护开关不绕过手工锁、禁止默认删除、预算截断诚实报告、
接缝族（T1）与铰链族（T2）接入、**合并目录（LDraw 实测 studs）接缝族回归**、
`maxExternalExpansion` 0/1 的透传与记录、声明成员/悬空引用门禁、参数校验、astra 只读评测。
CLI 用例里有两处**真子进程**（`spawnSync node tools/plan-repair.mjs`）：一处让合并目录墙体
自己解出通缝（不删墙、保留手工锁），一处用 0/1 外扩档位区分「不开外扩」与「端点层增格」。

### 只读评测夹具（两件，均逐字未改）

| 夹具 | 件数 | 通缝 | 性质 |
|---|---|---|---|
| `test/fixtures/astra-mecha/raw/model.brick.json` | 96 | 8 | 仓库内只读夹具（原稿） |
| `out/astra-ab/c2/model.split.brick.json` | 113 | 4 | 历史产物，**只读**（本次不改一个字节，见 `retest.json` 的 `fileUnchanged=true`） |

```bash
# T1 单独的两档外扩
node tools/repair-seam.mjs <model> --max-external-expansion 0
node tools/repair-seam.mjs <model> --max-external-expansion 1
# T3 默认策略 + 关自动保护的两档外扩
node tools/plan-repair.mjs <model> --json
node tools/plan-repair.mjs <model> --no-auto-protect --max-external-expansion 0 --json
node tools/plan-repair.mjs <model> --no-auto-protect --max-external-expansion 1 --json
# 一次汇总（真子进程，写 out/orca-general/t3b/retest.json + retest.md）
node out/orca-general/t3b/retest.mjs
```

实测（2026-12，Node 22 / Windows；数字取自 `out/orca-general/t3b/retest.json`）：

**① 原稿 astra raw（96 件 / 8 通缝）**

| 方案 | 结果 | 评估次数 | 保留率 | 说明 |
|---|---|---|---|---|
| T1 exp=0 | 无候选（`no-safe-candidate`） | `evaluations=0`（generated 0） | — | 几何拒绝 2 对（`22885`+`3022`：SNOT 侧凸点件仍是特殊接口，保护未放宽） |
| T1 exp=1 | 无候选（`no-safe-candidate`） | `evaluations=7`（generated 7） | — | 端点外扩现在能枚举出 7 个候选，但全部 `invalid`（完整 `validate` 新增问题），不是「没找到」而是「都过不了门禁」 |
| T3 默认（自动保护 + 禁止删除） | `no-solution` / `locks-block-all`（`causes`: `locks×14` + `seam-locked×2`） | 门禁 0 / 族 4 | 100%（96→96） | 83 件可见 → 自动锁；**14 个故障目标件全部落在策略锁里**（`faultTargets.policyLocked=14`、`frozen=0`、`movable=0`），接缝族 2 对可重铺对也因锁定被放弃 —— 这是证据支持的全锁；剩余 5 error / 9 warning |
| T3 `--no-auto-protect` exp=0 | `no-solution` / `mixed-causes`（`frozen-structural×14` + `geometry-incompatible×2`） | 门禁 0 / 族 4 | 100% | 自动锁去掉后不再是「全锁」：14 个故障目标件按结构规则不可移动（`non-upright×14`，侧装 `up:"-x"`），另有 2 对通缝相邻件因 `22885` 特殊接口被几何拒绝 |
| T3 `--no-auto-protect` exp=1 | `no-solution` / `mixed-causes`（`frozen-structural×14` + `geometry-incompatible×2` + `family-invalid×7`） | 门禁 0 / 族 11 | 100% | 族评估 4→11：外扩真的扫了 7 个端点候选，但 7 个全部被完整 `validate` 否决（`family-invalid×7`，写明「已生成」而非「没生成」）；`truncated=false` |

**② C2 split（113 件 / 4 通缝，4 机关）**

| 方案 | 结果 | 评估次数 | 保留率 | 说明 |
|---|---|---|---|---|
| T1 exp=0 | 无候选（`no-safe-candidate`） | `evaluations=0`（generated 0） | — | 几何拒绝 2 对（同为 `22885`+`3022`） |
| T1 exp=1 | 无候选（`no-safe-candidate`） | `evaluations=3`（generated 3） | — | 3 个端点外扩候选全部 `invalid` |
| T3 默认 | `no-solution` / `mixed-causes`（`seam-locked×2` + `family-budget-exhausted×1`） | 门禁 0 / 族 16 | 100%（113→113） | 87 件可见 → 自动锁：接缝族 2 对可重铺对被锁定放弃（`seam-locked×2`），hinge 扫描同时被切分上限截断（所以不是「全锁」也不是单一预算）；剩余 0 error / 4 warning |
| T3 `--no-auto-protect` exp=0 | `no-solution` / `mixed-causes`（`geometry-incompatible×2` + `no-effective-change×1` + `family-budget-exhausted×1`） | 门禁 0 / 族 16 | 100% | 4 条通缝相邻对含 `22885`（几何拒绝）；hinge 唯一候选是把 `r89.at` 从 `14.5` 改成 `14.500000000000002` 的数值噪声 → 按 `no-effective-change` 拒；hinge 扫描被切分上限截断 |
| T3 `--no-auto-protect` exp=1 | `no-solution` / `mixed-causes`（`geometry-incompatible×2` + `family-invalid×3` + `no-effective-change×1` + `family-budget-exhausted×1`） | 门禁 0 / 族 19 | 100% | 族评估 16→19：外扩 3 次尝试全部被完整校验否决（`family-invalid×3`）；`truncated=true` 如实写明「hinge 扫描被切短」 |

**结论（诚实版）**

1. 默认策略在两件真机上都是 `no-solution`，原因不是搜索坏了，而且**报告现在逐条分项**：
   astra 默认是证据支持的**全锁**（14 个故障目标件全落在自动可见保护里，`faultTargets.movable=0`，
   另有 2 对通缝相邻件因锁定被放弃）；关掉自动保护后降级为 `mixed-causes`
   （`frozen-structural×14`：侧装 `up:"-x"` 按结构规则不可移动 + `geometry-incompatible×2`：
   `22885` 特殊接口件不参与重铺）。C2 split 默认是 `seam-locked×2 + family-budget-exhausted×1`，
   关自动保护后是 `geometry-incompatible×2 + no-effective-change×1 + family-budget-exhausted×1`。
   这些都不是「一个解锁开关就能解决」的单点问题，`detail` 也不再给盲解锁建议。
2. `maxExternalExpansion=1` 打开后，T1 与 T3 的**族评估次数都真的上升**（astra 4→11、C2 16→19），
   说明这个开关不是空转；但两件真机上的外扩候选全部被完整 `validate` 否决，所以结果仍是未解。
3. 唯一能在真机上看出「可解形状」的还是 `--allow-remove`（见下），而它是破坏性动作、需要人授权。
4. **诊断口径的回归**由 `test/general-planner.test.mjs` 钉住：纯锁定正例（`locks-block-all` 要求
   `policyLocked` 覆盖全部目标件、`frozen/movable` 为空）、混合反例（锁定 + 几何不兼容并存时必须给
   `mixed-causes` 并逐条列证据，不得写「全部落在不可动的集合上」）、部分锁定（还有可动件没出候选时
   降级为 `locks-partial`），以及 `detail` 里不允许出现「缩小锁定范围」这类盲目解锁建议。
5. 合并目录接缝族的回归由 `test/general-seam.test.mjs`（合并目录正例 + 非满格/特殊件反例 + 全目录核对）
   与 `test/general-planner.test.mjs`（合并目录接缝进入计划）覆盖——真机上它不生效是**内容**原因，不是目录原因。

**旧记录（保留，便于对照）**：`--no-auto-protect --allow-remove` 时 astra 给出 `partial` 2 步
（删 `r66`/`r67` 两件未声明的铰链叶片，错误条目 5→4→3、逐件问题键 16→14→12，保留率 96→94 = 97.9%，
`declaredMember` 拒绝 3 次证明机翼成员被挡住）。

---

## 11. 与 T1/T2/T4 的接口边界

本模块**只调用**下列导出，不复制它们的逻辑：

| 模块 | 用到的导出 | 约定 |
|---|---|---|
| `src/core/repair-visible.js` | `repairVisible`、`resolveLocks`、`LOCK_REASONS`、`diffParts`、`diagnoseFaults`、`issueKeysOf`、`newIssueKeys`、`VALIDATE_OPTS` | 族调用只传 `locked`/`allowRemove`/`limits`；问题键判定沿用同一份实现 |
| `src/core/repair/seam.js` | `proposeSeamRepairs` | 候选必须自带 `model` + `changes` + `reason`；本模块只做门禁与串接 |
| `src/core/repair/hinge.js` | `proposeHingeRepairs`、`auditHingeCompatibility` | 门禁要求它提交的 `pivot/axis` 声明级改动一并计入候选 |
| `src/core/repair/visibility.js` | `detectVisibleParts`、`visibilityLocks` | 只取 `visibleIds`/`uncertainIds`/`hiddenIds`/`counts`；投影参数经 `options.visibility` 透传 |

新增一族的成本：在 `PLAN_FAMILIES` 追加族名 → 在 `gatherPool` 里调用族函数并把候选规范成
`{ family, model, changes, reason }` → 在 `planner-steps.js` 的 `normalizeChanges` 里覆盖它的
`changes` 形状（若与前三族不同）。门禁与预算不需要改。
