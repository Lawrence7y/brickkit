# review-structure：本地只读结构复核

`review-structure` 是 Phase 45 C 的本地只读 CLI。它把新鲜现场加载、结构证据提示、可回放结构候选求解和同现场排名串成一条编排链，只输出供人工复核的草稿：不确认零件身份、不写回模型/照片/锁、不改变 `diff` / `validate` 结论，也没有 `--apply`。

## 1. 命令与参数

```bash
node cli/brickkit.mjs review-structure <model.brick.json> --photos <photos.json> --dir <照片根目录> \
  [--max-trials N] [--mode auto|add|remove|rebuild] [--part-numbers 3005,3004] [--extended] [--pretty]
```

- `<model.brick.json>`：待复核的 brickbuild 模型文件。
- `--photos`：照片清单 JSON；整机 `exterior` / `top` / `bottom` 条目参与新鲜现场登记。
- `--dir`：本地原图根目录；生产路径会做路径防逃逸、SHA-256 字节校验与掩膜校验。
- `--max-trials`：结构求解预算，整数 `0..100`，默认 `24`；`0` 表示不做试换，直接弃权。
- `--mode`：求解范围，默认 `auto`；可选 `add` / `remove` / `rebuild`。
- `--part-numbers`：可选逗号分隔的件号列表，限定新增候选域；缺省为生产自动目录域。报告在 `stats.inputs.partNumbers` 中披露是显式限定还是自动目录域，不枚举完整目录。
- `--extended`：可选布尔开关（只写旗标，不带值；不能写 `--extended=true`），显式启用 Phase 46 扩展结构搜索和 `camera` / `colorEvidence` 只读诊断。默认关闭时输出与旧版逐字节一致。
- `--pretty`：美化 JSON 输出。

`review-structure --help` 只打印本命令的结构化帮助，不读模型或照片，不写任何文件。顶层 `help` 也列出本命令。

退出码：`0` 表示流程完成（弃权、空候选也算完成）；`1` 表示输入校验、阶段错误或组件不可用；`2` 表示用法错误（缺参、参数无值、重复、空段或格式非法）。

本命令只接受上述参数与一个模型位置参数。`--field-constraints`、`--observations`、`--regions`、`--mask-dir`、`--parts-dir`、`--auto-targets`、`-o/--out` 等来自其他命令的全局已知旗标会被明确拒绝并在读取模型前退出 `2`，不会静默吞掉；重复长旗标、`--photos=`、`--photos ''`、`--part-numbers 3005,,3004`、`--extended=true`、`--extended false`（位置参数）同样属于用法错误。程序 API 的 `options` 只允许 `dir/modelSha256/maxTrials/mode/partNumbers/extended`，其中 `extended` 必须是布尔值（只接受 `true` 显式启用，`false`/缺省为默认旧路径；非布尔值如 `1`/`"true"` 返回 `extended-invalid` 失败）；出现 `fieldConstraints`/`observations` 等会返回带 `field-constraints-unsupported` 等代码的失败结果。当前 A 模块尚未提供可核验的字段锁接口，因此字段锁不贯通也不静默丢弃；后续需在 A 落盘并由联合验收确认接口后再扩展。

## 2. 执行链与真实接口

编排模块为 `src/core/repair/review-structure.js` 的 `reviewStructure(model, photoSet, catalog, options)`。它复用生产路径，不重算评分、不重做配准：

1. 用 `suggest-corrections.js#loadFreshCorrectionContext` 取得新鲜 `review`、`locations` 与 `contexts`（`{frame,registration}[]`）。只有经过路径、SHA、掩膜与视角登记校验的 `registered` 视角进入证据；任一上游错误即失败关闭。
2. 用生产 `loadModules` 动态导入 Phase 45 A/B：`../photos/structure-evidence.js#locateStructure` / `rankStructure` 与 `./structure-search.js#solveStructure`。模块缺失、导出缺失、同步阶段抛错或输出畸形都返回 `ok:false`，不会产生唯一建议。
3. `locateStructure(model, catalog, contexts, {})` 产生 `hints`：按多视角支持排序的 `anchors`（`stud` 为真实 snapPart 索引）、`removeIds` 与相邻待重拼的 `groups`（1–2 件）。编排层校验父件/实例编号、凸点索引和支持数；空提示直接弃权。
4. `solveStructure(model, catalog, { review, hints, maxTrials, mode, partNumbers? })` 产生候选。每个候选形如 `{id, kind:'add'|'remove'|'rebuild', removeIds, addParts}`；`addParts` 必须是目录中的完整零件对象。回放语义是：基线克隆 → 删除 `removeIds` → 按序追加 `addParts` → 生产 `recompute`。`hints` 被视为不可信提示，不能覆盖锁或字段边界；锁仍由生产求解路径校验。
5. `rankStructure(model, catalog, contexts, hypotheses, {truncated})` 只评价已通过严格物理校验的候选，返回 `ranked`、`decision`、`bestId`、`reasons`。编排层复核 `decision` 枚举、`bestId` 归属和排名行字段；截断、错误或多解并列时强制取消唯一建议。

三阶段均为同步；编排函数因新鲜现场加载而是异步。A/B 模块按契约动态导入，缺模块不是跳过的理由，而是显式错误。

## 3. 输出

顶层字段：

```json
{
  "format": "brickkit-review-structure/1",
  "ok": true,
  "modelSha256": "<模型字节 SHA-256>",
  "errors": [],
  "warnings": [],
  "stats": {
    "reviewBudget": 0,
    "trialBudget": 24,
    "budgetNote": "新鲜复核固定 maxTrials=0 只取候选与锁定；本命令的试换预算由 maxTrials 控制。",
    "inputs": {
      "mode": "auto",
      "partNumbers": { "provided": false, "values": null, "disclosedScope": "automatic-catalog-domain" }
    },
    "contexts": 4,
    "stages": {},
    "repeatedIssues": 0,
    "truncated": false
  },
  "hints": { "anchors": [], "removeIds": [], "groups": [] },
  "hypotheses": [],
  "ranking": { "ranked": [], "decision": "insufficient", "bestId": null, "reasons": [] },
  "limitations": [],
  "applied": 0,
  "identityAccepted": false
}
```

- `stats.truncated` 合并新鲜现场、结构证据、求解与排名所有阶段的截断标记；任一阶段截断时 `ranking.bestId` 必为 `null`，`review-candidate` 降级为 `ambiguous`，且不再保留 `unique-review-candidate` 原因。截断识别同时检查 `truncated`、`omitted`、`bounded`、`nonExhaustiveReasons` 与 `truncatedCollections` 的结构化计数，不只匹配警告文案。`{keys:[键名…], values:{原语…}}` 展示包装中的键名列表只是元数据、不算省略；`values` 内的真实正数/布尔、原始阶段正数、摘要实际丢键与部分排名仍如实计入。
- `stats.stages` 只含各阶段紧凑计数/布尔摘要；`domain`/`counts` 等对象只披露键名与安全原语值，不透传原始对象、临时渲染帧、路径或缓冲。
- `ranked` 必须恰好覆盖全部候选且不重复；`support`/`regress` 必须是非负整数，`netPixels` 必须是有限数。`review-candidate` 还要求 `bestId` 等于榜首、至少 `2` 支持、`0` 回退且 `netPixels > 0`；任一不满足即协议失败或弃权。
- 候选 `kind` 必须与增删数量相符：`add` 只追加、`remove` 只删除、`rebuild` 两者皆有；`removeIds` 与新增件 `id` 不得重复，新增件必须是含件号、颜色与真实位置的完整目录零件对象，并符合 `mode` 与显式 `partNumbers`。候选数与评估数都不得超过 `maxTrials`。
- 阶段 `ok:false` 即使附空 `errors` 也立即阻断；`errors`/`warnings` 项必须是 `{code,msg}` 对象，两种列表使用独立去重集合，警告不得掩盖错误。阶段输出若含 `frame/frames/registration/context/image/buffer/file/path/tmp` 等敏感字段、二进制缓冲、`applied != 0`、`identityAccepted:true` 或非布尔 `truncated`，编排拒绝汇总。
- 求解计数以 A 的 `stats.trials.evaluated` 为准，并核对 `stats.evaluated` 别名、`feasible`（等于候选数）、`rejected`、`remaining`、`enumeration.kept` 与有界域计数；`stats.stages.solver.evaluated` 输出正式试算次数。域仅披露来源、`used`、计数、`omittedByScope/omittedByCap`、`exhaustive` 与原因码，不透传件号数组或原始对象。A 明确声明 `used:false` 且没有实际省略时，`exhaustive:false` 只表示本次未使用设计域，不算搜索截断；`used` 未声明、真实使用但非穷尽或存在实际省略仍保守计入截断。
- 求解器合法返回零候选（锁保护、全部被拒、mode 不适用）不是协议错误：跳过排名，返回 `ok:true`、`decision:'insufficient'`、`bestId:null`、`reasons:['no-hypotheses']`，保留计数与截断。B 若在截断下只评部分候选，须 `decision:'ambiguous'`、`bestId:null` 并给出 `ranking-partial`，不得冒充完整排名；非截断下覆盖不全按畸形排名失败。
- `applied` 恒为 `0`，`identityAccepted` 恒为 `false`。
- `ranking.decision` 取值 `review-candidate` / `ambiguous` / `insufficient` / `keep`。`ok:true` 且 `decision:'review-candidate'` 只是人工复核候选，不是身份确认。
## 4. 弃权与失败关闭

以下情况不会产生唯一建议：

- `--max-trials 0`、空结构提示、空候选；
- 任一阶段 `errors` 非空、`ok:false`、返回非普通对象或缺少通用字段；
- 缺 A/B 模块、缺导出、阶段函数抛错；
- `ranked` 行畸形、`decision` 未知、`bestId` 不在候选集合、重复 id；
- 任一阶段截断、省略披露、搜索有界或非穷尽；
- 排名并列或证据不足以区分。

非法参数（非整数预算、非法 mode、非法件号格式、`--apply` 等未知参数）直接退出 `2`；未知件号、缺文件、JSON 不可读或阶段失败退出 `1`。

## 5. 可回放性与边界

候选描述的是**可回放方案**，不是推荐动作：按 `removeIds` 删除、按序追加 `addParts`、再由生产路径重算。回放合法不等于事实成立；报告不携带原始帧、图像缓冲、绝对路径或敏感字段，也不把照片 SHA 之外的局部证据内联到输出中。

所有登记视角、锁定来源与物理校验都来自生产模块；本命令不改阈值、不改目录、不接触用户会话，也不生成正式留出或账本。合成或真实照片下，本命令都只输出人工复核草稿，不构成实物验收。

## 6. 相机滚转：已知与未知的界限

- **未声明滚转角**：生产视角登记允许外景相机在 ±20° 内独立搜索 roll，并用 IoU 增益决定是否采纳。若基线本身含错误/多余件，拟合可能把该错误件的轮廓吸收到非恒等 roll/缩放/平移里；此时正确的移除候选在同一 warp 下可能被判为回退。`review-structure` 忠实保留这些回退票：`3` 支持 `1` 回退时输出 `keep`、`bestId:null`，不能删票、放宽阈值或把展示摘要的键名当截断来掩盖问题。
- **已由实测/标定确认的滚转角**：照片清单声明 `roll:0` 会让生产登记保持该值、不做外景 roll 搜索（同一夹具的隔离对照可得到四视角全部支持、`review-candidate` 与可回放 `bestId`）。该对照只用于验证唯一候选不再被假截断拦截，不替换主实验输入，也不证明真实照片的相机姿态。
- **不得无实测依据地写 `roll:0`**：错误声明会把配准锁在错误姿态，可能把错误候选“抬”成唯一。合成 LDraw 正交投影不是实拍，滚转对照与所有本命令输出都只是人工复核草稿，不构成实物验收或身份确认。

## 7. Phase 46 扩展模式（`--extended` / `extended:true`）

### 7.1 默认与扩展的差异

默认路径（不写 `--extended`，或程序 API `extended` 省略/`false`）与 Phase 45 C 完全一致：不加载扩展求解路径、不加载相机/颜色模块、不输出 `camera` / `colorEvidence` / `stats.diagnostics` / `stats.inputs.extended`，`limitations` 也不变；相同输入的 CLI 输出逐字节不变。

显式 `--extended`（CLI）或 `extended:true`（API）时：

- 复用**同一次** `loadFreshCorrectionContext` 的 `contexts` 与结构证据；不重新加载照片、不重新配准。传给 `solveStructure` 的选项追加 `extended:true, contexts`，其中 `contexts` 是 `{frame,registration}[]`，仅供扩展求解器校验视角数与形状，原始帧/掩膜不进入报告。
- 扩展求解器在已验证结构证据域内产生可回放候选；`rankStructure` 仍按原路径对全部已校验候选排名，判定/票数/截断口径均不变。`maxTrials=0` 不做试换，候选为空，诊断仍会执行并如实披露零候选原因。
- 相机诊断 `diagnoseStructureCamera(model,catalog,contexts,hypotheses,ranking)` 与颜色诊断 `estimateStructureColors(model,catalog,contexts,hypotheses,ranking)` **独立调用**、互不依赖：`hypotheses` 为通过编排层校验的原始候选，`ranking` 为 `rankStructure` 的原始结果（含 `ranked`），无候选时传 `[]` / `null`，仍给出基于登记视角的取景/roll/覆盖提示。
- 诊断输出挂在 `report.camera` 与 `report.colorEvidence`，另在 `report.stats.diagnostics` 披露取样覆盖、预算与真实省略；`stats.inputs.extended=true`，`limitations` 追加扩展免责声明。

`--extended` 是布尔开关，CLI 只接受光秃秃的 `--extended`：重复提供、`--extended=true|false`、`--extended 123` 都属于用法错误（退出 `2`）。API `extended` 必须是布尔值，非布尔值返回 `ok:false` 且带 `extended-invalid`。原不支持的参数（`fieldConstraints` / `observations` / `--field-constraints` 等）仍显式拒绝，不因新增开关而放宽。

### 7.2 诊断边界与截断披露

- `stats.diagnostics.truncated` 只汇总**真实证据/诊断限制**：模块 `stats.truncated`、编排层按模块上限的真实候选省略、诊断自身的 `skippedAtCap` / `rankingInfo.truncated` / `ranking.truncated` / `omittedByBudget` / `budgetFailures` 等。它一旦为真，沿用既有失败关闭：`ranking.bestId=null`，`review-candidate` 降级为 `ambiguous`，不得升级为唯一复核建议。
- `camera.stats.coverageLimited` 表示补拍候选池、建议条数、溢出列表等展示覆盖上限，只作披露，**不视为证据截断**；`camera.stats.truncated` 才由真实诊断上限（候选投影上限、鲁棒性上限、排名截断等）触发。颜色侧同理：单项 `estimates[i].reasons` 是逐件弃权/降级原因，模块 `warnings` 是整体证据边界，二者含义不同，展示时须分别对待。
- 键名清单 `{keys:[…], values:{…}}` 中的 `keys` 是展示元数据，不计为省略；`values` 中的正数/布尔才是真实计数。诊断输出经过 `validateStageEnvelope` 校验：阶段 `ok !== true`、畸形 issue、敏感字段（`frame/registration/rgba/mask/path/buffer` 等）、`applied!=0`、`identityAccepted:true` 都失败关闭。诊断产物经纯 JSON 深拷贝写入报告，不含原始帧、上下文、路径或时间戳。
- 颜色/取景诊断**只能提示或保守放弃**：不重配准、不给候选重新取景、不修改结构候选/`ranked` 票数、不确认零件身份、不写回模型/照片/锁。即使颜色证据倾向某一候选，也不能据此把结构结论升级为唯一；诊断截断或协议失败只会保守取消唯一建议。
- 独立视角按已登记照片 SHA 与球面近方向双重去重（生产 `prepareContexts` 逻辑），极点与跨 0° 按球面距离处理；不足两个独立视角时给出覆盖提示而非伪可分建议。

相机诊断的具体触发条件、warning code 与字段说明见 `src/core/photos/structure-camera.js` 导出；颜色诊断的预算、弃权条件与字段说明见 `src/core/photos/structure-color.js` 导出。所有诊断均为确定性、有限上界、纯 JSON，合成投影夹具不是实拍成绩。

相机候选越界的方向披露：`views[].clipping.candidateNewSides` / `candidateIncreasedSides` 汇总相对固定基线新增或增大的画幅外方向；`views[].clipping.candidates[].{newOverflowSides,increasedOverflowSides,sideDeltaPixels}` 给出逐候选明细。即使 `extraOffCanvasPixels=0`（总量没有净增），也可能出现新方向（例如基线一侧越界减少、另一侧新增）；应按新方向补留白重拍，但这不是缺件确证。`sideDeltaPixels` 只作逐侧方向披露，角点由总量计一次，不能按侧求和；`candidates=[]` / 空方向列表只表示同侧同量、无额外方向损失，不代表候选完全在画幅内。

### 7.3 可复现命令

在仓库根目录执行（示例模型与照片来自 `.tmp/orca46/E/fixtures/`，仅用于本地验证）：

```bash
# 默认路径（旧行为，无 camera/colorEvidence）
node cli/brickkit.mjs review-structure \
  .tmp/orca46/E/fixtures/remove/model.brick.json \
  --photos .tmp/orca46/E/fixtures/remove/photos.json \
  --dir .tmp/orca46/E/fixtures/remove/photos --max-trials 6

# 扩展路径（追加只读诊断）
node cli/brickkit.mjs review-structure \
  .tmp/orca46/E/fixtures/remove/model.brick.json \
  --photos .tmp/orca46/E/fixtures/remove/photos.json \
  --dir .tmp/orca46/E/fixtures/remove/photos --max-trials 6 --extended --pretty

# 零预算也披露：diagnostics.reason='zero-budget'，候选为空但仍有视角诊断
node cli/brickkit.mjs review-structure \
  .tmp/orca46/E/fixtures/remove/model.brick.json \
  --photos .tmp/orca46/E/fixtures/remove/photos.json \
  --dir .tmp/orca46/E/fixtures/remove/photos --max-trials 0 --extended

# 彩色合成夹具：颜色诊断逐件给出 estimatedColor 或 abstained + reasons
node cli/brickkit.mjs review-structure \
  .tmp/orca46/E/fixtures/coloradd/model.brick.json \
  --photos .tmp/orca46/E/fixtures/coloradd/photos.json \
  --dir .tmp/orca46/E/fixtures/coloradd/photos --max-trials 8 --extended --pretty

# 用法错误（退出 2）：开关带值 / 重复 / 非本命令参数
node cli/brickkit.mjs review-structure ... --extended=true
node cli/brickkit.mjs review-structure ... --extended --extended
node cli/brickkit.mjs review-structure ... --field-constraints '{}'
```

程序 API 示例：

```js
import { reviewStructure } from './src/core/repair/review-structure.js';
const report = await reviewStructure(model, photoSet, catalog, {
  dir: photosDir, modelSha256: sha256, maxTrials: 6, extended: true,
});
```

### 7.4 测试

`node --test test/phase45-cli.test.mjs test/phase46-cli.test.mjs` 覆盖：默认路径字节不变、`--extended` 参数边界、彩色/截断/零预算/冲突/错误输入、诊断协议与敏感字段、诊断只提示不升级结构结论。
