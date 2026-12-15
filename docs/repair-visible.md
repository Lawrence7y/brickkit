# `repair-visible`：可见特征保护下的最小改动修复候选

> 一句话：**给定一份模型和（可选的）锁定证据零件，找出局部结构故障（悬空 / 扣合偏差 / 碰撞），
> 给出经完整物理审计、按「错误数 → 改动件数」排序的**有限**候选；锁定件一律不许删、不许换色、不许挪；
> 一个都过不了门禁就明确报无解。默认只读，只有显式 `--out` 才写一份新模型。**

| 入口 | 位置 |
|---|---|
| 内核（纯函数、零 I/O） | `src/core/repair-visible.js` |
| 命令行 / 文件读写护栏 | `tools/repair-visible.mjs` |
| 回归测试 | `test/astra-repair-visible.test.mjs` |

---

## 1. 它解决什么问题（以及它不解决什么）

模型 `validate` 通过不等于「装得上」。反过来，`validate` 报错时，人面对的往往是一句
「3 个零件没有连到底座」——**定位到了吗？** 定位到了；**下一步改哪一件、往哪挪？** 没有。

本工具补的就是这一步：把整模的报错变成**逐处的局部故障**，再把每处故障变成**少数几个能落地的单步改动**，
每个改动都真跑一遍完整 `validate`，并按「剩余错误数 → 改动件数」排序。

**它不负责**（这些是既有模块的职责，本工具只调用、不重写）：

| 能力 | 既有实现 | 本工具怎么用 |
|---|---|---|
| 物理判据（零穿模 / 悬空 / 凸点扣底孔 / 接缝·通缝·悬臂·凸点侵入 / 机构扫掠） | `src/core/core.js` 的 `validate` | 唯一验收口径，`seamAudit + motionAudit` 全开 |
| 落位坐标（凸点序号 × 底孔序号 → 精确 `at/up/rot/snot`） | `snapPart`（内部再用 `partsConnected` 反向复核） | 只枚举「试哪一对连接器」，坐标一律由它算 |
| 扣合判据 | `partsConnected` + `partConnectors` | 诊断 `mating` 故障、判定修复后是否真的扣上 |
| 单步模型改动 | `src/core/model-edit.js` 的 `editModel`（与 `brickkit edit` 同一入口） | 单步候选的模型改动全走它，字段写法不会漂移 |
| 「候选不得新增问题」的多重集判据 | `src/core/convert/choices/local-search.js` 的 `warningKeys` + `noNewWarnings` | 门禁结论直接用 `noNewWarnings`，明细用 `newIssueKeys` |
| 模型身份指纹 | `src/core/diff-provenance.js` 的 `modelFingerprint` | 输入 / 每个候选 / 产物三处同一套 `stable-json-v1` 哈希 |

它**不**做的：改件号、改颜色、改步序、合并/拆分零件、重排步序、改机构参数、跨件联合优化。
理由很直接：**件号、颜色、步序是照片里看得见的特征**，改它们等于伪造证据——所以既不在候选家族里，
也被锁定件规则硬性禁止（第 6 节）。

---

## 2. 用法

```bash
# 只读诊断：不写任何文件，报告打到 stdout
node tools/repair-visible.mjs examples/cottage.brick.json --pretty

# 锁定证据件（照片里已确认的那几件）：不得删除 / 换色 / 移动
node tools/repair-visible.mjs m.brick.json --lock p12,p31 --pretty
node tools/repair-visible.mjs m.brick.json --lock-file locks.json --pretty

# 写一份新模型（唯一会落盘的开关）；同路径一律拒绝
node tools/repair-visible.mjs m.brick.json --out out/m.repaired.brick.json

# 只许移动、不许删件（比如每一件都在照片里见过）
node tools/repair-visible.mjs m.brick.json --no-remove --pretty

# 报告也落盘
node tools/repair-visible.mjs m.brick.json --report out/repair.json
```

### 参数

| 参数 | 说明 |
|---|---|
| `<model.brick.json>` | 必填，输入模型（不改写） |
| `--lock <id,id,...>` | 锁定证据零件 ID，可重复给多次 |
| `--lock-file <path>` | JSON：`["p1","p2"]` 或 `{ "locked": [...] }`（也接受 `ids` / `parts` / `evidence` 键） |
| `--out <path>` | 把**排序第一**的候选写成新模型；默认不写任何文件 |
| `--force` | 允许 `--out` / `--report` 覆盖一个已存在的、**且不是输入模型**的文件 |
| `--report <path>` | 报告 JSON 落盘（不得指向输入模型，也不得与 `--out` 同路径） |
| `--no-remove` | 只允许 `snap` 家族；删除（含整簇删除）一律不生成 |
| `--max-candidates <n>` | 保留几个候选（默认 8） |
| `--per-fault <n>` | 单处故障最多接收几个候选（默认 6，碰撞对按目标件均分） |
| `--max-evaluations <n>` | 全流程最多真跑几次 `validate`（默认 32） |
| `--reach <n>` | 父件预筛半径，格（默认 4 ≈ 1.6 砖高） |
| `--include-models` | 报告里带每个候选的完整模型（体积大，默认剥离） |
| `--pretty` | 美化输出 |
| `--help` | 用法 |

### 退出码

| 码 | 含义 |
|---|---|
| `0` | 至少有一个候选通过全部门禁（给了 `--out` 时表示已写盘） |
| `1` | 无解：`status="no-solution"`，`noSolution` 给出逐故障原因，**不写盘** |
| `2` | 用法/输入/输出路径问题（含「拒绝覆盖输入模型」） |

stdout 只有 JSON 报告；人类可读的一行摘要走 stderr。

### 目录与 `brickkit validate` 同源（基线不漂移）

同一个模型在 `brickkit validate` 与本工具里必须得到**同一套** errors/warnings，否则「修」就成了
在另一套标准下打折。所以：

- 目录来源与 `cli/brickkit.mjs` 的 `cat` 逐字段同源：`catalog/parts.json` + `catalog/parts-ldraw.json`
  经 `mergeCatalogParts` 合并，颜色表取 `catalog/colors.json`；
- `meta.minifigCavityCalibration: true` 的模型会像 CLI 一样先跑 `applyMinifigCavityCalibration`
  （人仔空腔标定会改变目录里几个件的盒定义）。判据用 `catalogForModel()`（工具层，可单测）。
- 已知差异：CLI 还有一个历史分支——`meta.generator === 'scripts/gen-60239-manual-v3.mjs'`
  也会触发标定。本工具只认**数据开关** `minifigCavityCalibration`（不按生成器名猜）。
  当前仓库里带该生成器的模型都已同时写了数据开关，两者结论一致；若遇到只有名字的旧模型，
  请自己补上那个字段再跑。

---

## 3. 三类故障

| code | 来源 | `parts` | 为什么要单独列它 |
|---|---|---|---|
| `floating` | `validate` 的 `floating` error，**按零件拆条** | `[id]` | 整模报错是聚合的（一条错误带 N 件）；拆成逐件才能定位「改哪一件」 |
| `collision` | `validate` 的 `overlap` error | `[a, b]` | 穿模是「一对」的问题，两件都可能该挪 |
| `mating` | 声明的 `snap.on` / `mount` 与实际连接器配对不一致 | `[child]` | **validate 没有这一条**：落在 `y=0` 的零件凭地面就「站得住」，于是「`snap.on` 写的那颗凸点根本没扣上」可以一路绿灯 |

`mating` 的判据刻意保守：只有 `partsConnected(child, parent)` 为假才算偏差。两件之间只要在任何位置存在
任何一对真实配对的连接器，就不报——**不去猜「它应该扣在第几号凸点」**。

故障排序：`floating` → `collision` → `mating`，同类按零件 id 自然序；超过 `maxFaults` 时 `truncated: true`。

---

## 4. 候选与报告

### 候选家族（都会 `destructive` 标注）

| kind | 做法 | `changeCount` | `destructive` |
|---|---|---|---|
| `snap` | 用 `snapPart` 把目标件扣到另一件的某颗凸点（或反凸点下方，`under: true`）；**只做同向扣合**（竖直堆叠 / 竖直倒挂） | 1 | `false` |
| `remove` | 删掉目标件 | 1 | `true` |
| `remove-cluster` | 把「抱团悬空」的整簇一起删 | 簇大小 | `true` |

`remove` 只在**孤立散件**上生成：悬空簇（≥2 件彼此扣合、整体浮着）一律只给 `remove-cluster`——
否则「把 4 件悬空删掉 1 件、剩 3 件还悬着」会被报告说成一次「修复」，那是假话。
簇超过 `maxClusterRemove`（默认 3）时明确报 `cluster-too-large`，不偷偷删一个子集。

### 排序（`chosen` = 第一条）

```
剩余错误数 → 改动件数 → 剩余警告数 → 候选种类（snap 先于 remove） → 是否声明落位 → 位移 → 故障序号 → 指纹
```

前两项就是「按错误与变更数排序」；后面是同等条件下的倾向：警告更少 → 更不具破坏性 →
更贴近模型自己记录的装配关系 → 挪得更少 → 确定性。

### 报告字段（`format: "brickkit-repair-visible"`, `version: "1.0"`）

```jsonc
{
  "tool": "brickkit repair-visible",
  "format": "brickkit-repair-visible",
  "version": "1.0",
  "status": "repair-candidate" | "no-solution" | "invalid-input",
  "ok": true,
  "input": { "fingerprint": { "algorithm": "stable-json-v1", "hash": "…", "partsDigest": "…", "summary": {…} },
             "parts": 2, "steps": 2, "name": "…", "path": "…", "bytes": 527, "sha256": "…" },
  "policy": { "validate": { "seamAudit": true, "motionAudit": true }, "allowRemove": true,
              "limits": { … }, "families": ["snap","remove","remove-cluster"] },
  "locks": { "evidence": ["p12"], "structural": [...], "frozen": [...], "total": 3,
             "reasonLabels": { "p12": "用户给定的锁定证据件（照片里可见、已确认）", "p13": "被其它零件用 snap.on 指着当父件的锚点（只能删、不能挪）" } },
  "faults": [ { "id": "fault-001", "code": "floating", "parts": ["p2"], "detail": { "from": "validate:floating" } } ],
  "baseline": { "ok": false, "errors": 1, "warnings": 1, "codes": { "errors": {"floating":1}, "warnings": {"scattered-parts":1} } },
  "parts": [ { "id": "p2", "part": "3004", "color": 4, "at": [1,4,0], "rot": 0, "up": "+y", "snot": 0, "step": 1, "snap": null } ],
  "candidates": [ {
    "id": "cand-001", "kind": "snap", "faultId": "fault-001", "faultCode": "floating",
    "parts": ["p2"], "under": false, "declared": false,
    "changes": [ { "id": "p2", "op": "edit",
                   "from": { "at": [1,4,0], … }, "to": { "at": [1,3,0], "snap": { "on": "p1", "stud": 2, "receptor": 0 }, … } } ],
    "changeCount": 1, "displacement": 0.4, "destructive": false,
    "remaining": { "errors": 0, "warnings": 0, "floating": 0, "overlap": 0 },
    "added": { "errors": [], "warnings": [] },       // 恒为空：候选自证「没新增问题」
    "resolved": { "errors": 1, "warnings": 1 },
    "fingerprint": { "algorithm": "stable-json-v1", "hash": "…", … },
    "shapeKey": "[[\"p1\",\"3001\",4,[0,0,0],0,\"+y\",0,1], …]"   // 去重用几何形状键（不含 snap 出处）
  } ],
  "rejected": [ { "faultId": "fault-001", "kind": "remove", "ops": [{ "op": "remove", "id": "p3" }],
                  "reason": "new-error", "detail": ["[\"floating\",[[\"p4\",1]]]"] } ],
  "chosen": "cand-001" | null,
  "noSolution": null | { "reason": "no-fault" | "no-candidate" | "invalid-input",
                         "detail": "…", "truncated": false,
                         "perFault": [ { "faultId": "fault-001", "code": "floating", "parts": ["p2"],
                                         "accepted": 0, "rejected": { "locked": 2 } } ] },
  "stats": { "parts": 2, "faults": 1, "faultCount": 1, "evaluations": 6, "accepted": 1,
             "rejected": 20, "rejectedListed": 9, "truncated": false, "budgetExhausted": false },
  "write": { "requested": true, "written": true, "path": "…", "sha256": "…", "bytes": …, "parts": 2,
             "candidate": "cand-001", "validated": { "errors": 0, "warnings": 0 } }
}
```

`rejected` 是**明细**（同一个 `故障|种类|原因` 最多留 3 条样例），`stats.rejected` 是**全量计数**，
`stats.rejectedListed` 是实际列出的条数——一个故障件的候选动辄十几条同因拒绝，全留会把报告淹掉，
只留计数又会让人怀疑「真的试过了吗」，所以两者都给。

`rejected[].reason` 的取值（逐条都能在报告里看到，绝不静默丢候选）：

| reason | 含义 |
|---|---|
| `new-error` / `new-warning` | 改动引入了基线没有的 error / warning（`detail` 给出新增键，格式 `["<code>",[["<零件>",<步>]]]`） |
| `locked` | 会删/挪/换色一个锁定件或冻结件（`detail` 给出 id 与原因） |
| `undeclared-change` | 改动集合超出了声明的 ops（理论上不该出现，是护栏） |
| `fault-remains` | 改完目标故障还在 |
| `no-change` / `empty-model` | 空跳；或会把模型删空 |
| `no-placement` | 附近没有任何可扣的凸点/反凸点 |
| `placement-skipped` | 有父件被跳过：`detail.counts` 里是 `parent-budget` / `parent-def-missing` / `parent-geometry-error` / `parent-connector-error` / `target-missing` / `target-def-missing` / `target-geometry-error` 的计数与样例 |
| `remove-disabled` / `cluster-too-large` | 被 `--no-remove` 或簇上限挡住 |
| `edit-rejected` / `empty-ops` / `unsupported-multi-op` | `editModel` 拒绝该改动（非法字段等，属护栏而非正常路径） |

---

## 5. 候选成立的四道门禁（按顺序，任一不过即拒绝）

1. **只改了声明的那几件**：`diffParts` 求出的改动集合必须被 ops 逐项覆盖；`id` 集合只减不增
   （不新增件、不改号、不改色、不改步序）。
2. **锁定件零改动**：见第 6 节。
3. **不新增 error / warning**：用与基线**同一份** `validate`（同一组开关）做多重集比较。
   判据本体是 `noNewWarnings`（Phase 18 局部搜索的既有实现），键格式是 `warningKeys`，
   但每条问题会**先按零件拆开**——`floating`、`scattered-parts`、`step-order` 这类
   「一条问题带 N 个零件」的 code 如果不拆，「悬空从 3 件修到 2 件」就会被当成新增错误。
   拆开之后：改善放行，**新卷进来的零件**照样是一个新键（例如删掉支撑件让 p4 悬空 →
   `floating|p4` 是基线没有的，必须拒）。
4. **目标故障确实解除**：悬空件不再出现在 `floating` 里、碰撞对不再 `overlap`、
   `snap.on` 父子真实 `partsConnected`（或该件已被删除）。

> 为什么不用 `editModel({ rejectOnNewError: true })` 当门禁：它按「文案 + 零件集合」判新增，
> 悬空从 3 件变 2 件会被它当成新增错误而**误杀**。所以单步改动仍然走 `editModel`（拿到同一条
> 编辑路径），但门禁由本模块按上面的键比较判定。

---

## 6. 「可见特征保护」：三档锁定

| 档位 | 谁进来 | 允许删除？ | 允许移动？ | 允许换色/换号？ |
|---|---|---|---|---|
| `evidence` | 调用方显式给的 `--lock` / `--lock-file` 零件 ID | ❌ | ❌ | ❌ |
| `structural` | 机构 `mechanisms[].parts`、`restSupports`、`groundSupports`、`illegalLinks`、`assemblyAccess`、子组件锚点 | ❌ | ❌ | ❌ |
| `frozen` | 被别的零件用 `snap.on` / `mount` 指着当父件的锚点；SNOT、倒挂（`up != +y`）、小数落位、姿势件、`allowFloat`、`offGrid`/轮件/门 | ✅ | ❌ | ❌（本工具从不改色/改号） |

理由：

- **`evidence`** 是用户给的「照片里确认为这一件」的凭据。删了它、挪了它、换了颜色，
  就等于把照片证据改掉——这正是「可见特征保护」要拦的事。
- **`structural`** 是模型自己声明的语义身份（机构动件、搁置承重、装配路径……）。只挪一件会让
  声明与现实脱节，而 `validate` 未必当场报错（例如机构扫掠只在 `motionAudit` 下才算）。
- **`frozen`** 是「能删但不能挪」：本工具的移动家族只有「扣到某颗凸点/反凸点上」一种，
  它假设零件是竖直的（或可随凸点朝向整体转 90°）。对 SNOT / 姿势件 / 小数落位件强行移动会把
  SNOT 层级、姿势链、门铰链一起改坏；而删掉它们不改任何其它件的坐标，所以仍允许
  （若因此新增问题，第 5 节的第 3 道门禁会否决）。

`snap.on` / `mount` 的**父件**被冻结，是因为本工具一次只动一件：父件挪了、子件不跟着挪，
子件的 `snap.on` 就变成过期的谎话，而 `validate` 未必能发现（子件可能凭地面站着）。
真要挪整个子组件，那属于模块级编辑，不在本工具范围。

与 `local-search.protectedIds` 的关系：那张表更严（任何未登记的实例字段、任何 module 归属都锁），
因为它的候选会**新增**零件、必须保护所有既有语义；本工具不新增零件、只移动/删除，
照搬那张表会让模块化模型一件都动不了。这里显式只锁「真的会连带坏掉」的件。

---

## 7. 写盘的三条硬保证

`--out` 是唯一会落盘的开关，落盘前做三件事：

1. **拒绝覆盖源文件**：`--out` / `--report` 与输入模型同路径（含 `realpath` 同文件）一律拒绝并退出 2；
   目标已存在且不是输入模型时还必须 `--force`。父目录不存在也直接拒绝（不偷偷 mkdir）。
2. **保留原件身份**：产物只做「某件被移动」或「某件消失」，`id` / `part` / `color` / `step`
   一律原样；报告里的 `changes[]` 逐件给出 `from` / `to` 落位。
3. **写出再自检**：把**要写出的文本**重新 `JSON.parse` 再跑一次完整 `validate`，错误/警告数与
   候选报告不一致就**拒写**（防止 JSON 往返丢掉 `undefined` 字段后含义漂移）。
   自检结果在 `write.validated` 里。

无解时 `--out` 不会创建任何文件（`write.refused` 写明原因）。

还有一个容易被忽略的约定：**只要 `--report` 路径本身合法，拒绝时报告照写**——
退出码只会告诉你是哪一类护栏拦住的，而「到底是路径撞了、无解了、还是自检没过」必须留在报告里。
报告文件与 stdout 的字段完全一致（缩进取决于 `--pretty`）。

---

## 8. 可复现性

- 纯同步、无随机、**无时间戳**、无全局可变状态；同一输入两次运行的报告**逐字节相同**，
  产物也逐字节相同（`test/astra-repair-visible.test.mjs` 有对应断言）。
- 候选编号在排序定案后统一生成（`cand-001` 就是首选），不会出现「6 条候选却编号到 cand-017」。
- 身份可复算：`input.sha256`（文件字节）、`input.fingerprint`（`stable-json-v1`）、
  每个候选的 `fingerprint`、产物 `write.sha256`。

---

## 9. 边界与已知局限（诚实声明）

- **物理可行 ≠ 设计正确**。`snap` 可能把一件挪到语义上不对的位置（把本该在机翼上的件搭到机身上）。
  本工具只保证「这样装得起来、且没引入 validate 能看见的新问题」。人工复核口径：
  看 `changes[].to.at` 是否落在你预期的位置，按第 4 节排序逐条过。
- **不处理装配顺序**。`step-order`（某一步还没支撑）不在故障列表里；挪动零件不会改 `step`，
  所以本工具不会引入也不会修复步序问题。
- **一次只改一处**（一次移动、或一次整簇删除）。需要「挪 A 再挪 B」的多步修复请连续调用：
  把上一轮的 `--out` 产物作为下一轮输入。
- **移动家族只认连接器扣合**。面贴面（无连接器）的支撑不会被当成可行落位——那是 `validate`
  的 `floating` 口径决定的，本工具不另立标准。
- **移动家族只做同向扣合**。目标件当前的 `up` 必须与目标凸点朝向一致（竖直堆叠 / 竖直倒挂）。
  把一件 upright 件改扣到**侧凸点**上等于给它换朝向（SNOT 化），那是结构重做而不是单步最小改动，
  所以不生成这类候选；SNOT/倒挂件本身也在 `frozen` 里（不可移动）。
- **预算硬上限**（`DEFAULT_LIMITS`）：单次评估 = `editModel` 前后两次整模 `validate`。
  实测（Windows / Node 22）：75 件的灯笼约 40ms/次，87 件的机甲（带机构扫掠）约 400～800ms/次；
  默认 `maxEvaluations: 32` 对应「1.4 秒 ~ 20 秒+」，取决于模型复杂度。
  触顶时 `stats.truncated` / `stats.budgetExhausted` 为真，`noSolution.truncated` 同样透出——
  **`truncated` 为真时「没找到候选」不等于「没有候选」**，需要更多就显式 `--max-evaluations`。
- **锁定的保守性**：机构件（`mechanisms[].parts`）在很多机甲模型里占一半以上，这些件不会被移动，
  只能给「删除」候选；这不是 bug，是「不擅自改动可开合机构」的代价。需要动它们请先改机构声明。
- **不读照片**。照片可见性、颜色证据、轮廓对账属于 `brickkit diff` / `observations` 的职责；
  本工具只消费它们可能给出的零件 ID（`--lock`）。把 diff 的 `excessParts` / `colorMismatchParts`
  过滤成 ID 列表喂给 `--lock`，就能保证「照片里看得见的那几件」不会被修掉。

---

## 10. 三个样例（与测试用例一一对应）

测试：`node --test test/astra-repair-visible.test.mjs`（23 条用例，Windows 实测 ~5 s）。

| 样例 | 模型 | 期望 |
|---|---|---|
| **可重复成功** | `3001` 砖 @`[0,0,0]` + `3004` 砖 @`[1,4,0]`（悬在底座上方 1 片） | `floating` 1 处；首选 `snap` 把 p2 移到 `[1,3,0]`（位移 0.4 格 = 1 片）；剩余 0 错误 0 警告；连跑两次报告与产物逐字节相同；产物 `validate` 干净、`id/part/color/step` 原样 |
| **无解** | 同上但 p2 在 `[40,4,0]`（超出 `reach`），且 `--no-remove` | `status="no-solution"`，`noSolution.reason="no-candidate"`，逐故障原因 `no-placement` + `remove-disabled`；退出码 1；**不创建任何文件** |
| **保护** | 同「可重复成功」，但 `--lock p2` | 所有候选被 `locked` 拒绝（移动与删除各一条记录），`noSolution.reason="no-candidate"`；退出码 1；`report.parts` 证明锁定件仍在原位 `[1,4,0]` |

另外还钉住了：`mating` 诊断与声明落位优先；「删掉唯一支撑件让上面那件悬空」被 `new-error` 拒绝；
悬空簇不许只删一件；`--out` 指向输入模型 / 已存在文件 / 父目录缺失的三种拒绝；`--report` 与
`--out` 同路径拒绝；CLI 子进程退出码与 stdout JSON；内核不改入参模型。
