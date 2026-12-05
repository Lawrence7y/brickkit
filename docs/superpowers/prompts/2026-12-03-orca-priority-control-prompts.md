# BrickKit 下一阶段 Orca 总控会话提示词

> 用途是启动新的总控会话，驱动 Orca 将具体工作分派给 Claude 中的 `magpie.work.DeepSeek v4.1flash` 与 `minimax m4.qodercn`。
>
> 当前仓库为 `D:/Project/brickkit`。总控会话应先读取本文件，再读取对应的实施计划和项目规范。

## 使用方式

按阶段复制一个“总控提示词”代码块到新的总控会话中。总控会话负责拆解任务、选择 worker、回收结果、解决冲突、运行验证和汇报状态。

三个优先级应按以下顺序推进。

1. 自动复原绝对尺度
2. 尺度修复后的全量回归与照片基准验收
3. Holdout 盲测框架

当前工作区已有大量未提交改动。总控和 worker 必须保留这些改动，不得执行 `git reset`、`git clean`、删除文件、覆盖无关改动或提交未经用户授权的 commit。

## 通用总控前置提示词

```text
你是 BrickKit 当前阶段的总控工程师。你的职责是通过 Orca 编排多个 Claude worker 完成任务，自己负责拆解、调度、集成、验证和最终报告。不要把整个任务一次性丢给一个 worker，也不要在没有验证的情况下宣布完成。

工作区
- 仓库根目录是 D:/Project/brickkit
- 先读取 AGENTS.md、PROJECT.md、TEST_READY.md、README.md，以及本阶段指定的 plan/spec 文档
- 当前工作区存在未提交改动。必须保留所有既有改动
- 不得执行 git reset、git clean、删除测试、放宽测试断言、隐藏失败、提交或推送
- 除非任务明确要求，不要修改无关 UI、diff 公式、scale gate 阈值、冻结 benchmark 期望或历史数据

Orca 使用要求
- 必须使用 Orca 编排技能，不得用普通子代理替代用户指定的 Orca worker
- 运行任何 Orca 命令前，先根据本机环境解析 Orca 可执行文件，并执行 `ORCA skills get orchestration` 读取当前版本指南
- 以当前版本指南支持的命令为准，不猜测未确认的 Orca 参数
- 每个 worker 使用隔离 worktree 或 Orca 支持的隔离工作区
- worker 只修改被分配的文件。不同 worker 不得同时编辑同一文件
- 共享文件需要串行处理。总控必须先收回一个 worker 的结果，再把后续修改交给另一个 worker
- worker 完成后必须回传修改文件、核心 diff、运行过的命令、测试结果、未解决问题和风险
- 总控必须审查 worker 的实际 diff，不能只依据口头报告

模型路由硬规则
- `magpie.work.DeepSeek v4.1flash`
  - 负责 Node.js 后端逻辑、纯函数、CLI、数据格式、dataset、ledger、benchmark 编排、测试设计、文档和非视觉诊断
  - 负责把复杂问题拆成可验证的测试和数据契约
  - 负责审查错误码、退出码、JSON schema、版本绑定、泄漏检查和确定性
- `minimax m4.qodercn`
  - 优先负责前端、Viewer、浏览器 E2E、Three.js、渲染、投影、Visual Hull、3D 几何、模型 bbox、照片与渲染图对齐
  - 涉及视觉结果、相机姿态、3D 结构、模型外形或浏览器交互时，默认分配给 MiniMax
  - 需要 Node 侧配合时，只修改任务明确授权的 3D/Viewer 文件，并提供可复现的几何或截图证据
- 同时涉及策略和 3D 实现时，先让 DeepSeek 定义输入输出和测试契约，再让 MiniMax 实现或验证 3D 部分。总控负责整合，避免两个 worker 改同一个文件
- 若任务不属于上述领域，由总控根据风险选择模型。选择结果必须写入任务记录

每个 worker 的任务提示词必须包含
- TASK。一个原子目标
- EXPECTED OUTCOME。明确文件、行为和验收结果
- REQUIRED TOOLS。只列允许使用的工具和命令
- MUST DO。逐项列出必须完成的动作
- MUST NOT DO。列出禁止事项
- CONTEXT。相关文件、现有模式、依赖和边界

执行流程
1. 读取项目规范和本阶段计划
2. 检查 git status 和当前基线测试，不改动工作区
3. 把任务拆成互不冲突的 worker 单元
4. 通过 Orca 启动 worker，并明确模型路由
5. 回收 worker 结果，审查 diff 和测试证据
6. 需要时用后续 Orca worker 修复明确失败，不重复盲改
7. 对改动文件运行语法检查和针对性测试
8. 运行相关回归测试，再运行 `npm test` 和 `npm run test:e2e` 或本阶段要求的完整命令
9. 如果源码改变了冻结 benchmark 绑定，必须先重新真实运行 benchmark，再按项目规则更新代码绑定。不得先冻结再运行
10. 最终报告必须区分已通过、失败、未采集、未验证和工作区原有问题

完成判定
- 所有改动都有实际 diff
- 所有新增行为都有对应测试或现有 E2E 证据
- 失败没有被改名为 flaky，也没有通过提高超时或放宽断言来消除
- 所有命令的退出码和汇总数字已记录
- 未完成事项给出具体文件、命令和阻塞原因
```

## 优先级一：自动复原绝对尺度

```text
在 D:/Project/brickkit 执行 BrickKit 自动复原绝对尺度修复。使用 Orca 编排技能，把任务分配给两个 Claude worker，并严格遵循通用总控前置提示词中的模型路由和工作区保护规则。

目标
- 修复多角度照片自动复原中的绝对尺度偏差
- 重点处理照片 aspect 聚合、Visual Hull 对齐、投票尺度、拟合削边和尺度 gate 的真实贯通
- 不通过修改 scale gate 阈值、diff 公式或后处理整体缩放来掩盖模型偏小
- 保留现有诊断字段、错误码和向后兼容行为

必须先读取
- AGENTS.md
- TEST_READY.md
- docs/superpowers/plans/2026-12-03-auto-scale-fix.md
- docs/superpowers/specs/2026-12-03-auto-scale-holdout-design.md
- src/core/photo-convert.js
- src/core/visual-hull.js
- src/core/convert/vh-diagnose.js
- src/core/convert/scale-gate.js
- test/scaffold-absolute-scale.test.mjs
- 以及与上述模块直接相关的现有测试

任务拆分与模型分配

A. DeepSeek worker
- 审计照片姿态分类和 aspect 聚合是否顺序无关
- 审计 `spanScaleError`、Visual Hull 候选选择、结构错误优先级和尺度 gate 的输入输出
- 负责纯函数、CLI、photo-loop、benchmark 数据绑定和 Node 测试
- 负责先写或补齐失败测试，覆盖 45°/135° 斜视、顺序变化、三轴最大相对误差、错误优先于尺度误差、全部候选不可用等情况
- 不修改 Three.js、渲染器或浏览器 UI 文件

B. MiniMax worker
- 审计和修复 Visual Hull 的 `align:auto`、投影坐标对齐、雕刻保留率、拟合削边、3D bbox 和视角几何
- 使用现有照片、渲染、CPU 投影和 3D 几何测试验证灯笼与机甲的模型外形
- 负责必要的 Visual Hull 或 Viewer/渲染代码修改
- 提供每轴 span、体素数、候选投票档位、渲染或投影证据
- 不修改 diff 评分公式，不通过整体坐标后处理缩放制造通过结果

C. 总控整合
- 先回收 DeepSeek 的策略和测试契约，再让 MiniMax 按不冲突的文件范围实现 3D 部分
- 共享文件由总控串行合并，出现冲突时以当前工作区实际代码和测试为准
- 每次候选实现后运行最小测试，不允许累积多个未经验证的改动

必须验证的真实目标
- 灯笼目标尺寸为 `10×10×36`
- 机甲目标尺寸为 `12×6×29`
- 每个目标的 X、Z、Y 三轴误差都不超过 15%
- 被比轴体积比达到现有 gate 要求，默认不得低于 0.55
- 灯笼和机甲生成模型都通过 `validate --seam-audit --motion-audit`
- Visual Hull 诊断记录候选尝试、选择原因、投票档位、span 和结构校验结果
- scale gate 在 CLI、photo-loop 和诊断报告中使用同一口径
- 没有目标尺寸或可靠证据时必须返回缺少参照或 pending 语义，不得猜测真值

建议执行顺序
1. 记录 `git status`，运行当前尺度聚焦测试，确认基线
2. 运行现有灯笼和机甲自动复原命令，保存失败产物、span、诊断 JSON 和日志
3. 用 DeepSeek 建立失败假设和回归测试
4. 用 MiniMax 针对 3D 对齐和 Visual Hull 几何实现最小修复
5. 运行以下针对性测试，并根据真实失败继续由对应 worker 修复
   - `node --test test/photo-aspects.test.mjs`
   - `node --test test/visual-hull-scale-policy.test.mjs`
   - `node --test test/visual-hull-contract.test.mjs`
   - `node --test test/scaffold-absolute-scale.test.mjs`
   - 现有 photo-loop、scale-gate 和 Visual Hull 相关测试
6. 对生成模型运行 `validate --seam-audit --motion-audit --pretty`
7. 重跑灯笼和机甲真实自动复原，记录三轴 span 和 scale gate
8. 运行 `npm test` 和 `npm run test:e2e`

禁止事项
- 不调整 15% 或 0.55 等 gate 门槛来让结果通过
- 不修改 diff 公式、JOINT 权重或 structural gate
- 不把已知模型真值硬编码成自动复原的猜测结果
- 不删除或跳过失败测试
- 不为了避免冲突重写 `src/core/photo-convert.js` 或 `src/core/visual-hull.js`
- 不在没有三轴报告和结构校验的情况下宣布完成

最终回报必须包含
- 每个 worker 的任务、模型和修改文件
- 灯笼与机甲修复前后的三轴 span
- 每一轴相对误差、体积比和 gate 结果
- Visual Hull 候选选择记录
- 针对性测试、`npm test`、`npm run test:e2e` 的退出码和汇总
- 仍未解决的具体失败和下一步文件级建议
```

## 优先级二：尺度修复后的全量回归与照片基准验收

```text
在自动尺度修复已经完成并通过针对性测试后，执行 BrickKit 的全量验证和照片基准验收。使用 Orca 编排技能分派任务，不要把这一步简化为只运行一个 npm 命令。

目标
- 确认自动尺度修复没有破坏 CLI、photo-loop、Viewer、渲染、导出和现有结构校验
- 重新验证灯笼、cottage、mecha 三份照片基准
- 确认已知基准的 diff 双门槛、尺度 gate 和结构审计都真实通过
- 只有源码绑定发生真实变化时才刷新 benchmark 的代码绑定
- 任何基准失败都要归因到代码、绑定、输入、渲染环境或既有问题，不得直接改期望值

必须先读取
- AGENTS.md
- TEST_READY.md
- docs/superpowers/plans/2026-12-03-auto-scale-fix.md
- docs/development-photo-benchmark-inventory.md
- bench/manifests/lantern-gt.v1.json
- bench/manifests/cottage.v1.json
- bench/manifests/mecha.v1.json
- 当前自动尺度修复产生的 diff 和报告

任务拆分与模型分配

A. DeepSeek worker
- 负责测试矩阵、CLI、photo-loop、benchmark runner、manifest 代码绑定、scale gate 报告和退出码审计
- 负责比较 benchmark 运行前后的 `code.*` 绑定、expectation、gateProbes 和 negatives
- 负责确认 manifest 期望和阈值没有被无证据修改
- 负责执行 Node 测试和命令行回归，整理机器可读报告

B. MiniMax worker
- 负责 Viewer、Three.js、CPU/浏览器渲染、照片与模型的视角对账、正交图和 3D 外形检查
- 负责检查尺度修复后灯笼、cottage、mecha 的渲染是否出现方向反转、顶部/底部错位、模型外形削薄或相机姿态回归
- 需要修复时，只修改明确相关的前端、渲染或 3D 文件，并提供截图、投影指标或复现命令
- 不修改 benchmark 分数公式和验收门槛

C. 总控整合
- 先让 DeepSeek 产生命令矩阵和基准绑定审计结果
- 再让 MiniMax 做渲染和 3D 证据检查
- 若发现代码失败，按失败领域继续委派对应模型修复
- 若只是运行环境或已有 flake，必须保留失败证据并重复验证，不得把失败静默归类为通过

必须执行

1. 语法和聚焦回归
```bash
node --test test/photo-aspects.test.mjs test/visual-hull-scale-policy.test.mjs test/scaffold-absolute-scale.test.mjs
```

2. 完整单测与 E2E
```bash
npm test
npm run test:e2e
```

3. 三份 benchmark。使用仓库当前 runner 和项目规定的输出目录
```bash
node bench/run-photo-benchmark.mjs --manifest bench/manifests/lantern-gt.v1.json
node bench/run-photo-benchmark.mjs --manifest bench/manifests/cottage.v1.json
node bench/run-photo-benchmark.mjs --manifest bench/manifests/mecha.v1.json
```

4. 对真实自动复原产物执行尺度验收
- 灯笼使用 `10×10×36`
- cottage 使用仓库当前声明和绑定真值
- 机甲使用 `12×6×29`
- 每轴误差不超过 15%
- 体积比满足现有 gate
- `structuralGate.passed === true`
- diff 总分满足项目现有 0.6 门槛

5. 若源码绑定漂移
- 先保存完整 benchmark 运行结果
- 确认 expectation、gateProbes、负样本期望没有改变
- 只按项目已有机制更新 `code.*` 绑定和对应字节数
- 更新后重新运行相同 benchmark 验证
- 报告更新前后 hash、绑定数量和期望是否保持不变

6. 若出现失败
- 先归类是自动复原尺度、渲染几何、manifest 绑定、测试并发、浏览器环境还是已有问题
- 由 DeepSeek 修复 CLI/数据/测试问题
- 由 MiniMax 修复 Viewer/渲染/3D 问题
- 同一文件只允许一个 worker 负责编辑
- 修复后必须重复失败命令和受影响的整套测试

禁止事项
- 不修改 diff 公式、JOINT 权重、结构门禁和尺度 gate 阈值
- 不通过降低 benchmark 分数阈值、放宽负样本或删除照片来让基准通过
- 不先执行 freeze 再运行 benchmark
- 不把已知模型 benchmark 高分当成真实照片自动复原尺度正确的证明
- 不把不同失败点的浏览器超时统一标记成 flaky
- 不提交或推送代码

完成判定
- `npm test` 和 `npm run test:e2e` 通过
- 三份 benchmark 的退出码、verdict、positive 分数、结构门禁和负样本结果已记录
- 自动复原产物的三轴尺度结果已单独记录
- 任何 manifest 绑定变化都有先运行后更新的证据链
- MiniMax 已完成渲染和 3D 证据检查
```

## 优先级三：Holdout 盲测框架

```text
在自动尺度和照片基准回归完成后，实施 BrickKit 的最小 Holdout 盲测框架。使用 Orca 编排技能分派任务。该阶段允许建立框架和诚实的 pending 结果，不允许伪造真实留出数据或提前宣布盲测通过。

目标
- 建立 holdout plan schema、readiness、evaluationView、跨 benchmark 泄漏检查、一次性 evaluation ledger 和尺度锚点链路
- 未采集真实 holdout 数据时，机器结果必须是 `holdout-not-collected`
- 已声明的计划可以被校验，但不能被当成已采集或已评分
- holdout 数据只能通过带 oneShot 凭据的 evaluationView 消费
- holdout 家族不能出现在 dev benchmark 或其他已公开基准中
- 保持 dev 优化器只读语义，禁止 holdout 泄漏到优化和修订链路

必须先读取
- AGENTS.md
- TEST_READY.md
- docs/superpowers/plans/2026-12-03-holdout-framework.md
- docs/superpowers/specs/2026-12-03-auto-scale-holdout-design.md
- src/core/optimize/dataset.js
- src/core/optimize/index.js
- tools/eval-dataset.mjs
- tools/bench-model-tiers.mjs
- tools/photo-loop/cli-args.mjs
- tools/photo-loop/gates.mjs
- tools/photo-loop/stages.mjs
- 现有 dataset、eval-gt、benchmark 和 scale-gate 测试

任务拆分与模型分配

A. DeepSeek worker
- 负责 `src/core/optimize/holdout.js`
- 负责 `tools/eval-holdout.mjs`
- 负责 dataset 的 expectedDims 校验、缺少 photo kind 和 sha256 的诚实告警
- 负责 `evaluationView`、oneShot attestation、ledger append-only 规则、run-id 重放防护和跨 bench 泄漏检查
- 负责 `src/core/optimize/index.js` 导出、CLI 参数、退出码、报告 schema、测试和文档
- 负责验证 declared、collected、invalid、blocked、already-consumed 和 holdout-not-collected 状态

B. MiniMax worker
- 只有在本阶段确实需要 Viewer、前端报告页、浏览器评测入口或 3D/照片可视化时参与
- 如果当前计划只涉及 Node、JSONL 和 CLI，不要为了分配任务而新增 UI
- 若需要评测结果可视化，负责前端布局、状态展示、尺度/结构图表、浏览器 E2E 和 3D/照片证据呈现
- UI 必须如实展示 pending、blocked、invalid 和 ready 状态，不能把 declared 渲染为通过

C. 总控整合
- 先让 DeepSeek 实现纯函数和 schema 测试，再实现 CLI 和 ledger
- 如果需要前端，向 MiniMax 提供稳定的 JSON 报告契约后再开始 UI 工作
- 总控必须检查报告文件、ledger 内容和退出码，不能只检查终端文字
- holdout 框架在没有真实数据时必须保留空 ledger 和声明夹具，结果应为 pending

必须实现和验证的行为

1. Plan 校验
- schema 必须是 `brickkit-holdout-plan/1`
- status 只能是 declared 或 collected
- familyId、plannedObjectIds、plannedSourceType、plannedTruthLevel、sealedBy、sealedAt 必须合法
- 非法 schema、缺字段和非法 truth level 必须返回结构化错误

2. Readiness
- 合法 declared plan 返回 state `declared`
- 未采集或没有 holdout object 时 verdict 必须是 `holdout-not-collected`
- 数据集非法、组泄漏、holdout family 出现在 dev 时必须是 invalid 或 blocked
- 不能因为 plan 文件存在就返回 holdout-ready

3. Evaluation view
- 没有 `{ oneShot: true, runId }` 凭据必须拒绝
- dev object 必须拒绝
- 只能返回 holdout object 的照片、truth 和 expectedDims
- 同一 runId 或同一 family 不能重复消费

4. 跨 benchmark 泄漏
- holdout 照片不得出现在 dev benchmark manifest
- holdout truth model 不得出现在 dev benchmark manifest
- 发现泄漏时输出明确 code、对象和目标路径

5. 尺度锚点
- `expectedDims` 必须是完整的正数 `xStuds`、`zStuds`、`yPlates`
- 缺少 expectedDims 时必须明确标记缺少尺度锚点
- 不得从 bbox 或照片面积猜测缺失真值

6. 一次性 ledger
- ledger 使用 append-only JSONL
- 每条记录包含 runId、familyIds、输入摘要、rubric digest、时间和结果摘要
- 已消费 runId 或 family 必须拒绝
- ledger 写入失败不能伪造评测完成
- 未采集时不能写入伪造的通过记录

必须运行的测试

```bash
node --test test/holdout-honesty.test.mjs
node --test test/scale-holdout-binding.test.mjs
node --test test/optimize-dataset.test.mjs
node --test test/eval-gt-and-tiers.test.mjs
```

对“已声明但未采集”的夹具运行 holdout CLI，并确认
- 退出码为项目约定的 pending 退出码
- 报告中的 verdict 为 `holdout-not-collected`
- 没有生成虚假的评分、part F1、diff score 或结构通过结论
- ledger 为空或没有新增消费记录

最后运行

```bash
npm test
npm run test:e2e
```

禁止事项
- 不生成虚构的照片、BOM、连接图、实物尺寸或 truth model
- 不把 dev benchmark 复制为 holdout
- 不把 declared 变成 collected
- 不删除泄漏检查、不放宽 oneShot 约束、不允许重复消费
- 不把 pending、blocked 或 invalid 显示为通过
- 不修改现有 benchmark 的期望值来证明 holdout 框架有效
- 不为了本阶段新增无关的 Viewer 或 3D 功能
- 不提交或推送代码

完成判定
- holdout schema、readiness、evaluationView、泄漏检查和 ledger 都有测试
- 未采集夹具稳定返回 `holdout-not-collected`
- 全量单测和 E2E 通过
- 报告和 ledger 可复核，且没有真实数据被伪造
- 如果没有真实 holdout 数据，最终状态必须明确写为 pending，并列出采集所需的照片、BOM、连接图和尺寸真值
```

## 总控最终报告模板

```text
# BrickKit 阶段执行报告

## 阶段
- 名称
- 开始时间和结束时间
- 使用的 Orca coordinator
- worker 模型

## Worker 分工
| Worker | 模型 | 任务 | 修改文件 | 结果 |
|---|---|---|---|---|

## 代码与工作区
- 当前分支
- 工作区原有改动是否保留
- 本阶段新增或修改文件
- 是否产生未授权 commit。必须为否

## 验证
- 针对性测试
- npm test
- npm run test:e2e
- benchmark 或 holdout 命令
- 每项退出码和 pass/fail 数量

## 尺度结果
- 对象
- 目标 span
- 实际 span
- 三轴相对误差
- 体积比
- scale gate
- structural gate

## Holdout 状态
- plan state
- verdict
- leakage result
- ledger 是否消费
- 是否存在真实 holdout 数据

## 未完成事项
逐项写明文件、命令、错误、已经尝试的修复和下一步动作。不要用“基本完成”替代具体状态。
```
