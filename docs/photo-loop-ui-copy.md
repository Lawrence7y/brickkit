# 页面闭环状态与错误信息建议（文案）

- 日期：2026-11-08；性质：**只读文案建议**。依据 `docs/photo-session-api.md`、`docs/photo-revise-api.md`，并补读下列已标行号的材料；不改 viewer、不改接口、不改实现。
- 适用面：W6 页面状态条 / 提示条 / 错误展开区，消费 W2 会话接口与 W7 修订接口已暴露的字段。
- 下文「误」列是**明确禁止的反例**，不是本文结论；凡写「已标定 / 已通过 / 已完成 / 成功」必须有对应证据字段。
- 全量基线以 `docs/catalog-semantics-final-delivery.md:17`, `:24` 为准（711/711、70 个测试文件）；本切片未跑全量测试（由脚本统一执行），未跑浏览器 E2E。

---

## 1. 总原则

1. **状态来自字段，不来自猜测**：以 `/api/info`、`/api/snapshot`、SSE `update` 的同一份快照为准（`docs/photo-session-api.md:96-129`）；错误统一为 `{ ok:false, error:中文, code, details }`（`:88-92`）。
2. **展示格式**：中文短状态 → 服务端中文 `error` → `code` 作附录 → `details` 可展开（`expected/current`、`failedViews`、`postValidate`、`skipped[].reason`）。不要把英文 code 当唯一文案。
3. **六类状态措辞不得混用**：未完成 ≠ 失败 ≠ 可继续 ≠ 未通过 ≠ 成功。`queued/running` 不写完成（`:192`），`failed` 不写已重试（`:277`），`interrupted` 不写已成功（`:273`），`stale` 不写已执行（`:234`）。
4. **默认相机不是标定**：见 §3，硬红线。
5. **不降低门槛、不把跳过/去重/旧产物当通过**：不放宽 `0.6` 双门槛（`docs/development-photo-loop-plan.md:52`）；修订不承诺分数提升（`docs/photo-revise-api.md:16`）；服务端不会把旧产物当新结果返回（`docs/photo-session-api.md:82`）。`duplicate:true` 写「已存在相同记录，未重复创建」，不写「提交失败」（`:75`, `:193`）。

---

## 2. 六类状态文案

### 2.1 缺机位（阻塞，未进入重建 / 对账）

- 触发：`check-photos` 的 `complete:false`、`missing[]`、`warnings[]`（`docs/development-photo-loop-plan.md:102`；`docs/数据格式.md:232`）；`inspect` 的 `code:"pose-incomplete"`（`docs/development-photo-loop-plan.md:401`）；照片数量看 `photoCount`，`photos` 是含 `sha256` 的对象数组（`docs/photo-session-api.md:131`）。
- 短状态：`照片未齐：缺 {N} 个机位` / `机位信息待补全（缺 azimuth / elevation / roll）`。
- 错误与下一步：`缺机位：{missing}。请补拍后重新 check-photos；当前未开始重建。` / `机位信息不完整：{file} 缺 {字段}。请用 calibrate 逐张标定或人工填写后再继续。`
- 误（禁止）：`默认机位已补齐`、`0° 已确认`、`缺 roll 不影响`、`已标定`、`已开始对账`。

### 2.2 待确认（已登记 / 未出结论）

- 触发：纠正 `open / queued / running / needs-photo`（`docs/photo-session-api.md:172`, `:186-192`）；`taskSummary.queued/running`（`:122-125`）；`statusModelStale`（`:107`）；零件 `uncertain / inferred`（`docs/数据格式.md:66`, `:230`）；`poseConfidence:"assumed"`（`docs/数据格式.md:431`, `:460`）；四向目视 + 用户确认的现有页面口径（`src/viewer/session.js:76`，与双门槛的关系待裁决，见 §2.5 末）。
- 短状态：`已记录，待处理` / `排队中` / `执行中` / `待补照片` / `待人工确认（存疑 {N} 件）` / `机位待标定（当前为默认初值）`。
- 错误与下一步：`纠正已提交，尚未处理；排队/运行中不会显示为完成。` / `needs-photo：该纠正需要补充照片证据。` / `当前姿态为 assumed（默认初值），未标定；请确认机位后再用于验收。`
- 误（禁止）：`已应用 / 已修复 / 已通过 / 已标定 / 已确认`；把 `duplicate:true` 写成「提交失败」。

### 2.3 执行失败（明确失败，不自动重试）

- 触发：`task.status="failed"` 且 `error.code/message` 为原文（`docs/photo-session-api.md:231`, `:277`）；HTTP `ok:false`（`:88-92`）；`unknown-kind`（`:21`；`src/core/session-tasks.js:212`）、403 未开放执行（`:202`；实现 code `task-run-disabled` 见 `src/core/session-server.js:502`）、`model-unparseable`（`:144`）、`bad-host` / `bad-origin`（`:20`）；修订 `rejected[].code`（`docs/photo-revise-api.md:209-223`）、`status:"no-action"`（`:195`）。
- 短状态：`执行失败：{code}` / `修订未采纳：{code}` / `本轮无可执行动作（no-action）`。
- 错误与下一步：`执行失败（{code}）：{error}。未自动重试；请按 details / 归因处理后重新发起。` / `修订动作未采纳（{code}）：该条变更已丢弃，模型与库存保持原样（`docs/photo-revise-api.md:224-225`）。` / `任务类型未注册：本服务不执行任意命令，请检查执行器注入。`
- 误（禁止）：`已自动重试`、`失败但已应用`、`partial 即全部通过`、`skipped 即通过`、`rejected 即已修复`。

### 2.4 可恢复（状态可核对后继续，非已完成；恢复 ≠ 重试）

- 触发：`interrupted`（`docs/photo-session-api.md:273`）、`foreignRunning`（`:274`）、`queued`（`:275`）、`stale`（`:234`, `:276`）、`409 version-conflict` 的 `expected/current`（`:81`, `:243`）、`artifact-stale` / `allowStale=1` / `x-artifact-stale:1`（`:82`, `:263`）、`state.json` 损坏备份重建（`:278`）、`superseded:true`（`:241`）、`before-<n>.brick.json` 唯一回退（`docs/photo-revise-api.md:240-241`, `:254`）、刷新走 `initSession`（`docs/development-photo-loop-plan.md:460`）。
- 短状态：`已中断，可继续（未判定成功）` / `仍在排队` / `输入已变，需重跑` / `产物已过期` / `会话已恢复，请核对版本 v{N}`。
- 错误与下一步：`上次运行已中断，未重跑也未判定成功；刷新确认版本后按需重跑。` / `模型/照片版本已变（expected → current），请刷新后重新提交。` / `产物绑定旧版本，已拒绝作为当前结果下载；确需查看旧产物须显式允许并标注「旧版」。` / `会话状态已重建（原文件已备份），请核对当前模型/照片版本。`
- 误（禁止）：`已自动重试成功`、`已回滚到任意历史版本`、`恢复=成功`、`旧产物=当前结果`、`allowStale=1 即验收通过`；「恢复」不等于「重试」（`docs/development-photo-loop-plan.md:411`）。

### 2.5 验证未通过（有验证结论，但不达标）

- 触发：`validate` 有 error / 新增 warning（`docs/photo-revise-api.md:186`）；`overall.score < 0.6` 或 `structuralGate.passed === false`（`AGENTS.md:29`, `:100-102`, `:204`；`docs/development-photo-loop-plan.md:52`, `:396-397`）；掩膜 `degraded`（`src/viewer/session.js:81-86`；防门禁真空通过见 `docs/development-photo-loop-plan.md:236`, `:679`）；`no-render-thickness`（`docs/photo-revise-api.md:21`, `:125`）；`rejected-postvalidate`（`:186-187`, `:222`）；`status:"partial"`（`:195`）。
- 短状态：`验证未通过：{N} 错 / {M} 警` / `结构门禁未通过（{failedViews}）` / `证据不足，未执行修订` / `修订未通过验收，已丢弃`。
- 错误与下一步：`验证未通过：validate 有 {N} 个 error（含结构审计码）。请修正后重跑。` / `diff 未达双门槛：score {x} / structuralGate.passed=false；按 report.json 逐视角核对，勿只报总分。` / `掩膜退化 {N} 张，分数不可信；补拍或重做主体框后再判定。` / `no-render 诊断缺渲染口径，本轮不生成换件动作；请用带渲染的诊断重跑。`
- 误（禁止）：`分数接近即通过`、`降低阈值后通过`、`仅趋势参考所以不算失败`、`no-render 跳过=验证通过`、`颜色对上所以结构通过`、`partial=全部通过`。
- **口径待裁决**：`src/viewer/session.js:76` 现有 title 写「diff 分数仅作趋势参考，不是通过条件」；`docs/development-photo-loop-plan.md:82` 另把 `docs/照片还原链路.md:152,185,224` 的「趋势信号」与 `AGENTS.md:29` 的双门槛列为**两条不同流程口径、需文档 owner 决定**，方案不擅自改。本文不裁决；页面在裁决前须按所属流程标注判据来源，且不得把任一流程写成「已通过」，除非该流程全部条件都有证据。

### 2.6 导出成功（产物已生成并登记，绑定版本；不等于验收通过）

- 触发：`artifacts[]` 带 `modelVersion / photoVersion / stale / current`（`docs/photo-session-api.md:253-262`）、`GET /api/artifacts/<id>/file`（`:250`）；三件套导出在验证达标之后（`AGENTS.md:204-212`；`docs/development-photo-loop-plan.md:381`, `:464`）。
- 短状态：`导出成功：{N} 个产物已登记（模型 v{N} / 照片 v{M}）` / `导出成功（当前版本）`。
- 错误与提醒：`产物已登记，但模型/照片版本已更新，已标记为旧版；请重新导出当前版本。` / `导出成功只表示文件已生成并登记，不代表视觉/结构验收通过；验收结论另看 validate / diff / 人工确认。`
- 误（禁止）：`导出成功 = 全部验证通过`、`旧产物仍称当前结果`、`stale 产物下载成功即验收通过`、`导出即已标定`；若验证未通过时仍执行了导出，写 `产物已生成（验收未通过）`，不写 `导出成功，验收通过`。

---

## 3. 默认相机 ≠ 已标定（硬红线）

| 事实 | 出处 |
|---|---|
| 新导入照片默认 `azimuth:0, elevation:0`；清单读入 `?? 0`；导出清单也 `?? 0` | `src/viewer/main.js:1205-1206`, `:1251-1252`, `:1137-1138` |
| `photo-init` 实测 `az/el = 0/0`、`roll = undefined`；用它跑 4 张 diff 得 `0.5041 / gate false` | `docs/development-photo-loop-plan.md:31`, `:388-397` |
| 默认初值 `az=315, el=25` 一律 `poseConfidence:"assumed"`；没有 `--poses` 时视角一律 assumed，不静默猜 | `docs/数据格式.md:431`, `:460` |
| 只有 `calibratePhoto` 写回 `best.roll` 才是真实标定；`--poses` / 人工声明回填才标 `measured` | `docs/development-photo-loop-plan.md:402`；`docs/数据格式.md:431`, `:460` |
| `azDelta ≤ 15°` 是验收断言，超差**报警但不阻断**，不是「已通过」 | `docs/development-photo-loop-plan.md:403` |

- 可写：`机位待标定（当前为默认初值 / assumed）`；`已标定（calibrate 或人工填写，measured）`；`标定偏差 {Δ}°，请人工复核`。
- 误（禁止）：`默认相机已标定`、`0° 即正面已确认`、`自动推断机位已通过`、`roll 默认 0 已校准`、`清单缺 roll 不影响，已标定`。
- `check-photos` 的 `missing` 是「缺机位」（阻塞，§2.1）；默认值是「有条目但姿态未确认」（待确认，§2.2）。二者都不得写成「已标定」（`docs/数据格式.md:232`；`docs/development-photo-loop-plan.md:401`）。

---

## 4. 错误码 → 中文短句（选摘）

> 含 W5 计划态码：`pose-incomplete` / `photo-drift` 来自 `docs/development-photo-loop-plan.md:401`, `:454`；`docs/photo-session-api.md:314` 明确 `tools/photo-loop.mjs` 与执行器**未实现**。页面不得把计划态码显示为「服务端已返回」，只能作为预留文案。

| code / 字段 | 来源 | 建议文案 |
|---|---|---|
| `unknown-kind` | `docs/photo-session-api.md:21`；`src/core/session-tasks.js:212` | `任务类型未注册：本服务不执行任意命令，请检查执行器。` |
| `task-run-disabled`（403） | `src/core/session-server.js:502`；接口 `:202` 只写 403 | `本服务未开放任务执行，请由 Harness / 人启动执行。` |
| `version-conflict` | `docs/photo-session-api.md:81`, `:243` | `版本已变，请刷新后重新提交（expected → current）。` |
| `model-unparseable` | `:144` | `模型文件不是合法 JSON，已停止读取；请修复后重试。` |
| `bad-host` / `bad-origin` | `:20` | `仅允许回环访问，已拒绝该请求。` |
| `artifact-stale` | `:82`, `:263` | `产物对应旧版本，已拒绝作为当前结果下载。` |
| `artifact-missing` / `invalid-path` | `:264` | `产物文件已被删除 / 路径越界，请重新导出。` |
| `pose-incomplete`（计划态） | `docs/development-photo-loop-plan.md:401` | `机位信息不完整，请用 calibrate 逐张标定或人工填写。` |
| `photo-drift`（计划态） | `docs/development-photo-loop-plan.md:454` | `照片清单与会话文件哈希不一致，请重新上传对账。` |
| `no-render-thickness` | `docs/photo-revise-api.md:21`, `:125` | `诊断缺渲染口径，本轮不生成换件动作。` |
| `stale-model-version` | `:214` | `修订计划基于旧模型，已拒绝执行；请重新诊断。` |
| `inventory-insufficient` | `:218` | `库存里没有可用目标件，该换件未执行。` |
| `apply-rejected` | `:219` | `动作引擎拒绝该变更，已保留原始诊断码。` |
| `rejected-postvalidate` | `:186-187`, `:222` | `提交后验证未通过，该条变更已丢弃。` |
| `needs-photo` | `docs/photo-session-api.md:172`, `:186` | `该纠正需要补充照片证据。` |

---

## 5. 边界与接线注意（不改实现）

- 本文**只新增** `docs/photo-loop-ui-copy.md`；未改 `src/viewer/**`、`src/core/session-*.js`、两份接口文档、`core/`、目录、资产锁。
- `docs/photo-session-api.md:310-315` 已登记：页面未改、`tools/photo-loop.mjs` 与执行器未实现、未跑真浏览器 E2E / 全量 `npm test`；`:313` 登记 `src/viewer/session.js:94` 在 `photos` 变为对象数组后 tooltip 会显示 `[object Object]`（W6 改为 `S.photos.map(p => p.file)`）。本文不代办该修复。
- 页面提交后不轮询，执行由人 / Harness 跑 `photo-loop`，恢复 = 刷新 `initSession` 拉 info/status/model（`docs/development-photo-loop-plan.md:458-460`）；不要写「一键自动完成 / 正在自动修复」。
- 修订能力**不承诺** diff / gate 分数提升（`docs/photo-revise-api.md:16`）；`before-<n>.brick.json` 是唯一回退手段，每轮修订后需重新诊断（`:254-256`）；任何 `rejected` 不改变模型与库存（`:224-225`）。
- 六类状态只描述「如何说」，不新增接口字段、不新增状态机取值；未决的通过口径（§2.5）与 W5/W6 实现状态按上文如实标注，未擅自补齐。
