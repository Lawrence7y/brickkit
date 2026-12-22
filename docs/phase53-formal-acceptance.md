# Phase 53D 正式版本验收

`tools/formal-release-check.mjs` 是只读的正式门禁编排器。它读取已有的构建、目录、测试、holdout 和实物复拼摘要，不重新计算评分，也不把文件存在当作证据。

```bash
node tools/formal-release-check.mjs --json
node tools/formal-release-check.mjs \
  --beta-report out/beta-report.json \
  --build-manifest out/beta/manifest.json \
  --catalog-report out/catalog-verification.json \
  --tests-report out/test-evidence.json \
  --holdout-report out/holdout-report.json \
  --physical-report out/physical-reassembly-record-1.json \
  --physical-report out/physical-reassembly-record-2.json --json
```

`--physical-report` 可重复，每个文件一份 `brickkit-physical-reassembly/1` 记录；多对象留出必须逐对象提供记录，才能复用既有 physical alignment 覆盖全部 holdout 对象。单份 `brickkit-physical-reassembly-summary/1` 仍保持原格式，但摘要只有计数行、不能替代完整记录做对象对齐；摘要与记录混用、重复路径、重复记录 id 或超过 1000 份输入都会失败关闭。

报告固定包含四个独立结论：`bench-passed`、`partial-evaluation`、`blind-test-passed` 和 `physical-reassembly-passed`。`partial-evaluation` 只表示 holdout 明确报告了部分评测，不能提升为盲测通过。正式门禁要求每个必需证据摘要明确报告通过状态，并同时满足构建、目录和测试门。

当前工作区的诚实结论是 `pending`。holdout 尚未采集时不得读取或输出真值、分数或件级结果，退出码为 4。当前没有实物复拼构建证据，因此 `physical-reassembly-passed` 也保持 pending。报告固定输出 `identityAccepted:false` 与 `applied:0`，不包含原图、真值 payload 或绝对路径。工具不会发布、提交、改版本、改账本或调整既有门槛。

退出码使用约定如下。0 表示所有正式门通过，1 表示明确失败或阻断，4 表示仍在等待正式证据。

## P54-9 补充：证据来源绑定与输出路径契约

- `bench-passed` 门除形状与状态外，还核对 bench 报告自身声明的 `manifest` 绑定是否内部自洽：
  `manifest.path` / `manifest.blob`（git blob 长度的 hex）必须存在；`manifest.id` 若给出，必须与
  `manifest.path` 的文件名主干一致；`verdict.manifestDigest` 若给出，必须与 `manifest.blob` 或
  `manifest.expectationDigest` 一致。不满足 → bench 门 failed（`bench-binding-*`）。
- **已知限制（P54-9 时的原始陈述；其中「live 重算」与「有分无账」两类已在 P54-10 收窄，见下节；
  「能同时改写全部证据文件的人仍可伪造一致证据」这一条仍然成立）**：本节只核对报告**自述**的内部一致性，
  不验证报告是否真的由 `bench/run-photo-benchmark.mjs` 产出；一份字段齐全、自洽的手写报告仍能通过形状核对。
  彻底解决需要密码学/可验证运行回执的新协议，本轮不做。holdout ledger 同样没有密码学身份绑定
  （append-only + 坏行 exit 2 之外无签名），限制见 `docs/holdout-run-protocol.md` §4.3。
- 输出路径：`tools/eval-holdout.mjs` 与 `tools/formal-holdout-run.mjs` 不再有默认报告路径，
  `--report` 必须显式指向仓库 `out/` 之外、尚不存在的新文件（父目录须已存在）；
  否则 exit 2（`report-required` / `report-protected` / `report-exists` / `report-parent-missing`），
  且先于任何输入读取与写入发生。`--dry-run` 预检报告受同一约束。

## P54-10 补充：来源边界（无密钥、只读、fail closed）

P54-9 的两条已知限制在 P54-10 被各收窄一半（都不引入密钥、不改生产者契约、不动任何门槛）：

- **bench 报告 ↔ 当前 manifest 内容实时绑定**：`bench-passed` 门在内部自洽核对（P54-9c）通过之后，
  还会用生产者同算法（`bench/lib/blob-hash.mjs` 的 `sha1-git-blob-lf-v1`）实时重算 `manifest.path`
  指向的仓库内文件并与 `manifest.blob` 比对。`manifest.path` 必须是**仓库相对路径**（与生产者
  写入 `rel(args.manifest)` 的口径一致）：绝对路径（含盘符/UNC/POSIX 根）、含 `..` 段、以及解析后
  落在仓库根之外的路径，一律在读任何外部文件之前拒绝（`bench-manifest-path-invalid`）——既不
  lstat 也不哈希。文件缺失 / 不是普通文件（含符号链接）/ 不可读 / 指纹漂移（manifest 在 run 之后
  被 re-freeze 过 → 过期证据）→ bench 门 failed
  （`bench-manifest-file-missing` / `bench-manifest-not-file` / `bench-manifest-unreadable` /
  `bench-manifest-blob-drift`）。生产者契约不变：报告里发布的仍是同一把 `manifest.blob`。
- **scored holdout 报告 ↔ 只读 ledger 绑定**：verdict 为 `blind-test-passed` / `partial-evaluation`
  的 holdout 报告必须带非空 `runId`，且只读 ledger 里存在同 `runId` 的 `brickkit-holdout-run/1` 行
  （不重复），行内 `verdict` / `datasetDigest` / `planDigest` / `rubricDigest` 与报告逐字一致，
  行内 `datasetBlob` / `planBlob` 能自算出对应 digest，且报告声明的 `dataset.digest` / `plan.digest`
  与本次门禁实际读到的 dataset / plan 文件内容一致（同口径 JSON.stringify sha256）。违反即
  blind 门 failed（`holdout-ledger-required` / `holdout-report-run-id-missing` /
  `holdout-report-run-not-in-ledger` / `holdout-ledger-run-duplicated` /
  `holdout-ledger-entry-schema-unsupported` / `holdout-report-ledger-*-mismatch` /
  `holdout-ledger-digest-inconsistent` / `holdout-report-dataset-digest-mismatch` /
  `holdout-report-plan-digest-mismatch`），release-blocked exit 1。pending（`holdout-not-collected`）
  报告不携带分数，不受本约束。
- **仍然成立的限制（如实声明，不假装解决）**：两个检查都只把伪造成本从「一份自洽报告」提高到
  「报告 + 账本行 + 清单/方案/manifest 文件多处逐字自洽」；能同时改写全部证据文件的人仍可伪造
  一致证据。彻底解决仍需带密钥的运行回执新协议（见 `docs/holdout-run-protocol.md` §4.3）。
  另：`evaluateFormalReadiness` 组合器本身仍是「证据按给定值组合」的同步纯函数，上述绑定
  核对发生在正式门禁编排器 `inspectFormalEvidence`（直接调用组合器的自定测试/工具不在本约束内）。

## P54-11 补充：最终对抗审计收口

- `src/core/optimize/formal-acceptance.js`：
  - `plan.status === 'collected'` 但 `holdoutReport` 仍处于 `pending`/非 `passed|partial` 态时（例如 `holdout-not-collected`），改为返回 `holdout-blocked`（exit 1，`holdout-report-not-collected-state`），阻止其跌入 §6.5 误判为 `blind-test-passed` / `formal-accepted`（exit 0）。
  - `benchGate` 要求 `stages[]` 至少包含一条 `status === 'passed'` 的阶段；全为 `skipped` 时按 `bench-stages-none-passed` 失败关闭。
- `tools/formal-release-check.mjs`：
  - `beta-package` 拒绝 `checks[]` 内含 `status: 'fail'` 或非法条目（`beta-report-inconsistent`）。
  - `build-and-catalog` 的 `verification.json` 形状拒绝 `ok === false` 或 `results[]` 含 `ok: false`（`catalog-report-failed`）。
  - `tests` 拒绝显式矛盾的 `identityAccepted !== false` 或 `applied !== 0`（`tests-report-inconsistent`）。
  - `bench-passed` 在 `checkBenchBinding` 校验 `verdict.manifestDigest` 必须是 40/64 位 hex，并在 `checkBenchManifestLive` 通过 `fs.realpathSync.native` 二次确认仓库相对路径未通过中间父目录符号链接/junction 逃出仓库根。
  - `dataset`、`plan` 与匹配到的 `ledger` 行显式携带 `synthetic`/`fixture`/`protocol-fixture` 等标记时一律阻断（`dataset-synthetic` / `plan-synthetic` / `holdout-ledger-synthetic`）；不误伤合法的 `sourceType: "synthetic-render"` 字段值。
  - `checkHoldoutProvenance` 要求匹配的 `brickkit-holdout-run/1` 账本行包含 `datasetBlob` / `planBlob`（`holdout-ledger-blob-missing`），且 `results[].ok`（`blind-test-passed` 下）与 `objectIds` / `familyIds` 必须与报告一致。
- `tools/formal-evidence-snapshot.mjs`：
  - 落盘 `test-evidence.json` 前脱敏 `command` 中可能包含的绝对路径（如 `--test-exec` 场景）。
  - 编程接口 `runFormalEvidenceSnapshot` 与 CLI 一致地拒绝 `testExec` 与 `testFiles` 互斥冲突（exit 2）。
- `tools/eval-holdout.mjs` 与 `tools/formal-holdout-run.mjs`：
  - CLI `parseArgs` 拒绝重复的单值参数（如重复 `--report` / `--dataset` / `--plan`），返回 exit 2 且不落盘。
- 回归测试：`test/phase54-final-gate-audit.test.mjs`。

## P54-12 补充：实物复拼记录的联合身份对齐（`identity` 绑定）

- **原行为（审计发现）**：`src/core/optimize/formal-acceptance.js` 的 `physicalGate` 用
  `passedFamilies.has(r.familyId) || passedObjects.has(r.objectId)` 判定一个 holdout 对象是否被实物复拼记录覆盖。
  这条「familyId **或** objectId」的 OR 规则会放行两类不应通过的证据：
  1. **自相矛盾的交叉标识**：`{ objectId: 'obj-1', familyId: 'fam-2' }`（objectId 属于 obj-1、familyId 属于 obj-2）
     会因 objectId 命中 obj-1、又因 familyId 命中 obj-2，同时把两个对象算成「已覆盖」；
  2. **共享 family 的一条记录覆盖全部兄弟**：dataset 允许同一 holdout family 下挂多个对象，单条
     `{ objectId: 'obj-1', familyId: 'fam-shared' }` 记录会因 familyId 命中，把同 family 的 obj-2 也当作已覆盖，
     违背 `--physical-report`「多对象留出必须逐对象提供记录」的契约（见本文开头）。
- **现行为（P54-12 收窄，只改对齐谓词、不新增证据字段/不引入密码学保证）**：
  - 对齐改为 `(objectId, familyId)` 的**联合绑定**：holdout 对象只有在 `passedPairs` 同时含有同一个
    `(objectId, familyId)` 对时才计为 `objectsCovered`；单靠 objectId 或单靠 familyId 都不再算覆盖。
  - 矛盾/歧义 identity：任一 `result: 'passed'` 记录只要提到 holdout 的 objectId 或 familyId，却没能同时命中
    同一 holdout 行的 `(objectId, familyId)`，即在 read-only 汇总里的 `identityConflicts` 记一条，并给出
    `physical-reassembly-identity-conflict` 原因码；`matched` 置为 false。报告输出该原因码，release-check 对应的
    `physical-reassembly-passed` 门 failed（release-blocked exit 1）；`identityAccepted:false`、`applied:0`、
    `passed`/`pending`/`blocked` 状态语义、人工勾选/签名/时间要求与全部门槛都不变。
  - 兼容性：合法的逐对象记录（单对象或对象、family 各自一致的多对象）仍按原样对齐通过；共享 family 的多对象
    现在要求每个对象各一份记录。
- 仍存在的协议限制：记录的身份字段仍是自述的（`objectId`/`familyId` 只是字符串 token，无签名/无密码学绑定），
  能伪造整份自洽记录的人仍可绕过；本改只关闭「用矛盾或家庭级记录把未复拼对象当已覆盖」这条错配路径，
  不声称能证明对象真的被复拼过。
- 回归测试：`test/phase53-readiness.test.mjs`（联合对齐与 `identityConflicts`）、`test/phase53-release.test.mjs`
  与 `test/phase54-final-gate-audit.test.mjs`（`P54-12a..d`，全为离线合成/协议夹具）。

## P54-15A 补充：嵌套合成标记的递归识别与 fail-closed

- **原行为（P54-14A 审计发现）**：`synthetic` / `evidenceClass` 等显式合成/构造标记只识别顶层字段；
  把它嵌在 `dataset.objects[]`（含 `photos[]`、`truth`）、`plan.families[]` 行、`holdoutReport.results[]`
  / `evaluation` / `rubric` 或复拼记录里时，`evaluateFormalReadiness` 仍可能给出
  `formal-accepted`，`tools/formal-release-check.mjs` 也仍可能 `release-ready`。
- **现行为（P54-15A，只改标记识别，不改任何门槛/rubric/holdout/physical 语义）**：
  - 标记识别改为**有界递归**（深度 ≤ 16、节点 ≤ 4096）：`synthetic: true` / `fixture: true` /
    `constructed: true` / `realEvidence: false` / `evidenceClass` 等类别词 / `runId` 启发式，
    在 dataset、plan、holdout 报告、bench 报告、复拼记录与匹配的 ledger 行的任意嵌套层级命中即阻断；
    报告只回显带字段名/下标的路径，不回显原始值。
  - 稳定 reason code：`dataset-synthetic`（dataset 任意层级）、`plan-synthetic`（plan.families[]）、
    `holdout-report-synthetic`（holdout 报告任意层级）、`physical-reassembly-synthetic`、
    `bench-synthetic`、`holdout-ledger-synthetic`。组合器在 dataset/plan 带标记时给出
    `holdout-blocked` / exit 1，`gates.dataset` / `gates.plan` 标 `synthetic: true` 并列出 `syntheticMarkers`。
  - **合法来源值**：`sourceType: "synthetic-render"` 与 `plannedSourceType: "synthetic-render"` 只是来源类别，
    不是合成标记，干净输入仍按原判；该字段的嵌套对象内容仍会被扫描（防止把标记藏进 `sourceType` 对象）。
  - 直接组合器在独立门缺失时（如 bench 或 physical 未提供）仍按文档契约给出 `blind-test-passed`（exit 0），
    并在 `missingGates` 点名缺失门，**不**变成 `formal-accepted`；只有全部独立门 passed 才 `formal-accepted`。
  - `identityAccepted:false`、`applied:0` 与默认仓库结论（`pending` / exit 4）不变。
- 回归测试：`test/phase54-formal-state-hardening.test.mjs`（`P54-15A-a..j`，全为内联控制夹具，不读真实证据）。

## P54-16 补充：实物与 holdout 一致性 fail-closed 收紧

针对 P54-14C 遗留的 6 类一致性缺口（不改门槛/rubric/状态语义/退出码，不新增密码学声明）：

- **重复或歧义对象身份**：`inspectHoldoutRows` 不再使用 last-row-wins `Map`；`results[]`、`predictions[]` 或
  `dataset.holdoutRows` 出现重复 `objectId`、非对象条目或多余 `predictions[]` 时一律 fail closed
  （`holdout-results-duplicate-objects` / `holdout-results-invalid-entry` /
  `holdout-dataset-duplicate-objects` / `prediction-binding-duplicate` /
  `holdout-predictions-extra-objects` / `prediction-binding-invalid`）。
- **非对象 / null `structuralGate`**：`DEFAULT_HOLDOUT_RUBRIC.requireStructuralGate` 为真时，
  `row.diff.structuralGate` 必须是普通对象且 `passed === true`；`null`、布尔、字符串、数组等均报
  `structural-gate-missing` 并阻断；`full` 模式下 `diff.skipped` 同样阻止 `allOk`。
  `tools/eval-holdout.mjs` 对非有限分数与非对象 `structuralGate` 同步 fail closed。
- **plan / dataset / holdout result `familyId` 一致性**：`formal-acceptance.js` 与 `eval-holdout.mjs`
  核对 `plan.families[]` 与 `dataset.holdoutRows` 的 `(objectId, familyId)` 绑定
  （`holdout-plan-family-object-mismatch`），且 `inspectHoldoutRows` 核对 `results[].familyId` 与
  `dataset.holdoutRows[].familyId` 一致（`holdout-result-family-mismatch`）。
- **实物状态冲突收敛**：`summarizeReassembly` 按阻断优先级 `failed > blocked > in-progress > planned > passed`
  处理冲突状态；`passed` 记录不得覆盖同一对象（或同批记录集合）的 `failed` / `blocked` / `in-progress` /
  `planned` 证据，并输出 `statusConflicts`；`physicalGate` 对冲突或阻断状态返回 `blocked`
  （`physical-reassembly-status-conflict` / `physical-reassembly-has-failed-records` /
  `physical-reassembly-has-blocked-records`）。
- **重复实物记录 `id`**：`summarizeReassembly`、`physicalGate` 与 `tools/formal-release-check.mjs`
  （含摘要 `duplicateIds` / `records[].id` 及 Windows 大小写折叠路径）统一 fail closed
  （`physical-reassembly-duplicate-id` / `physical-report-duplicate`）。
- **rubricDigest、单对象预测绑定与跨 run family 复用**： scored holdout 报告必须具备合法 64 位小写 hex
  `rubricDigest`（`rubric-digest-missing` / `rubric-digest-invalid`）；单对象与多对象统一要求完整
  `predictions[]` 与 `results[].prediction` 绑定（含非空 `digest` 与 `path`）；带 `runId` 且提供 ledger 时，
  校验跨 run 不复用 `familyId`（`holdout-ledger-family-reused`）且同 run 的 `(objectId, familyId)`
  对与账本行一致（`holdout-report-ledger-pair-mismatch` / `holdout-ledger-family-mismatch` /
  `holdout-ledger-object-mismatch`）。
- 回归测试：`test/phase54-physical-consistency-hardening.test.mjs`。
