# 照片闭环使用指南（photo-loop-user-guide）

- 日期：2026-11-08；分支 `fix/catalog-verify-hard-errors`（工作区未提交改动保留原样）。
- 性质：面向使用者的照片闭环流程入门。只描述**现势能力与硬边界**，本文不新增任何「已通过 / 已完成 / 成功」声明；细节一律以各专项文档为准（见文末索引）。
- 本文的命令与能力描述摘自仓库内既有文档与实现文件头注释；各测试/命令的 pass-fail 状态本文未运行验证。

---

## 1. 现在有什么（能力地图）

| 能力 | 入口 | 说明与出处 |
|---|---|---|
| 会话服务 + 页面 | `node tools/session-serve.mjs --session <id> [--port 8787]`，页面 `http://127.0.0.1:<port>/?session=<id>` | 仅绑本机回环；页面现只有状态条、上传照片、照片计数、点选零件后的纠正表单（`docs/照片还原链路.md` §0；`docs/photo-session-api.md`） |
| 照片清单初始化 | `node cli/brickkit.mjs photo-init <照片目录> -o <photos.json>` | 自动提取智能主体框（`proposeSubject`）与机位**推断初值**；初值不等于标定，见 §2-1 |
| 机位检查 / 标定 | `check-photos` / `calibrate` | `check-photos` 体检机位完整性；`calibrate` 单张扫描并回填 `best.az/roll`（`docs/数据格式.md`） |
| 搭建与静态校验 | `scaffold` / builder / `validate --seam-audit --motion-audit` | `AGENTS.md` 重建工作流 SOP |
| 视觉数值对账 | `diff --mode joint` | 联合标定打分与 `structuralGate` 单视角门禁；**双门槛**见 §3 |
| 诊断与自动修订 | `convert-diagnose` / `photo-revise`（进程内） | `docs/photo-revise-api.md`；修订不承诺分数提升 |
| 闭环编排器 | `node tools/photo-loop.mjs <会话id> <阶段>` | 阶段机 `inspect → [scaffold] → validate → diagnose → diff → revise → export`，run/status 落盘 `work/<id>/runs/`（`docs/photo-loop-implementation.md`） |
| 会话任务执行器 | `tools/photo-loop-executors.mjs`（session-serve 默认注入） | 固定 7 个任务 kind；契约见 `docs/photo-session-api.md` |
| 基准 runner | `node bench/run-photo-benchmark.mjs` + `bench/manifests/lantern-gt.v1.json` | 基准口径见 `docs/photo-benchmark-implementation.md`；**分数解读必须先读 §2-2** |
| 一次性留出评估 | `node tools/eval-holdout.mjs --dataset <ds> --plan <plan>` | 协议见 `docs/holdout-run-protocol.md`；未采集只能 exit 4 `holdout-not-collected` |
| 清单校验 / 就绪判定 | `node tools/eval-dataset.mjs <ds> [--strict] [--holdout-status <plan>]` | 字段见 `docs/eval-dataset-schema.md` |

---

## 2. 现状边界（必读：三条硬边界，本文核心）

### 2.1 未实现自动识别

- **没有任何「上传照片 → 自动得到零件编号 / 已标定机位」的服务。** 历史微调大模型路线（BrickVLM / Qwen QLoRA）已彻底废弃并归档删除，项目完全采用确定性 Harness 工具链 + 通用视觉模型提候选（`README.md`「接入 Harness」节；`brickvlm/` 已从工作区移除）。
- `photo-init` 只自动提取**主体框**与机位**推断初值**；默认初值一律 `poseConfidence: "assumed"`，**不等于标定**——只有 `calibrate` 回填（或人工显式填写）才是 `measured`。这是硬红线：不得把「默认机位 / 自动推断初值」写成「已标定」（`docs/photo-loop-ui-copy.md` §3「默认相机 ≠ 已标定」）。
- 零件编号识别靠「通用视觉模型提候选 → `catalog` / `colors` 检索确认 → `check-observations` 与 BOM 对账」的人工闭环，识别结果带 `uncertain` / `inferred` 状态，仍需逐件确认。

### 2.2 已知照片集不是盲测

- 灯笼 GT 4 张（`examples/lantern-photos-gt/`）与 symmetric 10 张为**同一批拍摄**，且参与了 v9→v10 的模型迭代与 diff 验收；「照片未参与调参」**不可认定**（`docs/development-photo-benchmark-inventory.md` §限制 1）。
- 因此在这些照片上得到的任何分数（含基准 runner 输出、`overall.score`、`structuralGate` 结论）只能证明**对已知照片集的迭代收敛**，不是盲测 / 泛化成绩。不得使用「盲测通过」类表述。
- **「盲测」在仓库里有一条唯一且可机器判定的出口**：`node tools/eval-holdout.mjs`（协议见
  [holdout-run-protocol.md](holdout-run-protocol.md)）。它要求一份 `status: "collected"` 的 holdout 方案 +
  独立留出清单 + 一次性 `--run-id`，并会在泄漏/已消费时直接拒绝。当前仓库的留出集**尚未采集**，
  因此 `eval-holdout` 只能 exit 4 `holdout-not-collected` —— 任何「盲测通过」的说法在没有
  `blind-test-passed` 报告前都不成立。
- 三层结论必须分开写：`bench-passed`（冻结基准未退化）/ `scale-passed`（尺寸与真值锚一致）/
  `blind-test-passed`（一次性留出评估达标）。三者互不替代。

### 2.3 未做实物复拼

- 「实物复拼」目前仅是**文档口径**（REPORT / audit 报告描述了实体模型与拍摄过程）；仓库内无实物可核（`docs/development-photo-benchmark-inventory.md` §限制 2）。
- 不能据文档断言模型与实物的一致性超出已跑 diff 的证据范围；通过验收（§3 双门槛）**不等于**实物一致性证明，也不代表有人按说明书实际复拼核对过。

---

## 3. 分数怎么读（诊断 ≠ 交付验收）

- **交付验收**（重建 SOP 的达标判定）依 `AGENTS.md` 双门槛：`overall.score ≥ 0.6` **且** `structuralGate.passed === true`（任一非降级视角 `score < 0.48`、`silhouetteIoU < 0.54`、`peripheralIoU < 0.42`、`chiralMismatch === true`，或 `structureSim < 0.22 && colorSim < 0.25` 即一票否决）。
- 会话页面链路中的 `diff` 分数只作**诊断/趋势信号**，用于交互迭代定向；两条口径的适用边界见 `docs/照片还原链路.md`「适用边界」节。
- 在本仓库已知照片集上的达标结论同样受 §2-2 约束：达标 ≠ 盲测成绩 ≠ 实物一致性证明。

---

## 4. 文档索引

| 主题 | 文档 |
|---|---|
| 重建 SOP 与四大红线（含双门槛） | `AGENTS.md`（及同文的 `SKILL.md` / `CLAUDE.md`） |
| 页面交互闭环全流程 | `docs/照片还原链路.md` |
| 会话服务 HTTP / 任务 / 产物契约 | `docs/photo-session-api.md` |
| 自动修订契约 | `docs/photo-revise-api.md` |
| 编排器阶段机与执行器实现 | `docs/photo-loop-implementation.md` |
| 页面状态与错误文案规范 | `docs/photo-loop-ui-copy.md` |
| 浏览器异常路径验收清单 | `docs/photo-loop-user-flow-checks.md` |
| 照片来源与独立性盘点 | `docs/development-photo-benchmark-inventory.md` |
| 基准指纹与 runner 口径 | `docs/photo-benchmark-implementation.md` |
| 一次性留出盲测协议（plan / ledger / evaluationView / exit 码） | `docs/holdout-run-protocol.md` |
| 评测清单字段（含 `expectedDims` / `scaleReferenceNote`） | `docs/eval-dataset-schema.md` |
| 评测数据人工采集清单 | `docs/eval-dataset-collection-checklist.md` |
