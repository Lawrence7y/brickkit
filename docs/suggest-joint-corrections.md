# 跨组件依赖闭包联合纠错建议（suggest-joint-corrections）

`suggest-joint-corrections` 对一台已经装配好的模型做**只读的跨组件联合**纠错排查。它先从模型里真实存在的自然种子出发，按声明的结构单元（模块 / 子组件 / 单件结构单元）与扣合关系做传递闭包，把有真实刚性依赖的完整联合找出来；再把整个联合当作**唯一刚体**做换位 / 转向试换，并在不重新配准的同一批已登记视角上比较联合轮廓，给出供人工复核的候选结论。

它**不会**自动修改模型、零件状态、锁定记录或照片清单，也不会确认零件身份、改变 `validate` / `diff` 的结论。所有输入都在本地读取，不上传、不写盘；不接受任何预先导出的中间报告或注入阶段。

与 `suggest-group-corrections` 的区别：后者只对原始模块 / 子组件 / 刚性分支做整组试换；本命令会额外扩展跨组件的依赖闭包，保留自然种子的追溯链与结构化阻断原因，并校验每个外部支撑的边界扣合对是否随整个联合一起重解。

## 使用方式

```bash
node cli/brickkit.mjs suggest-joint-corrections <模型.brick.json> \
  --photos <照片清单.json> \
  --dir <原图根目录> \
  [--mask-dir <掩膜根目录>] \
  [--parts-dir <模型专用零件库目录>] \
  [--observations <观察清单.json>] \
  [--regions <局部色块.json>] \
  [--group-id <自然种子编号>] \
  [--max-trials 24] \
  [--pretty]
```

一个完整的本地示例（所有文件都来自你自己的目录）：

```bash
node cli/brickkit.mjs suggest-joint-corrections out/flight1215-v5/flight.brick.json \
  --photos out/flight1215-v5/flight.photos.json \
  --dir "$PHOTO_ROOT" \
  --mask-dir out/flight1215-v5/masks \
  --parts-dir out/flight1215-v5/parts-pack \
  --observations out/flight1215-v5/flight.observations.json \
  --max-trials 24 --pretty
```

只复核一个自然种子（例如模块 `module:front-root`）：

```bash
node cli/brickkit.mjs suggest-joint-corrections model.brick.json \
  --photos photos.json --dir photos --group-id 'module:front-root' --pretty
```

查看完整帮助：

```bash
node cli/brickkit.mjs suggest-joint-corrections --help --pretty
```

## 参数说明

| 参数 | 含义 |
| --- | --- |
| `<模型.brick.json>` | 必需。待排查的 brickbuild 模型文件。 |
| `--photos` | 必需。照片清单 JSON。只有整机 `exterior` / `top` / `bottom`（正常装配状态）视角进入联合轮廓证据；`detail` / `module` / `interior` 等局部照片可参与复核。 |
| `--dir` | 必需。原图根目录。照片相对路径只在该根内做词法与 realpath 防逃逸，防止用 `..` 或符号链接读根目录之外的文件。 |
| `--mask-dir` | 可选。外部掩膜根目录。掩膜相对路径可在 `--mask-dir` 或 `--dir` 内解析；写成绝对路径时也必须落在批准根内。 |
| `--parts-dir` | 可选。模型专用零件库目录，按 CLI 既有规则并入零件目录（编号不得与全库重复）。 |
| `--observations` | 可选。观察清单 JSON（对象）。其中的人工确认锁定、受保护零件等事实独立生效，不依赖照片看起来是否正确。 |
| `--regions` | 可选。人工标注的局部色块 JSON 数组，每项形如 `{photoId, partId, rectNorm:[x,y,w,h]}`；必须配合 `--dir` 使用。 |
| `--group-id` | 可选。只处理一个**自然种子**编号，格式为 `module:<模块编号>`、`subassembly:<子组件编号>` 或 `branch:<根实例编号>`。编号必须来自本次发现结果；真实别名也可选中。不存在会直接报错，锁定种子只报告锁定、不会强制解锁。 |
| `--max-trials` | 可选。整条命令所有联合的**真实试换总预算**，整数 0..100，默认 24。`0` 表示不做任何试换，如实返回空建议。 |
| `--pretty` | 可选。美化 JSON 输出；不使用则输出紧凑单行 JSON，便于管道处理。 |

## 输入与校验口径

- 整机视角按整机定位的同一规则准备：有限数值 `azimuth`（或 `az`）、`elevation`（或 `el`）；`roll` 缺省为 0。`width` / `height` 若声明必须为正整数，且声明的宽高比必须与实际解码图像的宽高比一致（不要求数值完全相同）。
- 整机原图的 `sha256` 若声明，必须是合法 64 位十六进制并且与文件字节**逐字节一致**；未声明时按实际字节计算摘要用于去重，并给出提示。重复快照不算独立视角。
- 外部掩膜（`foregroundMask`）若声明，必须同时给出掩膜字节的 `sha256`、其绑定原图的 `photoSha256`，且 `reviewed === true`。掩膜字节和照片字节做**双重哈希校验**：两个摘要分别与实际文件核对，任一不匹配就跳过该视角，不会回退到自动掩膜。
- 未声明掩膜时使用自动前景提取；进入 `ellipse-fallback` 或任何降质状态的条目会被跳过。
- 不满足条件的整机条目由内部定位阶段记入 `skipped`；本命令对外只给出去重后的 `stats.skipped`（按原因码计数的对象），**没有顶层 `skipped[]`**。
- 只有 `registered` 的视角进入轮廓证据比对；`uncertain` 视角只出现在 `views` 摘要中，不参与改进判定。
- 复核（零预算）、定位、依赖闭包、试换与轮廓证据都本次重新计算；不接受调用方提供的 `plan` / `trials` / `comparisons` / `decisions` / `seeds` 等中间结果，也不接受注入阶段。

## 联合闭包是如何发现的

- 每个自然种子保持 Phase 37 的原始编号与来源（`module:<模块编号>`、`subassembly:<子组件编号>`、`branch:<根实例编号>`），报告中的 `seeds[]` 保留该原始编号，不用规范编号替换。
- 闭包从原始模型里真实声明的自然组出发，遍历完整的相交结构单元（模块 / 子组件，包括单件结构单元）与向外的扣合子件，直到稳定；不会把静止的扣合父件、一般邻接支撑或每个祖先扣合分支都拉进来。
- `seedMemberIds` 是扩展前的自然组成员；`memberIds` 是扩展完成后的**完整有序并集**；`addedMemberIds` 是新增成员；`seedGroupIds` 是合并进来的所有种子编号（含规范编号），与自然别名区分。
- `componentIds` 是稳定排序的声明结构单元标识；`steps` 为每一名新增成员给出可追溯的 `{kind, fromId?, partId, componentId?}` 依据。
- 铰链、销钉、滑轨、可动机构与非刚性依赖关系会被保守保护，不会为了凑成刚体而折叠成一条刚性边，也不会自动移动支点；整个联合还必须通过其它机构的完整运动审计。
- 阻挡原因以结构化 `blockers[]`（`{code, msg, partId?, mechanismId?, groupId?}`）保留；已知的 unsafe 组仍会出现在报告里并解释相交原因，但不会产生任何试换。未知或格式错误的种子直接报错。
- 闭包不受 64 成员的人为上限；大型组件 closure 可以超过该数量。
- 报告中的 `seeds[]` 包含全部自然唯一 Phase 37 种子行；不会静默过滤任何种子。

## 判定边界

- 组来自原模型结构：模块 `module:<id>`、声明的子组件 `subassembly:<id>`、具有真实内部刚性连接且外部有实体附着点的完整分支 `branch:<根实例编号>`。成员按模型实例编号去重、排序；联合成员数是扩展后的完整并集。
- 组内每个成员都必须应用**同一个**正交刚体变换，内部扣合对保持不变，外部支撑对象不变（只允许在真实支撑上换到另一个合法孔位 / 凸点）。不允许任意偏移、换到无关父件、新增附着点或拆分独立编辑。
- 每个可行联合试换都必须给出 `boundaryPairs[]`：逐外部支撑列出 `{memberId, outsideId, before:[{stud,receptor,under?}], after:[...]}`，证明真实匹配的扣合索引在两个端点都随联合重解，而不是丢失邻居、减弱接触或伪造连接。`under=true` 表示成员提供凸点。
- 只有成员集合真正扩展、且至少有一个纳入种子确实变大的联合才会进入试换；仅模块扩张但没有跨组件依赖、成员未变、整机大小的集合、被任何锁定影响、拆分、不安全接口或未解析情况都不会成为候选。
- 部分声明或外部依赖原因只有在闭包被可证明完整后才可能被清除；不会从人工语句中推断解锁。
- 显式锁定、人工确认锁定、受保护零件与观察清单中的锁定事实都会独立排除；依赖型 `effectiveLocked` 不会被误当成人工锁定。
- 物理可行只说明这个联合假设没有被装配约束拒绝，**不是**零件身份确认。接近重复、被遮挡、并列深度不确定或只有单一朝向支持的结果会保持弃权。
- 只有至少两个独立朝向的已登记视角支持、且没有任何视角明显退化时，才可能出现 `review-candidate`。相互重叠的联合不能同时被推荐；出现并列或冲突时返回 `ambiguous` 或 `keep`，不挑一个更弱的侥幸候选。
- 零预算、没有候选、闭包受阻、机构保护或证据不足时都如实返回空建议或弃权说明，不代表模型已经通过验证。`identityAccepted` 恒为 `false`，`applied` 恒为 0。

## 输出

命令只向 stdout 写一个 JSON 对象（默认紧凑单行，可用 `--pretty` 美化）。顶层字段：

- `format`：固定为 `brickkit-joint-corrections/1`。
- `ok`、`errors`、`warnings`：流程是否完成以及去重后的诊断信息。
- `modelSha256`：模型文件字节的 SHA-256。
- `stats`：各阶段计数、`skipped`（跳过原因码到数量的映射）、`reviewBudget`、`trialBudget` 与预算说明；`stats.stages.physical.evaluated` 才是本次**实际执行**的试换次数，`stats.stages.physical.budget` 是上限，二者不要混用。
- `stats.seeds`：`reported`（报告的自然种子数）、`expanded`（发生扩展的种子数）、`byBaselineCode`（按 Phase 37 原始排除原因码计数，含 `null` 键表示未排除）。
- `stats.groups`：`discovered` / `reported` / `selected` / `requested` / `uniqueUnions` 等；`uniqueUnions` 表示去重后的唯一联合数。
- `views`：紧凑的视角摘要（含 `registered` / `uncertain`），不含原始缓冲或本地路径。
- `seeds`：全部自然唯一 Phase 37 种子行；每行保留原始 `groupId` / `source`，含 `memberIds`（原始种子成员）、`aliases`、`baselineCode`、`closureGroupId`、`expanded`、`addedMemberIds` 与结构化 `blockers[]`。`closureGroupId` 必指向 `groups[]` 中真实存在的联合，或为 `null`。
- `groups`：`--group-id` 未指定时报告所有发现结果；指定时只报告该自然种子涉及的结果。每行含组编号、来源、完整联合成员、原始种子成员、合并种子编号、声明结构单元、新增成员、追溯步骤、锁定/选择标记与中文原因。
- `trials`：联合试换结果。每行含试换编号、组编号、完整成员编号、每个成员一串完整几何姿态变化、锚点与组旋转、状态与原因；可行行还含 `boundaryPairs[]`。行数可能大于预算，因为还包含不消耗预算的预检排除行。
- `comparisons`：每个可行试换一行，逐视角给出轮廓误差变化、独立组计数与结论。
- `decisions`、`actions`：中文人工复核建议。只有同一联合同时具备物理可行与多独立视角改进，且不与其它联合的推荐冲突时，才可能出现 `review-candidate`。
- `limitations`、`applied: 0`、`identityAccepted: false`：只读边界声明。

输出不包含原始模型、零件颜色 / 元数据、编辑补丁、二进制缓冲、时间戳、绝对路径或被悄悄截断的数组；每个编号与数组都能在报告内部一一对应。长照片编号会完整进入中文补拍指引，不会因长度被误判为非法。

## 退出码

- `0`：流程完成。没有候选、零预算、组被锁定、闭包受阻或证据不足也属于正常完成，不会伪装成失败或成功改进。
- `1`：输入校验、阶段错误、未知组编号、预算 / 哈希 / 路径不合格、依赖组件不可用或跨引用断链。任何阶段报错都会立即停止，不会用缺失结果冒充通过。
- `2`：用法错误，例如缺少必需参数、参数无值、未知参数、`--max-trials` 非整数或超出 0..100。

## 不确定性与复核建议

- 单一视角、低覆盖、被遮挡或重复快照都无法证明联合位置；请从明显不同的方位补拍整机 `exterior` / `top` / `bottom` 照片，并确认照片清单里的哈希与掩膜绑定。
- 并列深度、对称外形、铰链 / 滑轨扫掠碰撞、外部依赖、不完整闭包或人为锁定都可能让本命令弃权；这些弃权不是错误，不要据此强行改模。
- 零件颜色或局部色块只能作为观察，不能作为联合刚体改进或零件身份的证据。
