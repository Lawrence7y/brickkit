# Phase 40C — 可重现纠错错误注入实验

## 目的

这是一个**合成实验**，不是真实场景收益评估。它在一个受控、可重现的装置里注入已知错位，然后驱动**真实 CLI** 纠错流程，比较三种模式：

- 单件：`suggest-corrections`
- 整组：`suggest-group-corrections`
- 联合：`suggest-joint-corrections`

并量化保护条件（显式锁定、用户事实锁、机构保护、字段冻结）对试换、建议与阻断的影响。

## 方法

1. **合成参考与错位副本**：用生产 `createBuilder` 生成三个几何合法装置（单件 / 整组 / 跨组件联合）。CLI 参数是夹具局部的标量 `studShift`（注入步数），**不是统一的 +z 位移**：单件每 +1 步的实测 `at` 增量为 `[-1,0,+1]` 格（x 与 z 同时错开，避免四方向照片镜像重复）；整组 / 联合每 +1 步为 `[0,0,+1]` 格（沿 stud 编号增加方向）。每个场景的 `injectedDisplacement` 直接由实际副本与参考逐件相减得到；`studShift=0` 即正确基线，位移向量恒为 `[0,0,0]`。错位副本与正确参考都通过 `validate(..., STRICT_OPTS)` 且零 error / 零 warning。
2. **照片与掩膜**：用文件内独立解析正交相机（前 / 右 / 后 / 左四方向）栅格化正确参考，生成 PNG 照片与前景掩膜，落盘到 OS 临时目录。不使用任何真实照片、私有样本或生产投影实现。
3. **真实 CLI**：每个场景调用实际 `cli/brickkit.mjs` 命令，读取真实 JSON 输出，不调用内存桩。
4. **对照**：每个模式包含“已知错位 + 无保护”正例、“正确基线”（注入量为 0）假阳性对照，以及保护负例。
5. **不变量**：每个场景检查 `applied === 0`、全局及嵌套 `identityAccepted === false`、无二进制缓冲、报告不泄漏临时路径、输入文件字节 SHA-256 前后不变、报告回显的模型摘要与输入文件一致。

## 文件

- `tools/bench-corrections.mjs`：实验实现与可执行入口；导出 `runExperiment()` / `buildFixture()` / `injectionDisplacement()` 供测试复用。
- `test/phase40-corrections.test.mjs`：指标、正例、保护负例、不变量与 CLI 输出验收。
- `docs/phase40-corrections.md`：本文档。

## 运行

```bash
node --check tools/bench-corrections.mjs
node tools/bench-corrections.mjs                 # stdout：机器可读 JSON 报告
node --test test/phase40-corrections.test.mjs
```

报告顶层声明：

```json
{
  "format": "brickkit-phase40-corrections-bench/1",
  "experiment": "synthetic-error-injection",
  "synthetic": true
}
```

## 指标定义

- `injectedDisplacement`：逐件实测位移（`baseline.at - truth.at` 与 snap stud 差）；`uniformAt` 为所有移动件的统一向量，`scalarStudShift` 为原始标量步数，`scalarSemantics` 说明该标量是夹具局部注入步数。`method.injection` 给出各夹具每步的实际向量。`studShift=0` 时全部为 `[0,0,0]`。
- `evaluated`：`stats.stages.physical.evaluated`，实际试换数。
- `feasible` / `improved`：物理可行试换数 / 视觉证据判为 improved 的比对数。
- `reviewCandidates`：`decisions[].status === 'review-candidate'` 数量。
- `abstentions`：按 CLI 实际 `decision.status` 口径统计的**弃权或阻断决策总数**；包括未推荐的并列证据（tie-abstention：`ambiguous` / `inconclusive` / `no-candidate` / `insufficient-evidence`）与保护阻断（protection-blocked：`locked` / `blocked` / `insufficient`）。`decisionClasses` 给出 `keep` / `recommended` / `tie-abstention` / `protection-blocked` 分类计数，`decisionClassStatuses` 给出每类对应的实际 status，`abstentionReasons` 与 `protectionBlockReasons` 分别给出可读原因。`keep`（未改动）与 `review-candidate`（已推荐）**不计入** abstentions。
- `blockers`：来自 `groups[].blockers` / `seeds[].blockers` 的结构化阻断（含 `code` / `scope` / `owner`）。
- `exactPositionAndConnectionRecovered`：从实际输出中的 trial changes 检查是否精确恢复注入前的位置与连接端点；来源分为 `review-candidate`、`competing-evidence`、`feasible-improved-evidence`。
- `falsePositive`：正确基线场景中是否出现复核候选或 improved 比对。
- `protectionImpact`：配对比较同一装置“无保护”与“受保护”的 `evaluated` / `feasible` / `reviewCandidates` 差值及阻断原因。

## 实测关键结果（本机一次完整运行）

| 模式 | 标量步数 | 实测位移向量（每件） | 正确基线位移 |
| --- | ---: | --- | --- |
| 单件 | 1 | `target [-1,0,+1]` | `[0,0,0]` |
| 整组 | 1 | `t1/t2 [0,0,+1]` | `[0,0,0]` |
| 联合 | 1 | `legL/legR/span/tip [0,0,+1]` | `[0,0,0]` |

原始报告把注入统一写作 `one stud along +z`，这只对整组/联合成立；单件实际是 x/z 双轴错位。现在上述向量直接来自每个副本与参考的逐件坐标差，标量步数仅作为夹具局部注入参数保留。

三次模式的无保护正例都从真实 CLI 输出中找到了精确恢复位置与连接的试换：

| 模式 | 已登记视角 | 试换数 | 可行 | improved | 复核候选 | 弃权 | 恢复来源 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 单件 | 3 | 20 | 20 | 2 | 0 | 1（ambiguous） | competing-evidence |
| 整组 | 4 | 24 | 19 | 1 | 1 | 0 | review-candidate |
| 联合 | 4 | 24 | 24 | 1 | 1 | 0 | review-candidate |

单件在默认等价件并列下诚实弃权：正确位姿进入最优并列证据（`competing-evidence`），但不被提升为复核候选；整组与联合给出唯一复核候选。

正确基线（注入量 0）三模式均 `improved = 0`、`reviewCandidates = 0`，没有假阳性。

保护条件对联合模式的量化影响（相对无保护的 24 次试换 / 1 个复核候选）：

| 保护 | 试换数 | 复核候选 | 决策 status | 分类 | abstentions | 阻断/原因 |
| --- | ---: | ---: | --- | --- | ---: | --- |
| 显式锁定 | 0 | 0 | locked | protection-blocked | 1 | `lock-explicit` |
| 用户事实锁 | 0 | 0 | locked | protection-blocked | 1 | `lock-explicit`, `lock-facts` |
| 机构保护 | 0 | 0 | locked | protection-blocked | 1 | `mechanism`, `mechanism-intersection` |
| 字段冻结（冻结 base.connection） | 0 | 0 | insufficient | protection-blocked | 1 | `field-all-candidates-blocked`；fieldAudit examined=682, blocked=682 |

单件与整组的显式锁定同样把试换数降为 0，并分别记录 `target.locked` / `groups[].locked` 与 `locked` 决策，abstentions 同样为 1、归入 protection-blocked。正确基线的 `keep` 与整组/联合的 `review-candidate` 均为 0 弃权；单件的 `ambiguous` 为 1 弃权、归入 tie-abstention。

所有 12 个场景均满足：`applied=0`、`identityAccepted=false`、输入摘要前后一致、无临时绝对路径泄漏。

## 限制

- 合成装置与解析掩膜不是真实拍摄；数据只能说明“在该受控注入下”的可复现行为，**不构成真实场景收益声明**。
- 只检测注入真值的位置与连接端点；零件身份是否唯一由默认预算下的证据决定，不作真实性主张。
- 单件装置因目录等价件在最优证据中并列而弃权；这是保守行为，不是“无法纠错”的结论。
- 保护条件的阻断来自 CLI 实际输出；字段冻结场景的 `fieldAudit` 计数反映该合成装置的候选规模，不应外推到真实照片。

## 与既有测试的关系

本实验只新增上述三个文件，不改生产算法、真实模型、锁、旧测试、`out/`、正式数据或依赖。它复用 phase36–39 的独立解析栅格化思路与真实 CLI 驱动方式，并复用生产 builder 生成合成装置。
