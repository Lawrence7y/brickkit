# 照片闭环使用指南（photo-loop-user-guide）

- 日期：2026-12-17（补入会话页照片工作流操作与限制说明）。
- 性质：面向使用者的照片闭环流程入门。只描述**现势能力与硬边界**，本文不新增任何「已通过 / 已完成 / 成功」声明；细节一律以各专项文档为准（见文末索引）。
- 本文的命令与能力描述摘自仓库内既有文档与实现文件；具体测试结果以实际运行为准。

---

## 1. 现在有什么（能力地图）

| 能力 | 入口 | 说明与出处 |
|---|---|---|
| 会话服务 + 页面 | `node tools/session-serve.mjs --session <id> [--port 8787]`，页面 `http://127.0.0.1:<port>/?session=<id>` | 仅绑本机回环；会话面板 `#session-loop` 顶部提供状态驱动的照片工作流（上传/检查/标定/校验/诊断/对账/导出）、恢复入口、纠正表单与产物下载；离线查看器下保持隐藏（`src/viewer/session.js`、`src/viewer/session-workflow.js`、`docs/photo-session-api.md`） |
| 照片清单初始化 | `node cli/brickkit.mjs photo-init <照片目录> -o <photos.json>` | 自动提取智能主体框（`proposeSubject`）与机位**推断初值**；初值不等于标定，见 §2-1 |
| 机位检查 / 标定 | `check-photos` / `calibrate` | `check-photos` 体检机位完整性；`calibrate` 单张扫描并回填 `best.az/roll`（`docs/数据格式.md`） |
| 搭建与静态校验 | `scaffold` / builder / `validate --seam-audit --motion-audit` | `AGENTS.md` 重建工作流 SOP |
| 视觉数值对账 | `diff --mode joint` | 联合标定打分与 `structuralGate` 单视角门禁；**双门槛**见 §3 |
| 诊断与自动修订 | `convert-diagnose` / `photo-revise`（进程内） | `docs/photo-revise-api.md`；修订不承诺分数提升 |
| 闭环编排器 | `node tools/photo-loop.mjs <会话id> <阶段>` | 阶段机 `inspect → [scaffold] → validate → diagnose → diff → revise → export`，run/status 落盘 `work/<id>/runs/`（`docs/photo-loop-implementation.md`） |
| 会话任务执行器 | `tools/photo-loop-executors.mjs`（session-serve 默认注入） | 固定 7 个阶段 kind；另有独立只读零件复核 kind `photo-part-review`（`tools/session-part-review.mjs`）；契约见 `docs/photo-session-api.md` |
| 会话零件复核 | 会话页「零件复核（只读）」折叠面板 | 一键自动排查或手填实例 ID；查看疑点、候选件号/位姿、独立支持与回退、弃权/搜索截断、补拍方向与只读前后对比；候选不自动应用 |
| 会话补拍登记与前后对比 | 上述面板内「补拍登记与重新复核（人工实测）」折叠区 | 复用 /api/photos 上传、人工实测角度登记、/api/info 回读、按原范围重新复核，并按实例/件号/位姿展示补拍前后排名变化；详见 §4.4 与 `docs/phase43-session-retake.md` |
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

## 4. 本机会话页照片工作流：操作与限制

### 4.1 适用前提与工作流顺序

- **无会话隐藏**：仅当页面连接本机 `session-serve`（`/api/info` 可用）时才显示 `#session-loop` 与工作流面板（`#sl-workflow`）；离线单文件查看器保持原样隐藏。
- **需要已有模型初稿**：工作流面向**已有 `model.brick.json` 初稿**的用户。缺少模型时，面板明确阻断标定/校验/对账/导出并提示先由智能体或脚本写入初稿，**不会自动还原或自动修改模型**。
- **六步顺序与服务端白名单**：所有网页任务均通过 `POST /api/tasks`（携带当前 `modelSha` / `photoHash` 的 `expect`）创建，再调用 `POST /api/tasks/:id/run` 执行，仅限白名单 5 类任务：
  1. **上传照片**：复用工作台/状态条上传（按内容 `sha256` 去重）。
  2. **检查清单与覆盖（`photo-inspect`）**：仅当会话尚无 `photos.json` 清单时传入 `init: true` 生成初值清单；**已有已标定（含 `roll`）清单严禁覆盖**（固定 `init: false`、不传 `forceReinit`）。
  3. **标定机位（`photo-inspect`，`calibrate: true`）**：按需对缺 `roll` 的外观/底视图执行真实 `calibratePhoto`；**不猜 `roll`**，若照片缺 `azimuth`/`elevation` 初值则阻断并提示先在「照片对账」面板补齐。
  4. **结构校验（`photo-validate`）**：执行 `validate --seam-audit --motion-audit`，0 error 且 6 个结构审计码全 0 才算结构通过。
  5. **视觉对账与可选诊断（`photo-diff` / `photo-diagnose`）**：`photo-diff` 验证总分 `≥ 0.6` 与单视角 `structuralGate`；需要分析层厚处方或 Part F1 时，可触发 `photo-diagnose`（支持勾选「渲染口径」）。
  6. **导出产物（`photo-export`）**：支持按需勾选 `viewer`（3D 网页）/ `booklet`（拼装图纸）/ `ldraw`（LDraw 文件），至少选 1 项；仅当 `exportGate.passed === true`、版本未过期、无未结算/旧版纠正阻断且模型不是 `scaffold-placeholder` 占位骨架时允许导出。

### 4.2 门禁、版本一致性与异常恢复

- **保留占位、未验证与草稿/交付门禁**：
  - `reconstruction === "scaffold-placeholder"` 时明确提示占位骨架不可导出；
  - `delivery.formal === false` 时即使满足导出前置也标为「草稿预览（非正式交付）」，不冒充正式交付。
- **防重复点击与版本过期防误导**：操作执行期间按钮锁定防重复提交；若存在当前版本的同参数 `queued` 任务则优先复用执行。一旦遇到 `409 version-conflict`、任务返回 `stale`、模型/照片更新（`statusModelStale` / 照片哈希变化），旧结论立即失效并锁定导出，避免拿旧版通过结果误导。
- **失败与断连恢复**：任务失败（含 `403 task-run-disabled` 未开放网页执行）时**绝不自动重试**，在恢复区展示中文原因、附录错误码（`title`）与显式恢复按钮（刷新核对、重载模型、取消运行中任务或用户主动重试）；服务断开时提供「刷新并恢复连接」入口。
- **窄屏与无障碍**：工作流步骤支持窄屏自适应换行、`Tab` 与方向键切换步骤、重渲染焦点保持，以及 `aria-live="polite"` 状态播报。

---

### 4.3 零件复核（只读候选，不是自动应用）

- **入口与前提**：会话页的「零件复核（只读）」面板默认可折叠；仅连接本机会话服务时显示。它依赖当前会话模型、照片清单与本地原图/掩膜；缺清单或清单里的**外观/底视图**缺实测 `azimuth/elevation/roll` 或仍标 `assumed` 时，面板明确引导先生成清单并完成真实标定，**不会假标定、不会推断机位**。接口特写 / 模块 / 内部照不要求整机机位，不会被误判为全局阻断。
- **两种提交**：一键自动排查发送 `autoTargets:true`；手填实例 ID 发送 `partIds:[...]`（1–3 个）。两者都通过 `POST /api/tasks` 绑定当前 `modelSha` / `photoHash`，再调用本机执行；只接受这两个参数，路径、命令、模型、掩膜、预算与其它参数一律拒绝。
- **只读边界**：执行器从当前会话目录只读载入模型、清单、原图与掩膜；执行前后各核对一次版本。它不写模型/清单/状态/锁，不改纠正、确认、优化或验收状态，不登记产物，不注入假证据，也不把候选当成身份确认。模型或照片更新、服务断连、任务过期后旧结论立即失效。
- **结果如何读**：摘要会列出疑点实例、独立视角支持与回退、候选件号/位姿、搜索截断与弃权原因、锁定/无证据状态、补拍方向或接口特写，以及精细几何补充说明。候选按推荐候选与视觉排名排序；截断候选会明确提示还有未展示项。每个候选展示**全部变更**，并用真实零件缩略图按件号/颜色渲染原件与候选件；`rot/up/snot` 有差异时同时给出文字与朝向标记，不能只看颜色块猜接口。缩略图加载失败显示「无预览」并保留文字，不让旧图冒充新图。切换候选只替换只读对比区；「定位此实例」可逐个高亮变更所在实例，只使用查看器已有选择能力，不写模型、不进入撤销历史。精细几何不可用时即使仍有明细行，也明确显示不可用/截断与中文原因，不作为通过证据。
- **成功与失败**：网页只把任务终态且 `result.ok===true` 当作完成；HTTP 200、`status=ok` 但复核弃权/报错都不会显示成功。失败、断连、模型或照片换版后旧成功提示与结论立即清空，过期任务仍允许按当前版本重新提交。
- **没有自动应用**：面板没有「应用候选」入口；`review-candidate` 只表示待人工复核，不等于模型通过或实物验收通过。

### 4.4 补拍登记与补拍前后对比（人工实测）

- **入口**：「零件复核（只读）」面板内的「补拍登记与重新复核（人工实测）」折叠区，仅在本机会话服务连接且 `photo-register-retake` / `photo-part-review` 执行器都可用时出现。离线、断连、无执行器、无模型、无清单或页面模型与会话模型不一致时，入口停用并说明具体原因；旧复核过期或未登记照片不会让入口消失。
- **选图与角度**：可从当前复核的整机补拍建议里点选方向（接口特写明确标为不可用于整机登记），也可手动选择本地图片。建议中的规划方位/俯仰**仅供参考、不会预填**；用户必须自行填写实测 `azimuth(0..360)`、`elevation(-90..90)`、`roll(-180..180)`。空白不是 `0°`，越界/非数字会给出字段级提示；还需勾选「整机补拍 + 人工实测」确认。
- **真实顺序**：`POST /api/photos` 上传（服务端按内容去重，重复文件沿用已存原图）→ 立即读真实 `/api/info`，确认相对原照片集合最多只多出本次选中图（重复上传允许零增量）并绑定新的 `photoHash` → 入队并执行 `photo-register-retake`（只传 `photoSha256` 与三个实测角，任务 `expect` 用绑定后的模型/照片版本）→ 核对任务回执版本、`/api/info` 回读 `id`/`sha`/三个角 → **另起** `photo-part-review` 并沿用补拍前的 `autoTargets` 或 `partIds` 范围重算。登记成功不等于复核成功，更不等于身份确认或交付/验收状态变化；每张新照片都要重新填写角度并单独勾选确认，不能继承上一张的实测值。
- **失败与继续**：任一步失败都会说明当前步骤、错误码/原文和下一步。上传成功但登记未成功时，「继续登记」只复用同一摘要、角度、原范围与绑定版本，不重复上传；已登记但重新复核失败时改为「重跑复核（不重复登记）」，只沿用同一次登记的范围。模型/照片/会话版本变化、断连、页面模型不一致或并发新增照片会停止流程；已入清单或哈希不变的重复上传不会虚报补拍增益。
- **变化对比**：上传后补拍前结论立即只读失效；只有新复核终态成功后才展示补拍前后对比。对齐单位是**一个候选的完整变更集合**（顺序无关、保留重复项），不是单条变更或 H 编号：相同组合逆序且编号变化仍可比，但 `[a,b]` 与 `[a,c]`、仅共享一件或不同范围/模型都不会被拼成同一方案；完全无整组对齐时明确不可比，并列出新增/未再入榜。摘要绑定最新模型/照片/复核任务；会话、照片、模型、复核任务或连接一变，旧比较与成功提示立即撤下。位置/朝向字段不全、候选截断、自动目标变化、证据不足时只给不可比说明，不宣称精确比对、身份确认或交付状态变化。

## 5. 文档索引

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
