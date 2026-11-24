# 60239 独立重建评估协议（一次补救，禁止无限迭代）

> 性质：**流程协议**，短文档。本文定义「初轮 → 一次集中补救 → 停止评分」的不可绕过规则，
> 与 `docs/60239-fresh-scoring-rubric.json`（100 分 rubric）、`docs/60239-fresh-expectation.json`
> （expectation 锚）配套。rubric / expectation 及其 `.sha256` 哈希锚在 `--round initial` 之前锁定，
> 补救不可改变。

---

## 1. 两轮上限（硬规则）

| 轮次 | 命令 | 允许次数 | 说明 |
|---|---|---|---|
| 初轮 | `node tools/60239-fresh-evaluate.mjs --round initial` | 1 | 从**全新空目录** + 官方说明书/BOM 重新生成模型并全量验收 |
| 补救 | `node tools/60239-fresh-evaluate.mjs --round remedy` | **全项目仅 1 次** | 只允许「首轮后一次集中补救」；结果无论好坏都停止并评分 |

- **禁止第三轮**：不得追加 `--round` 值、不得重开工作流 / 另起 runner / 另建目录绕过。
- **禁止复用**：每轮新进程、新建唯一空目录 `out/60239-fresh-evaluation/<round>-<unique>`（已存在则拒绝），
  不加载 / patch 上轮模型，不复用渲染 / 校准 / bake 缓存或旧报告；缓存禁用声明写进日志。
- **底层→成果单向**：底层开发可做必要定向单元检查，但不得借「修底层」名义无限修成果；
  完整测试 / 六向 render / viewer 一致性 / BOM / 共享灯笼基准由脚本统一执行，runner 内不自动修失败。

## 2. 持久 ledger（防绕过）

- 文件：`out/60239-fresh-evaluation/.round-ledger.json`（**只追加、不删除、不改名**）。
- 记录每次 `--round` 的 `{ round, unique, dir, startedAt, finishedAt, reportPath, rubricSha256, expectationSha256, modelSha256, finalScore, qualified }`。
- `remedy` 准入双重校验：① ledger 中 `remedy` 记录数为 0；② 磁盘上不存在任何 `remedy-*` 轮次目录。
  两者任一不满足即拒绝，报「补救轮已用尽」。删 ledger / 重命名目录不能绕过（目录存在性独立校验）。
- 初轮未成功落 ledger 前不允许跑 remedy（必须先有 `initial` 记录）。

## 3. 锁定锚（补救不可变）

- `docs/60239-fresh-scoring-rubric.json` ↔ `docs/60239-fresh-scoring-rubric.sha256`
- `docs/60239-fresh-expectation.json` ↔ `docs/60239-fresh-expectation.sha256`
- runner 每轮启动重算两个 JSON 的 sha256 与 sidecar 逐字比对；不一致即拒绝运行并记锁定失效（硬失败风险）。
- `remedy` 轮重算的哈希必须与初轮 ledger 记录的 `rubricSha256` / `expectationSha256` 完全相同，
  否则判「锚被改动」并拒绝。

## 4. 硬失败与评分

- 硬失败触发（见 rubric.hardFailure / expectation.hardFailureDefinition）：任何 validate errors、
  六结构审计 code 非 0、缺 BOM / BOM 对账未完成、未完成清洁重建。
- 硬失败：`rawScore` 照记，`finalScore = min(rawScore, 59)`，`qualified=false`，标「不合格」。
- 未知 / 未验证 / 未执行项不能给满分（对应子项按满分一半封顶）；缺人仔或可见布局未完成按项扣分，
  不能全部靠 tests 满分。
- **欠缺实拍不伪造 diff**：仓库无 60239 实拍多角度照片集；只按官方说明书人工视觉对账打分，
  明确「非实拍量化」，不运行 `brickkit diff`、不声称 `overall.score` / `structuralGate.passed` 通过。
- **独立评分员**：最终评分看真实 render 图片与官方说明书页，生成器作者不自评。

## 5. 清洁重建边界

- 生成器 `scripts/gen-60239-from-manual-fresh.mjs` 只用：官方说明书 PDF / page 图 / page manifest、
  `examples/60239.bom.json`、`examples/60239.plan.json`、通用 `catalog/*`、
  `src/core/builder.js` / `core.js` 的通用原语、`contact-solver.js` / `part-pose.js` / `rest-support.js`、
  官方 LDraw 镜像。
- 禁止：`import scripts/modules/60239-*` 或旧 `gen-60239*.mjs`；加载 `examples/60239*.brick.json` 旧模型；
  复用旧 `.viewer.html` / `out/60239-*` 报告 / 渲染 / bake 缓存；手算悬空小数坐标；
  用「最近零警告候选」替代说明书正确原位。
- 每步记录「说明书页 / 步骤 / 件号 / 父件 / 接口与朝向」到 `model.meta.buildTrace`；
  日志含真实输入 / 底层版本哈希、来源链、缓存禁用声明。

## 6. 保护项（全局）

不重置 / 清理 / 提交 / 推送工作区既有未提交改动；不删历史产物；不降低结构 / 视觉门槛；
不扩大 `allowCollision`；不伪造扣合；站姿及普通零件默认不回退。
