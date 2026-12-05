# 自动复原绝对尺度修复与最小 Holdout 盲测框架

- 日期：2026-12-03
- 状态：设计已确认，待实施
- 范围：确定性尺度修复 + 最小盲测框架

## 1. 背景与问题

当前 BrickKit 的工程候选已完成全量测试与冻结基准，但“只给全新照片自动复原”的核心承诺尚未闭环。已复现的问题分为两层。

### 1.1 自动复原尺度

- 灯笼自动解出 `8×10×31`，实物参照为 `10×10×36`，X 误差约 -20%。
- 机甲合成基准的自动脚手架曾产出 `4×4×17`，宽度只有声明值的一半。
- `diff` 的掩膜面积归一化会让均匀偏小的模型仍获得高分，因此必须有独立尺度 gate。
- 现有尺度 gate 只在 photo-loop scaffold 路径生效，CLI、交付判定与冻结基准尚未完整贯通。

根因调查结论：

1. 纯照片路径的 X 实际恒等于 `baseWidth` 默认值 8，并非真实测量。
2. 45°/135° 斜视可能被归入正面，污染 `targetXY`。
3. aspect 选择依赖照片清单顺序，同一组照片换顺序会得到不同高度。
4. Visual Hull 默认 `minVoteRatio=(n-0.5)/n` 近似要求全票，少量像素错位即可删除整条机翼。
5. `align:'bbox'` 在掩膜比例与网格投影比例不一致时会拉伸并放大错位。
6. 拟合与接缝修补会继续削掉薄顶层和窄翼。
7. 凸点周期锚在现有夹具上不可用，且存在 2× 谐波风险。

### 1.2 Holdout 盲测

仓库已有 dataset schema、dev/holdout split、防泄漏检查、真值等级和基准门禁，但存在以下缺口：

- 没有合法的“已声明但未采集”holdout 数据形式。
- 没有受控的 holdout `evaluationView`，只有面向优化器的 `optimizerView`。
- 没有一次性评估账本，无法执行“评估一次后消耗”的协议。
- dataset 没有可被 scale gate 消费的 `expectedDims`。
- scale gate 未进入 CLI 回包、photo-loop 交付判定、优化快照与 bench 绑定。
- `bench-passed`、`scale-passed`、`blind-test-passed` 三种结论没有被明确分层。

## 2. 目标

1. 修复现有夹具中可复现的自动尺度偏差，使产物 bbox 与真值锚的逐轴误差不超过 15%。
2. 让尺度结果在 CLI、photo-loop、交付状态和基准中可见且可判定。
3. 建立最小但诚实的 holdout 协议：未采集必须 pending，泄漏必须拒绝，评估必须一次性记录。
4. 不改变 diff 公式、不伪造数据、不通过后处理强制缩放来破坏几何合法性。

## 3. 非目标

- 不引入新的 VLM 或训练模型。
- 不重写 Visual Hull 整体架构。
- 不修改现有 `brickkit-eval-dataset/1` 的必填对象约束。
- 不把现有已知照片集重新标记为 holdout。
- 不在本轮采集或伪造真实 holdout 实物数据。
- 不自动提交、推送或发布。

## 4. 方案选择

采用“确定性修复 + 最小盲测框架”：

- 修复照片分类、aspect 聚合、Visual Hull 票选/对齐和拟合削边。
- 将 scale gate 作为独立判定贯通各入口。
- 使用独立 holdout plan schema、受控评测视图和 append-only ledger。

不采用“测量优先”路线，因为凸点周期与标尺在现有照片上并不可靠，且会显著扩大本轮范围。不采用“后处理强制缩放”，因为重新量化坐标可能破坏扣合、支撑和零穿模。

## 5. 架构设计

### 5.1 组件 A：确定性尺度修复

#### 5.1.1 照片 aspect 选择

- 仅允许轴向照片参与 `targetXY`、`targetZY`、`targetXZ`：
  - `|el| >= 70°` 为 top/bottom；
  - az 与 0/180 相差不超过 25° 为 front/back；
  - az 与 90/270 相差不超过 25° 为 side；
  - 其余归入 `obliquePhotos`。
- 斜视不再无条件下归入正面。
- 同组多张轴向照片使用顺序无关的稳健统计；默认取中位数，并记录样本数、离散度和来源。
- 某轴没有轴向照片时，允许使用斜视作为显式降级，但必须标记 `source: 'oblique-fallback'` 与较低置信度。
- 输出必须与照片清单顺序无关。

#### 5.1.2 尺度锚优先级

1. `--expected-dims` 或 dataset `expectedDims`：实物真值，只用于验收。
2. `--dims`：用户声明，用于驱动 Visual Hull 雕刻。
3. 可靠凸点周期：测量锚；必须通过谐波与跨轴一致性校验。
4. aspect 反解：推断锚；必须标记为 assumed，不能冒充实测。

无有效锚时返回 `available:false`，不得标记为 scale-passed。

#### 5.1.3 自适应 Visual Hull 雕刻

- `minVoteRatio` 改为可配置。
- 默认按确定性顺序尝试：严格值 → 0.8 → 0.6。
- 每个候选记录：
  - voxel 数；
  - 三轴 span；
  - 相对雕刻目标的覆盖误差；
  - validate errors/warnings；
  - 被否决的视角或体素统计。
- 候选接受规则：
  - 相对目标的尺度误差必须改善；
  - 不得引入新的 validate error；
  - 结构 warning 不得恶化；
  - 若均无改善，保留严格候选并记录降级原因。
- 禁止只按 voxel 数选择候选，避免体积膨胀假阳性。

#### 5.1.4 对齐策略

- 保留 `align:'bbox'` 作为比例兼容时的默认策略。
- 当掩膜 bbox 长宽比与网格投影长宽比偏差超过 10% 时，改用 `align:'ndc'`。
- 每个视角记录实际策略、比例残差和 pose 来源。
- 不使用静默拉伸来掩盖尺度或机位错误。

#### 5.1.5 拟合与修补

- 薄顶层、窄翼等边界结构在删除前增加一次重铺尝试。
- 接缝修补继续遵循单调护栏：只有净收益改动才接受。
- Visual Hull 产物 span 明显小于雕刻网格时，必须输出可解释原因，不得静默通过。
- 保留现有零穿模、支撑和连通性校验。

### 5.2 组件 B：最小 Holdout 盲测框架

#### 5.2.1 Holdout plan

新增独立 schema `brickkit-holdout-plan/1`，不修改 dataset/1 的 objects 非空约束。

示例结构：

```json
{
  "schema": "brickkit-holdout-plan/1",
  "status": "declared",
  "families": [
    {
      "familyId": "family-id",
      "plannedObjectIds": ["object-id"],
      "plannedSourceType": "real-photo",
      "plannedTruthLevel": "part-bom",
      "sealedBy": "collector-id",
      "sealedAt": "2026-12-03T00:00:00Z",
      "note": "尚未采集"
    }
  ]
}
```

- `status: declared` 表示已规划但未采集。
- `status: collected` 必须能关联到 dataset 中的 holdout 对象。
- plan 不得包含可用于优化器调参的 holdout 照片内容。

#### 5.2.2 Dataset 尺寸锚

为 dataset 对象增加可选字段：

```json
{
  "expectedDims": { "xStuds": 10, "zStuds": 10, "yPlates": 36 },
  "scaleReferenceNote": "1×2 标尺同框照，sha256: ..."
}
```

- 字段必须通过显式白名单读取。
- 不得进入 `optimizerView`。
- 合成对象可从绑定模型推导，但必须记录来源。
- 真实对象只有在标尺或人工测量证据存在时才填写。

#### 5.2.3 受控评测视图

新增 `evaluationView(manifest, { objectId, attestation })`：

- 只允许 `split=holdout` 对象。
- 必须提供 `attestation: { oneShot: true, runId }`。
- 返回评测所需照片与完整 truth，包括 `modelPath`。
- 与 `optimizerView` 对称：holdout 可被评测，但不可被优化器消费。
- 无凭据、凭据无效或对象非 holdout 时拒绝。

#### 5.2.4 一次性账本

新增 append-only ledger，每次评估记录：

- `runId`
- 评估时间
- dataset blob
- plan blob
- rubric digest
- model hash
- 各对象分数与尺度结果
- verdict

规则：

- 同一 family 评估一次后即消耗。
- 若根据 holdout 结果调参，该 family 必须转为 dev 并记录。
- 已消耗 family 不能再次以 holdout 身份评估。
- ledger 不得静默覆盖。

#### 5.2.5 Holdout 运行器

新增 `tools/eval-holdout.mjs`：

```bash
node tools/eval-holdout.mjs \
  --dataset bench/fixtures/dataset.dev.v1.json \
  --plan bench/fixtures/holdout.plan.v1.json \
  --report out/holdout-report.json
```

行为：

- 组合 dataset 校验、plan 校验、防泄漏、bench 交叉引用检查。
- 未采集时输出 `verdict: 'holdout-not-collected'` 与具体 pending 原因。
- 正式评估必须通过 `evaluationView`。
- 报告同时包含尺度、diff、真值覆盖和 ledger 状态。

退出码：

- `0`：真实 holdout 评估完成；
- `1`：泄漏或数据校验 error；
- `2`：参数、schema 或绑定漂移；
- `4`：holdout 未采集，诚实 pending。

## 6. Scale Gate 集成

### 6.1 CLI scaffold

- 回包新增 built bbox 与 declared/expected dims 的对比。
- 明确区分 `scaleDiagnosis`（凸点锚）与 `scaleGate`（产物 bbox）。
- 尺度失败时 exit 1，并给出三轴误差。

### 6.2 Photo-loop

- scaffold 阶段继续检查产物 bbox。
- validate/diff 阶段对已有模型也执行 scale gate。
- 交付判定：
  - `scale.available && !scale.ok` → 拒绝已验收状态；
  - `!scale.available` → 允许候选状态，但不得标记尺度已核验。
- session 状态与 next actions 增加尺度字段和“补标尺/expected-dims”动作。

### 6.3 优化快照

- `tools/photo-optimize.mjs` 将尺度锚传入快照。
- 候选若把模型改小，触发 `scale-mismatch` 证据失效。

### 6.4 冻结基准

- `REQUIRED_BINDING_TRAILS` 增加 `code.scaleGate`。
- manifest 增加 `expectation.scale`。
- 修改尺度阈值或实现后必须重跑并重冻绑定。
- 文档明确：`bench-passed` 不代表 `scale-passed`。

## 7. 数据流

```text
照片掩膜
  → 轴向/斜视分类
  → 顺序无关 aspect 聚合
  → solveDimensions
  → 自适应 Visual Hull 雕刻
  → 拟合/重铺
  → 产物 bbox
  → scale gate
  → scaffold / photo-loop / bench
```

Holdout 数据流：

```text
holdout plan + dataset
  → schema/leakage/bench 交叉检查
  → readiness
  → evaluationView(oneShot attestation)
  → 评估
  → append-only ledger
  → holdout-report.json
```

## 8. 测试计划

### 8.1 单元测试

- 轴向/斜视分类。
- 照片顺序无关性。
- 无轴向照片时的显式降级。
- 自适应票选候选选择与单调护栏。
- bbox/ndc 对齐切换。
- 薄层保留与 span 不变式。
- 尺度锚优先级、缺锚语义、谐波拒绝。
- holdout readiness、evaluationView 凭据、ledger 一次性消费。
- dataset 与 bench 的跨文件泄漏。

### 8.2 集成测试

- CLI scaffold 产物 bbox 对 `expectedDims` 的 gate。
- photo-loop 尺度失败阻断交付。
- 优化快照尺度失效。
- bench 绑定尺度实现后产生漂移。
- holdout 未采集时 exit 4 且永不 exit 0。
- holdout 泄漏时在评估前拒绝。

### 8.3 回归与基准

- `npm run test:all`。
- 三份冻结基准。
- 新增真实夹具尺度回归，防止错误结果被固化为期望。

## 9. 验收标准

- 灯笼以 `10×10×36` 为参照，逐轴误差不超过 15%。
- 机甲真值在实施第一步重新核验：
  - 以 bench manifest 实际绑定的模型为准；
  - 记录其 `computeModelSpan`；
  - 若与文档声明不一致，以绑定模型为验收真值并记录差异。
- 无 anchor 的结果只能标 candidate，不能标 scale-passed。
- holdout 未采集时必须诚实 pending。
- 全量测试与三份基准通过。
- 不引入新的 diff 公式变化。

## 10. 实施顺序

1. 编写失败测试，锁定当前缺陷。
2. 修复 aspect 分类与聚合。
3. 实现自适应 Visual Hull 雕刻和对齐策略。
4. 修复拟合/修补削边并增加 span 不变式。
5. 贯通 CLI、photo-loop、优化快照和 bench 的 scale gate。
6. 实现 holdout plan、evaluationView、ledger 和运行器。
7. 更新 schema、采集清单、盲测协议和结论口径文档。
8. 最后重冻 bench 绑定并执行全量验证。

## 11. 风险与缓解

- **自适应票选导致体积膨胀**：只用尺度误差和结构校验共同接受候选，不看 voxel 数。
- **斜视降级仍不准**：显式标记 assumed/oblique-fallback，并允许 `expectedDims` 否决。
- **薄层保留破坏连通**：重铺后仍执行零穿模、支撑和 seam audit。
- **holdout 被误用**：optimizerView 与 evaluationView 分离，ledger 一次性消费，跨 bench 泄漏检查。
- **基准冻结顺序错误**：所有绑定文件改完后统一 freeze，再跑测试与基准。
- **文档结论漂移**：统一使用 `bench-passed / scale-passed / blind-test-passed` 三层口径。
