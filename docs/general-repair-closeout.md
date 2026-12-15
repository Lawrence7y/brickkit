# 通用修复与照片证据工具：本轮收尾导航

> 本文是**导航与验收说明**，不是新结论。数字只来自下文列出的产物文件；未列出的数据一律视为未完成。
> 范围是 T1–T6 通用修复/证据工具与 C3 专用重放的边界：**它们只做局部求解，不能当作自动还原**。

## 1. 工具一览

| 任务 | 入口 | 默认行为 / 退出码 | 文档 |
|---|---|---|---|
| T1 竖直通缝候选 | `tools/repair-seam.mjs` | 只读；`0`=有候选 / `1`=无候选 / `2`=用法或写盘被拒 | [general-seam.md](general-seam.md) |
| T2 合页接口族 | `tools/repair-hinge.mjs` | **会写报告**（默认 `out/orca-general/t2/report.json`）；`0`=跑完（无候选也 0）/ `2`=用法 | [general-hinge.md](general-hinge.md) |
| T3 多步规划 | `tools/plan-repair.mjs` | 默认只读报告，`--out` 才写新模型；`0`=solved / `1`=partial·no-solution / `2`=用法 | [plan-repair.md](plan-repair.md) |
| T4 可见性锁定 | `tools/visible-parts.mjs` | 只读（显式 `--report` / `--lock-out` 才写盘）；`0` / `2` | [general-visibility.md](general-visibility.md) |
| T5 前景分割增强 | `tools/auto-foreground.mjs` | 写新掩膜 + 新清单（源只读、产物 `reviewed:false`）；`0` / `1` / `2` | [auto-foreground.md](auto-foreground.md) |
| T6 零件级视觉诊断 | `tools/part-visual.mjs` | 只读输入，唯一产物是报告；`0` / `2` | [part-visual.md](part-visual.md) |

共同边界：都只读输入模型，不改 `diff` 评分、结构门禁与校验阈值，不声称实物已拼装；写盘只写显式产物（T2 默认写报告，T5 写掩膜与新清单，T6 写报告），且都不覆盖输入。

## 2. 从 astra 原稿复现（只读输入）

模型 `test/fixtures/astra-mecha/raw/model.brick.json`（96 件；本轮复测前后 SHA-256 一致，逐字未改）。

```bash
# 1) 基线校验：5 errors / 9 warnings；退出码 1（ok:false）
node cli/brickkit.mjs validate test/fixtures/astra-mecha/raw/model.brick.json --seam-audit --motion-audit --pretty
# 2) 默认只读规划：报告打到 stdout，不写任何文件；退出码 1
node tools/plan-repair.mjs test/fixtures/astra-mecha/raw/model.brick.json
# 3) 通缝族单步候选；退出码 1
node tools/repair-seam.mjs test/fixtures/astra-mecha/raw/model.brick.json
# 4) 可见性锁定建议；退出码 0
node tools/visible-parts.mjs test/fixtures/astra-mecha/raw/model.brick.json --ids-only
# 5) 确定性测试：同一命令跑两次，报告除 elapsedMs 外应逐字相同（先建 out/，重定向需要目录存在）
mkdir -p out
node tools/plan-repair.mjs test/fixtures/astra-mecha/raw/model.brick.json --json > out/plan-a.json
node tools/plan-repair.mjs test/fixtures/astra-mecha/raw/model.brick.json --json > out/plan-b.json
# 6) 离线结构复现：干净检出也能跑出 C / C2 / C2 split / C3（写到系统临时目录）；退出码 0
node scripts/replay-astra-mecha.mjs
```

预期实测值：校验 `errors 5 / warnings 9`（`overlap×4`、`floating×1`、`vertical-through-seam×8`、`scattered-parts×1`，5 个连通块）；规划 `status = no-solution / locks-block-all`、`steps 0`、保留率 `96/96 = 100%`、生效锁 83；通缝族 `candidates 0 / evaluations 0 / status = no-safe-candidate`；可见性 `visible 83 / hidden 13 / uncertain 0`（六面）。确定性判定：两份 JSON 去掉 `elapsedMs` 后逐字相等（本轮实测相等，13,934 字节）。离线复现见 [astra-replay.md](astra-replay.md)：`C` 是**预期失败负样本**（5 error / 9 warning），`C2` / `C2 split` / `C3` 严格成功，件数、校验口径、失败签名与结构指纹逐项对账；它复现的是**结构**，不是视觉。

## 3. 真实边界（本轮实测，不是结论）

- **只有局部求解**。T1 只重铺两件等高、同色、同步序的满格矩形砖/板，另可接入通缝端点上下 1 片相邻层、最多重铺成四块不同方向
  的砖/板；T2 只认目录与官方几何都有证据的互补齿型（`44301 ↔ 44302`），`4081b` 与 `44302` 明确判为**未知、不计作已连接**；T3 只能串起这三族给得出的候选。
- **astra 原稿上三族都没有安全候选**：T3 报 `locks-block-all`（14 个故障件被可见性自动保护锁住）；关掉自动保护后改报
  `frozen-structural×14` / `geometry-incompatible×2`。所以既不能说「通用工具已修好机甲」，也不能说「机甲修不好」——
  它能给出的只是这份只读输入上的合法动作集合。
- **不能伪称自动还原**。T4 的可见性来自模型几何的正交深度遮挡，不是照片可见性；T6 的零件结论来自照片证据，
  不是零件身份识别。两者不可互冒充，也都不等于还原精度提升。

## 4. C3 专用规则重放（不是通用工具的产物）

| 项 | 值 | 来源 |
|---|---|---|
| 规模 | 98 件 / 19 步 / 4 机关 / 1 连通块 | `out/orca-general/final/c3/validate.json` |
| 静态校验 | `ok: true`、errors 0、warnings 0（`--seam-audit --motion-audit` 全开） | 同上 |
| 六视角对账 | 总分 0.8718、最低 0.8514、`structuralGate.passed = true`、`failedViews: []` | `out/orca-general/final/delivery/验收摘要.md` |
| 可见件保留 | 73/82 = 89.02%（BOM 83/96 = 86.46%） | 同上 |
| 实拼 | **从未实拼** | 同上第 5 节 |

C3 由专用脚本 `scripts/repair-astra-mecha-v3.mjs` 针对这份机甲生成，是**专用规则重放**。0 error / 0 warning 只证明几何不自交、
连接图连通、接缝审计通过，**不证明**实物能装配、能承重、能开合，也不代表 T1–T3 能自动产出它。

**旧 C 是失败负例**：96 件、8 条 `vertical-through-seam` 未清零（`out/astra-ab/c/审计与六面报告.md`），且其合页靠 `4081b` 灯环板与 `44302` 同轴；T2 的接口族层把该组合判为未知、不计作已连接，故按本轮新规则不能当通过样例。

## 5. 照片侧证据：自动分割、六图试验、IoU

| 产物 | 内容 | 判读 |
|---|---|---|
| `out/orca-general/final/auto-visual.json` | T6 用 T5 该批**自动掩膜**（`reviewed:false`）跑六图 | 6/6 降级；`judgeableCoverage = 0`（0/588）；六张全局 IoU 0.19–0.41 全低于 0.55 门禁 → 全部 `unknown` |
| `out/orca-general/final/manual-visual.json` | T6 用**人工审核掩膜**（`reviewed:true`）跑同六图 | `evaluated 5 / unknown 1`；`consistent 81 / mismatch 140 / unknown 367`；`judgeableCoverage = 221/588 = 0.3759` |
| `out/orca-general/t5/eval/iou.json` | T5 新旧分割六图对照 | 均值 IoU 0.2166 → 0.3749（5 胜 1 负，az180 外景 −0.094） |

- **未审掩膜不自动通过**：T5 产物一律 `reviewed:false`，T6 把它当降级证据、整视角 fail-closed 为 `unknown`，0.55 门禁不下调也不逐件调相机；上表第一行就是实测样本。
- **自动分割六图试验基于该批输出**：实验用的是 `out/orca-general/t5/cli-masks/` 这一批，只说明该批在这六张图上的表现，不外推。
- **IoU 的手绘参考不是真值**：`iou.json` 对照的是 `out/astra-ab/raw/six.photos.json` 的粗多边形人工掩膜，只是参考轮廓，所以「新法 0.3749」不等于「37% 分割正确」。
- **区分遮挡与未知、覆盖率与准确率**：`unknown` 里 `insufficient-unique-owner-pixels 267` 是模型内部被前层挡住的件
  （遮挡，无照片分层即不可归因），`ambiguous-depth-ties 60` 是同深并列不猜；`judgeableCoverage 0.3759` 是「愿意下结论的行数占比」，
  不是准确率。140 条 `mismatch` 中有 25 条落在颜色阈值薄边（`color-near-threshold`，光照/白平衡会误报）。

## 6. 未解除项

- **P16T.20（工程卫生）仍红，触发者是本轮自己**：它读 `git status --porcelain`，并用 `git diff -- cli/brickkit.mjs` 的新增行判套装分支；本轮为对齐评分/掩膜口径主动改了 `src/core/diff/**`、`bench/manifests/**` 等冻结文件，于是报「包 B 改动冻结文件」。它是提交前的包边界卫生守卫，不是模型质量门禁；既不可归因别人，也不断言「仅工作区干净就必过」——它还检查无套装分支、`windowsHide`、pdfjs legacy 构建等。本轮未解除。
- 本文不引用尚未完成的数据：`holdout` 留出集、多模型同卷定级、任意新实拍照片的自动精确复原验收都不在本轮范围内。

## 7. 最小验收清单

1. `validate ... --seam-audit --motion-audit` 的退出码与第 2 节期望一致（astra 原稿 = 1）。
2. `plan-repair --json` 两次报告除 `elapsedMs` 外逐字相同。
3. 读报告时分清 `no-solution`（锁住/无候选）与 `budget-exhausted`（预算截断），两者不可混说。
4. C3 只按自身产物验收（98 件 0/0、0.8718、89.02%），不写成通用工具自动产出，也不写「已实拼」。
5. 引用 T5/T6 数字必须带产物文件名与 `reviewed` 状态。

复验全部为本地 Node + 源码，不需要浏览器；原图与工程内绝对路径不入库。
