# 纠错建议（suggest-corrections）

`suggest-corrections` 对一个模型的单个或全部零件实例做只读纠错排查：先从本地原图重新做零件复核与整机多视角定位，再依次尝试单件姿态/件号替换、在**不重新配准**的已登记视角上比较轮廓变化，最后给出供人工复核的候选结论。

它**不会**自动修改模型、零件状态或照片清单，也不会确认零件身份或改变 `validate` / `diff` 的结论。命令只在本地运行，不上传、不写盘。

## 使用方式

```bash
node cli/brickkit.mjs suggest-corrections <模型.brick.json> \
  --photos <照片清单.json> \
  --dir <原图根目录> \
  [--mask-dir <掩膜根目录>] \
  [--parts-dir <模型专用零件库目录>] \
  [--observations <观察清单.json>] \
  [--regions <局部色块.json>] \
  [--part-id <实例编号>] \
  [--alternatives <件号1,件号2>] \
  [--max-trials 24] \
  [--pretty]
```

### 参数说明

| 参数 | 含义 |
| --- | --- |
| `<模型.brick.json>` | 必需。待排查的 brickbuild 模型文件。 |
| `--photos` | 必需。照片清单 JSON。整机 `exterior` / `top` / `bottom` 条目用于已登记视角；局部照片可参与零件复核。 |
| `--dir` | 必需。原图根目录。照片相对路径只在该根内解析，并做词法与 realpath 防逃逸；局部照片按声明 SHA-256 做字节校验，整机照片在声明了 `sha256` 时才按字节核对。 |
| `--mask-dir` | 可选。外部掩膜根目录；掩膜相对路径可在该根或 `--dir` 内，绝对路径也必须落在批准根内，越界声明会被拒绝。 |
| `--parts-dir` | 可选。模型专用零件库目录，按 CLI 既有逻辑并入零件目录，用于候选件号与几何检查。 |
| `--observations` | 可选。观察清单 JSON，参与零件复核与锁定判断。 |
| `--regions` | 可选。人工标注的局部色块 JSON 数组，每项形如 `{photoId, partId, rectNorm:[x,y,w,h]}`。 |
| `--part-id` | 可选。只针对指定模型实例生成请求；不指定则自动排查全部实例。 |
| `--alternatives` | 可选。逗号分隔的替代零件号，**必须与 `--part-id` 同时使用**。未知实例或未知件号会直接报错。 |
| `--max-trials` | 可选。本命令实际试换预算，整数 0..100，默认 24。`0` 表示不做试换，如实返回空建议。 |
| `--pretty` | 可选。美化 JSON 输出。 |

查看完整帮助：

```bash
node cli/brickkit.mjs suggest-corrections --help --pretty
```

## 输入要求

整机视角（`exterior` / `top` / `bottom`，正常装配状态）按 `localize-parts` 的规则准备，与局部照片的校验口径不同：

- 必须声明有限数值 `azimuth`（或 `az`）、`elevation`（或 `el`）；缺少方位角不会被假定为 0。`roll` 缺省记为 0，声明时必须是有限数值。
- `width` / `height` 不是必需声明。若已声明，必须为正整数且宽高比与解码后的原图一致；未声明时按实际解码尺寸处理并给出 warning。
- 整机原图的 `sha256` 不是必需声明。若已声明，必须是合法的 64 位十六进制且与实际文件字节逐字节一致；未声明时按实际字节计算 SHA-256 用于去重，并给出 warning。同一摘要只保留第一次出现的条目，重复快照不算独立视角。
- `foregroundMask` 不是必需声明。未声明时按原图做自动掩膜提取，并信任其非降质结果；走 `ellipse-fallback` 或任何 `degraded` 结果的条目会被跳过。若声明外部掩膜，则必须同时给出掩膜字节的 `sha256` 与所绑定原图的 `photoSha256`，且 `reviewed === true`；两者分别与实际掩膜字节、当前照片字节双重核对，任一步失败都直接跳过该视角，不回退到自动掩膜。
- 外部掩膜的相对 `file` 可在 `--mask-dir` 或 `--dir` 内解析；声明为绝对路径时也必须落在批准根内。`..` 段、符号链接或 realpath 逃出批准根都会被拒绝，且不在报告中回传路径。
- 上述整机条目不满足条件时由内部的整机定位阶段逐条记为 `skipped`；本命令对外只给出去重后的 `stats.skipped`（按原因码计数的对象），**没有顶层 `skipped[]`**。例如 `unsupported-kind` 会把局部照片排除在整机定位之外，但这些照片仍可用于零件复核。路径、哈希、掩膜声明等不可信情况还会产生汇总 error，本次运行不会以“成功”收尾。
- 局部照片（`detail` / `module` / `interior`）走另一条校验：由零件复核在 `--dir` 内做防逃逸（含符号链接）与清单声明 `sha256` 的逐文件字节校验；没有局部照片不影响整机视角的使用。

只有 `registered`（通过配准门槛）的视角进入轮廓证据比对；`uncertain` 视角只出现在摘要里，不参与改进判定。锁定或受保护实例会保留锁定标记，不会进入试换请求，也不会被给出复核候选。只有整机视角、没有局部照片的清单也可直接使用。

## 输出

命令只向 stdout 写一个 JSON 对象，主要字段：

- `format`：固定为 `brickkit-corrections/1`。
- `ok`、`errors`、`warnings`：流程是否完成以及去重后的诊断信息。
- `modelSha256`：模型文件字节的 SHA-256。
- `stats`：各阶段计数、`skipped`（整机定位跳过原因码到数量的映射，不含顶层 `skipped[]`）、`reviewBudget`、`trialBudget` 与预算说明。零件复核阶段固定为 `reviewBudget: 0`，只取候选与锁定标记；`trialBudget` 是 `--max-trials` 给出的上限，而 `stats.stages.physical.evaluated` 才是本次实际执行的试换次数（可能小于上限）。`stats.stages.physical` 还保留物理预检排除原因与「已选但被排除」的实例对照。
- `views`：紧凑的 Phase35 视角摘要（含 `registered` / `uncertain`），不含原始缓冲或本地路径。
- `targets`：诊断目标；默认每个模型实例一行，指定 `--part-id` 时只含该实例。每行含锁定/选中状态、原因与紧凑证据。
- `trials`：单件试换结果，含试换编号、实例、姿态变化与状态。`trials.length` 可能大于 `--max-trials`，因为其中还包含不消耗预算的预检 `rejected` / `unverified` 行；真实试换预算请读 `stats.stages.physical.evaluated`。
- `comparisons`：每个可行试换对应一行，逐视角给出轮廓误差变化与结论。
- `decisions`、`actions`：中文人工复核建议。只有同一实例同时具备物理可行与多视角几何改进时，才可能出现 `review-candidate`。
- `limitations`、`applied: 0`、`identityAccepted: false`：只读边界声明。

输出不包含原始模型、编辑补丁、二进制缓冲、时间戳、绝对路径或无界的重复问题列表。

## 退出码

- `0`：流程完成。没有候选、零预算或证据不足也属于正常完成，不会伪装成失败或成功改进。
- `1`：输入校验、阶段错误或组件不可用。任何阶段报错都会立即停止，不会用缺失结果冒充通过。
- `2`：用法错误，例如缺少必需参数、参数无值、`--alternatives` 未配 `--part-id`、未知参数、`--max-trials` 非整数或超出 0..100。

## 判定边界

- 物理试换可行只表示单件替换未被装配约束拒绝，**不是**零件身份确认。
- 颜色一致不作为几何改进的证据；身份确认始终为 `false`。
- 只有至少两个独立朝向的已登记视角支持几何改进，且**没有任何视角出现明显退化**时，才可能给出复核候选。接近重复、被遮挡或并列的结果会保持弃权。
- 预算为零、没有候选或证据不足时如实返回空建议，不代表模型已通过验证。

## 与其他命令的关系

- 本命令内部会**重新运行**零件复核与整机定位，不需要也不接受预先导出的中间报告。
- 相关只读命令：`review-parts`、`localize-parts`。本命令不改变它们的默认行为或退出码。
