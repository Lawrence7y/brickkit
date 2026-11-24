# `src/core/photo-revise.js` 接口说明（W7 · 下一阶段接线用）

- 版本：`photo-revise@1.0.0`；实现：`src/core/photo-revise.js`（纯离线）；测试：`test/photo-revise.test.mjs`（50 例）
- 上游依据：`docs/development-photo-loop-plan.md` §7（增量五：诊断驱动的有限自动修订）+ §8.2 工作包 W7
- 本文性质：**接线契约**。它只描述本模块已实现且有测试覆盖的行为；不含未实现的 R2/R3，也不含任何分数提升承诺。
- 归属边界：本模块不写 `tools/photo-loop.mjs`、不碰 `src/core/actions-v1/**`、不碰 `core/`、不碰照片与渲染。
- 本版修订：按独立审查 B14–B21 修复（见 §9 对照表）。**审查未放行前不得声称 W7 已验收通过。**

---

## 1. 它做什么 / 不做什么

| | 内容 |
|---|---|
| **做** | 把 `convert-diagnose` 的处方编译成**有界、无坐标**的动作（R1 层厚换件、R4 中央孔洞删除）；逐条提交；逐条严格验收；失败丢弃该条变更并保留归因 |
| **不做** | 不新增零件（无 R2 尺寸增件）、不重建对称布局（无 R3）、不自动修接缝（`seam-disconnected` / `vertical-through-seam` / `cantilever-single-stud` 只作报告项）、不读照片、不渲染、不重跑诊断、不写盘 |
| **不承诺** | 不承诺 diff / gate 分数提升。计划 §7.2(c) 已实测：v10 上 R1 的净收益接近 0（`-0.267` 层全是圆件、`-0.236` 层全板无砖、`3031` 无 4×4 砖等价、`p070` 替换会引入 floating）。本模块给出的是**能力**，不是收益 |

## 2. 五条硬约束（实现里都有对应代码与反例测试）

1. **只用渲染口径的层厚证据**：`layerProfile.profile[band].modelMeanRelWidth > 0 && |thicknessMismatch| >= 0.18`。
   `--no-render` 下 `modelMeanRelWidth` 恒 0（`src/core/photo-convert.js:742`），这类处方**一律** `skipped / no-render-thickness`。
   依据：计划 §7.2(a) 实测 no-render 的 5 条处方全为正（`+0.732…+0.876`），按 `v>0` 触发会把整机薄板换成砖。
2. **只用严格同足印对**：14 对（`STRICT_FOOTPRINT_PAIRS`），运行时按目录逐条核验名字逐字等于 `Brick W x D` / `Plate W x D`、`kind`/`h` 对齐、无 `sideStuds`/`boxes`/`hollow`。
   核验不过的对进 `dropped[]` 并带 `reason`，**不退化成近似匹配**（近似匹配正是 2877/3065/30136/52107/98283 的污染源）。
   **目录必须是合并目录**（见 §3 与 §4.7）。
3. **输出动作绝不含位姿**：只有 `replace` / `detach`，键集合固定为 `{ id, op, target:{partInstanceId}, [color], repair:{...}, note }`。
   没有 `at` / `rot` / `up` / `snot` / `candidateId` / `candidateHash` —— 不手算坐标、不新增件。
4. **模型门禁**：模型含 SNOT 类安装（`up != '+y'` / `snot != 0` / `mount` / 零件级 `subassembly` / **`modules[].subassembly` 的成员**）或含 `mechanisms` 时整体拒绝，`gate` 写明原因，零动作。
   离格/轮类件（`offGrid` / `wheel`）不触发整体门禁，但**自身永不作为换件候选**。
5. **计划与库存不可伪造**：`applyRevisionActions` 只接受带 `planHash` 的计划并复算；`gate` 非空一律零动作；逐条动作按目录与模型**重新推导**语义（见 §5.1）。
   库存 token 必须同时匹配件号与颜色，且 BOM 派生的 token 默认**不可**当备件（见 §5.2、§5.4）。

## 3. 导出面

```js
import {
  REVISE_PROTOCOL, THICKNESS_THRESHOLD, RULES, STRICT_FOOTPRINT_PAIRS,
  modelRevisionHash, strictFootprintPairs, assertMergedCatalog,
  deriveInventory, inventoryDigest, buildRevisionState,
  compilePrescriptionsToActions, planHashOf, revalidatePlanActions,
  applyRevisionActions, reviseFromDiagnosis, summarizeRevision,
} from '../src/core/photo-revise.js';
```

| 导出 | 类型 | 用途 |
|---|---|---|
| `REVISE_PROTOCOL` | `'photo-revise@1.0.0'` | 落盘时写进产物，便于对账 |
| `THICKNESS_THRESHOLD` | `0.18` | R1 门槛，与 `photo-convert.js:1760` 的 `hasThicknessIssue` 同值 |
| `RULES` | `['R1','R4']` | 白名单；本期固定 |
| `STRICT_FOOTPRINT_PAIRS` | `[Brick, Plate][]`（14 项，冻结） | 计划 §7.2(b) 的表本身 |
| `strictFootprintPairs(catalog)` | `{ pairCount, brickToPlate:Map, plateToBrick:Map, dropped[], catalogError, detail }` | 按目录核验后的可用对表（结果按 catalog 对象缓存）。`pairCount===0` 时 `catalogError='catalog-not-merged'` |
| `assertMergedCatalog(catalog)` | 同上；未合并时抛 `Error{code:'catalog-not-merged'}` | 接线方启动自检：**先断言目录已合并**，再谈 R1 |
| `modelRevisionHash(model)` | `sha256 hex` | 修订版本哈希，覆盖：`parts[].{id,part,color,at,rot,up,snot,mount,module,subassembly,subassemblyAnchor}`、`modules[].{id,parent,subassembly}`、`steps`、`meta.allowCollision`、`mechanisms`。**不覆盖**展示性 meta（name/author/createdAt/front/…） |
| `deriveInventory(model, catalog, spare?)` | `[{token,partId,color,state,inModel}]` | BOM 派生（`inModel:true`）+ `spare`（`[{part,color,qty}]`，`inModel:false`）。token 前缀 `stock:` / `spare:` |
| `inventoryDigest(inventory)` | `sha256 hex` | 覆盖 `token\|partId\|color\|inModel\|state` 的库存摘要；补 `actions-v1` stateHash 不含件号/颜色的缺口 |
| `buildRevisionState(model, catalog, opts?)` | `{ ok, inventory?, state?, stateHash?, inventoryDigest?, stats? }` 或 `{ ok:false, code, detail }` | **唯一 hash 来源**：同一份 `inventory` 同时用于 `ctx.stateHash` 与 `request.stateHash` |
| `compilePrescriptionsToActions(model, diagnosis, catalog, opts?)` | 见 §4 | 纯函数编译 |
| `planHashOf(actions, sourceModelHash, gate, attribution?)` | `sha256 hex` | 计划指纹；`compile` 自动填 `plan.planHash`，`apply` 复算比对 |
| `revalidatePlanActions(model, catalog, plan)` | `Map<actionId, reason>` | 逐条重新推导动作语义；空 Map = 全部合规 |
| `applyRevisionActions(model, catalog, plan, opts?)` | 见 §5 | 逐条执行 + 严格验收 |
| `reviseFromDiagnosis(model, diagnosis, catalog, opts?)` | `{ plan, ...applyResult }` | 一步入口（photo-loop 的主调用） |
| `summarizeRevision(result)` | `string` | 一行日志摘要，不参与任何门禁 |

## 4. 编译：`compilePrescriptionsToActions`

```js
const plan = compilePrescriptionsToActions(model, diagnosis, catalog, {
  maxActions: 6,          // 总动作上限（默认 6）
  maxReplacePerBand: 3,   // 单个层带最多换几件（默认 3）
  maxHoleParts: 4,        // R4 单轮最多删几块板（默认 4）
  allowSnotModel: false,  // 仅人工复核可开；默认拒绝
  allowMechanismModel: false,
});
```

### 4.1 返回结构

```js
{
  ok: boolean,                    // actions.length > 0
  protocolVersion: 'photo-revise@1.0.0',
  sourceModelHash: string,        // = modelRevisionHash(model)，执行时用于旧版本检测
  planHash: string,               // = planHashOf(actions, sourceModelHash, gate, attribution)
  rules: ['R1','R4'],
  gate: [],                       // 非空即整体拒绝：'snot-model' | 'mechanism-model' | 'catalog-not-merged'
  catalogError: string|null,       // 目录未合并时 = 'catalog-not-merged'
  actions: [                      // 见 4.2
    { id, op:'replace'|'detach', target:{partInstanceId}, color?, repair, note },
  ],
  skipped: [                      // 见 4.3（含"不确定"）
    { prescriptionIndex, rule, status, reason, band?, yPlates?, detail? },
  ],
  attribution: { [actionId]: {...} },  // 见 4.4
  bands: [                        // 每个层带的判定摘要，供报告
    { prescriptionIndex, band, yPlates, thicknessMismatch, modelMeanRelWidth,
      photoMeanRelWidth, direction, eligible, planned, truncated,
      duplicateTargets? },         // B19：被前序层带占用的实例 id
  ],
}
```

### 4.2 动作形态（固定，不多一个键）

```js
// R1：同足印换件，颜色沿用原实例
{ id: 'r1-b2-p070', op: 'replace',
  target: { partInstanceId: 'p070' },
  color: 31,
  repair: { replacePartId: '3710' },
  note: 'R1 层厚 砖→板 band 2 y[21.6..28.8] v=-0.265' }

// R4：删除孔口板
{ id: 'r4-pc', op: 'detach',
  target: { partInstanceId: 'pc' },
  repair: { detachNodeId: 'pc' },
  note: 'R4 中央孔洞（top）删除板件 pc 3022/15' }
```

`color` 沿用被替换实例的颜色（`applyReplace` 的 `action.color ?? old.color` 语义），避免"换件顺手改色"；
执行侧会**强制校验** `color === 当前实例颜色`（§5.1），改色即 `plan-not-derivable`。

### 4.3 `skipped[].reason` 词表

| reason | status | 含义 |
|---|---|---|
| `snot-model` / `mechanism-model` | `skipped` | 模型门禁命中，整个计划零动作（含 `modules[].subassembly` 成员） |
| `catalog-not-merged` | `skipped` | 目录不是 `mergeCatalogParts` 的结果，14 对严格表全部失效 → 整体拒绝，**不静默零动作** |
| `hole-center-missing` | `skipped` | 有 `orthoHole` 但缺 `center` 结论（**`orthoHole.present` 不是判据**，计划 §7.1/§7.6-7） |
| `hole-region-missing` | `uncertain` | `center.wFrac`/`hFrac` 无效 |
| `model-bounds-missing` | `uncertain` | 模型算不出包围盒 |
| `no-plate-in-hole-region` | `uncertain` | 孔洞区域内没有**整块足印**落在其中的严格板件 |
| `hole-depth-limited` | `skipped` | 孔口下还有更深的板，本轮只删正对孔口的一层（不做穿透开挖） |
| `hole-covered` | `skipped` | 孔口板被压住：拆了会让别的零件失去唯一连接（`detail` 点名会被拆成悬空的件）。与 `apply.js:applyDetach` 同口径，编译期就排除，不产出必败动作 |
| `candidate-budget` | `skipped` | `maxActions`/`maxHoleParts`/`maxReplacePerBand` 截断 |
| `seam-not-auto-repaired` | `skipped` | `prescription.seamBreach === true`，接缝类只作报告项 |
| `non-band-prescription` | `skipped` | 无 `band` 的处方（对称/接缝/尺寸类） |
| `duplicate-band` | `skipped` | 同一 band 的第二条处方 |
| `duplicate-target` | `skipped` | 该层的候选实例已被前序层带（或 R4）选中；同一实例只产生一条动作 |
| `band-evidence-missing` | `uncertain` | 诊断里没有该层的 `layerProfile` 条目，无法确认 `modelMeanRelWidth` |
| `thickness-below-threshold` | `skipped` | `|v| < 0.18` |
| **`no-render-thickness`** | `skipped` | **`modelMeanRelWidth <= 0`：no-render 处方，一律不可执行** |
| `band-range-missing` | `uncertain` | 层带缺有效 `yPlates` |
| `no-eligible-parts` | `uncertain` | 层内没有「严格 Plate/Brick + 存在同足印对件」的零件 |

### 4.4 `attribution[actionId]`

```js
// R1
{ rule:'R1', prescriptionIndex, band, yPlates,
  nodeId, fromPart, toPart, color,
  direction: 'plate-to-brick'|'brick-to-plate',
  signal: { thicknessMismatch, modelMeanRelWidth, photoMeanRelWidth },
  diagnosisIssue: string|null }     // 原始处方文本，截断到 300 字

// R4
{ rule:'R4', prescriptionIndex:null, nodeId, partId, color,
  side: 'top'|'bottom',
  region: { cx, cz, rx, rz },       // 模型包围盒中心 ± 半宽（格）
  signal: { centerPresent:true, wFrac, hFrac, areaRatio, source } }
```

`attribution` 不是日志附件：`planHash` 覆盖其中的 `nodeId/fromPart/toPart/color/side/band/yPlates/region/wFrac/hFrac`，
`detach` 动作还必须在执行侧带 R4 归因才被接受（§5.1）。

### 4.5 R1 的层带判定顺序（实现即此顺序）

1. `prescription.seamBreach` → 跳过；无 `band` → 跳过；重复 band → 跳过。
2. `resolveBand`：先按 `band` 号，退回 `layerRange` 与 `profile[].yPlates` 区间重叠。
3. 层带缺失 → `uncertain / band-evidence-missing`（**不猜**）。
4. `|thicknessMismatch| < 0.18` → 跳过。
5. `modelMeanRelWidth <= 0` → `no-render-thickness`。
6. `partsInBand()`：用 `partBoxes` 的 y 区间求交（`b.y0 < yHigh && b.y1 > yLow`），**不靠 `step`**。
7. 过滤敏感安装（SNOT/挂载/子组件/离格件）、跳过 `usedTargets` 里已被占用的实例（记 `duplicate-target`），
   按方向取严格 Plate 或严格 Brick，查同足印对表。
8. 按 `id` 字典序取前 `maxReplacePerBand` 件，且不超 `maxActions`。

`usedTargets` 是**全局**的（R4 先执行并占用其目标），所以同一实例在一个计划里最多出现一次。
3 片高的砖同时与 `band[1,2]`、`band[2,3]` 相交时，只会被第一个层带选中；第二条带得到 `duplicate-target`
并继续尝试其它未被占用的候选（不会因为一条重复就整带放弃）。

### 4.6 R4 的区域判定

- 中心 = 模型包围盒中心；半宽 `rx = max(0.5, wFrac × spanX / 2)`、`rz = max(0.5, hFrac × spanZ / 2)`。
- 候选必须是**严格 Plate**，且其**整块足印**落在区域内（不是"中心落在区域内"）。
  只判中心会把托住孔洞的大底板（如 6×6 底板的中心恰好等于模型中心）一并删掉——那是拆结构，不是挖孔。
- 只处理**正对孔口的一层**（顶视取最顶、底视取最底），不下挖。
- 表面层再**逐块**做悬空判定：拆掉它会不会让别的零件从「有连接」变成「零连接」（与 `apply.js:applyDetach`
  同一组连接器判据）。会 → `hole-covered` 跳过，不进入动作列表。
- `side` 判定：优先用 `center.source` 对齐 `orthoHole.top/bottom.photoId`。

### 4.7 目录前置（审查 B21 的集成陷阱）

`catalog/parts-ldraw.json` 的零件名是 `"Brick  2 x  4"`（**双空格**），`catalog/parts.json` 才是 `"Brick 2 x 4"`。
单独传 `parts-ldraw` 会让 14 对严格表**全部核验失败**：`pairCount:0, dropped:14`，R1 永远无动作而**不报错**。

本模块的处理：

1. `compilePrescriptionsToActions` 在 `pairCount===0` 时把 `'catalog-not-merged'` 放进 `gate`，返回 `catalogError`，零动作。
2. 接线方应**在启动时**直接 `assertMergedCatalog(cat)`，让问题在进程启动就暴露。

正确的目录构造（与 `cli/brickkit.mjs:37-40` 同口径）：

```js
import { mergeCatalogParts } from '../src/core/core.js';
const cat = {
  parts: mergeCatalogParts(
    readJSON('catalog/parts-ldraw.json').parts,
    readJSON('catalog/parts.json').parts,
  ),
  colors: readJSON('catalog/colors.json').colors,
};
assertMergedCatalog(cat);   // pairCount 必须为 14
```

## 5. 执行：`applyRevisionActions`

```js
const result = applyRevisionActions(model, catalog, plan, {
  repairMode: true,        // false → 全部 repair-not-allowed
  inventory: undefined,     // 显式库存（数组）。空数组 = 拒绝，不回退 BOM
  spare: [{ part:'3710', color:31, qty:3 }],  // inventory 未给时的备件补充
  allowBomStock: false,     // true 才允许把模型自身 BOM 的件当备件（默认拒绝）
  expectedStateHash: undefined,        // 调用方手里的权威 hash；与重算不符 → 拒绝
  expectedInventoryDigest: undefined,  // 库存摘要；与重算不符 → 拒绝（补 stateHash 不含件号/颜色的缺口）
  taskId: 'photo-revise',
  mainRootNodeId: undefined,
});
```

### 5.1 计划完整性 + 单条动作的六道关

**前置（整个计划级，任一不过即零变更）：**

| 检查 | 不过的结果 |
|---|---|
| `plan.gate.length > 0` | 全部动作 `plan-gated`（compile 的"整体拒绝"语义被执行侧复现） |
| `plan.planHash` 缺失 | 全部 `plan-hash-missing` |
| `planHashOf(actions, sourceModelHash, gate, attribution)` ≠ `plan.planHash` | 全部 `plan-tampered` |
| `plan.sourceModelHash !== modelRevisionHash(model)` | 全部 `stale-model-version` |
| `opts.inventory` 不是数组 | 全部 `inventory-invalid` |
| 库存为空 | 全部 `inventory-empty` |
| `expectedStateHash` 与重算不符 | 全部 `state-hash-mismatch` |
| `expectedInventoryDigest` 与重算不符 | 全部 `inventory-digest-mismatch` |

顺序保证：`gate` → `planHash` → **`stale-model-version`** → 逐条语义 → 库存。旧模型被改时先报
`stale-model-version`，而不是笼统的 `plan-not-derivable`（否则调用方会误以为计划被伪造）。

**逐条语义重新推导（`revalidatePlanActions`）**——只拒越权的那条，其余合规动作仍可继续：

| 动作 | 必须满足 |
|---|---|
| 任意 | `op ∈ {replace, detach}`；`target.partInstanceId` 指向当前模型里存在的实例 |
| `replace` | 当前零件是**严格 Brick 或严格 Plate**；`repair.replacePartId` 必须是 14 对表里的**对手件**；`color`（若给）必须等于当前实例颜色；`up === '+y'` 且 `snot === 0` |
| `detach` | 当前零件是**严格 Plate**；必须有 `plan.attribution[actionId]` 且 `rule === 'R4'`、`nodeId` 与目标一致 |

**单条动作的六道关（任一不过即 `rejected` 且该条 `_workingModel` 丢弃）：**

1. **重算状态**：每次都 `buildRevisionState(当前模型, 同一份库存)`；`state` 用深拷贝传给 `applyActions`
   （`apply.js:108-113` 的原地改写不会污染本模块）。
2. **显式占库存**：`replace` 从当前库存里挑一件 `partId === replacePartId && color === 目标实例颜色 && state !== 'consumed'`
   且 `inModel !== true`（除非 `allowBomStock:true`）的 token 写进 `inventoryToken`。
   这填补了 `apply.js:649-652` "完全没有该件号记录就跳过库存门禁"的缺口（计划 §7.3-2）。
3. **`applyActions` 提交**：`ctx.stateHash` 与 `request.stateHash` 写同一个重算值；失败 → `apply-rejected`，
   `diagnostics` 保留引擎原始 code（`collision` / `detach-orphans-parts` / `replace-disconnected` …）+ `rolledBack`。
4. **形状复核**（`mutationMatches`）：`replace` 必须件数不变、目标件号已换、`at/rot/up/snot/color` 与旧值一致；
   `detach` 必须只少目标件、没有删掉无关件。异常 → `unexpected-mutation`。
5. **hash 复核**：提交后的模型 + 提交后的库存必须重算出 `apply.stateHashAfter`，否则 `hash-mismatch-after-commit`。
6. **严格验收**：`validate(model, cat, { seamAudit:true, motionAudit:true })` 必须 **0 error 且无新增 warning**
   （多重集差，按 `code|parts` 计数）。
   不过 → `rejected-postvalidate`，附 `postValidate:{errors, newWarnings[]}` 与 `discardedWorkingModel:true`。
   依据：`apply.js:272-279` 的 `commitToClient` 已回写 `ctx.state` 且不提供回滚（计划 §7.3-5），
   所以**回退只能靠不采纳 `_workingModel`**。

### 5.2 返回结构

```js
{
  protocolVersion, ok,                       // ok = status ∈ {'applied','partial'}
  status: 'applied'|'partial'|'rejected'|'no-action',
  changed: number,                           // = applied.length
  model, before,                             // 当前结果 / 原始入参（均为深拷贝）
  applied: [{ actionId, op, attribution, stateHashBefore, stateHashAfter, postValidate, note }],
  rejected: [{ actionId, op, status:'rejected', code, detail, diagnostics:[{code,msg}],
               rolledBack?, postValidate?, discardedWorkingModel? }],
  skipped, attribution,                      // 原样透传计划里的
  gate, catalogError,                        // 透传计划的模型门禁/目录问题
  sourceModelHash, planHash,
  stateHashBefore, stateHashAfter,           // 都来自 buildRevisionState（重算，非调用方传入）
  inventoryDigestBefore, inventoryDigestAfter,  // 库存摘要（B18）
  inventory, inventorySource,                // 'bom' | 'bom+spare' | 'explicit'
  plan,
}
```

### 5.3 `rejected[].code` 词表

| code | 触发 |
|---|---|
| `plan-gated` | `plan.gate` 非空（模型被门禁拒绝，却仍带动作） |
| `plan-hash-missing` | 计划没有 `planHash`（不是 `compile` 的产物） |
| `plan-tampered` | 复算 `planHash` ≠ 声明值（动作或归因被改） |
| `stale-model-version` | `plan.sourceModelHash !== modelRevisionHash(当前模型)` |
| `plan-not-derivable` | 逐条语义核验不过（非严格同足印对手件 / 改色 / detach 非板 / 缺 R4 归因 / SNOT 目标） |
| `repair-not-allowed` | `opts.repairMode === false` |
| `inventory-invalid` | `opts.inventory` 不是数组，或记录缺 `token`/`partId`，或 token 重复 |
| `inventory-empty` | 库存为空（计划 §7.6-5 明确要求拒绝） |
| `state-hash-mismatch` | `opts.expectedStateHash` 与「当前模型 + 库存」重算值不符（含伪造 hash） |
| `inventory-digest-mismatch` | `opts.expectedInventoryDigest` 与重算摘要不符（同 token 不同件/色） |
| `inventory-bom-not-spare` | 只有模型自身 BOM（`inModel:true`）的同件号同色零件，未开 `allowBomStock` |
| `inventory-color-mismatch` | 库存里有该件号但颜色都不等于目标实例颜色 |
| `inventory-insufficient` | 库存里根本没有该件号可用 token |
| `apply-rejected` | `applyActions` 拒绝；`diagnostics` 保留引擎原始原因 |
| `unexpected-mutation` | 提交后的模型形状与动作语义不一致 |
| `hash-mismatch-after-commit` | 提交后重算 hash ≠ `apply.stateHashAfter` |
| `rejected-postvalidate` | 提交后 validate 有 error 或新增 warning |

**语义保证**：任何 `rejected` 的动作都不改变返回的 `model` 与 `inventory`；
`stateHashAfter === stateHashBefore` 当且仅当本次零变更。

### 5.4 库存语义（B17/B18）

- `deriveInventory` 把所有可用件都记进库存，但用 `inModel` 区分来源：
  - `stock:*`（BOM 派生）→ `inModel: true`，**不是备件**；
  - `spare:*`（调用方给）→ `inModel: false`，**是备件**。
- `replace` 默认只消费 `spare:` token。理由：模型里已经装着的那件不能"换到别处"——
  否则模型自带 1 件 3001 就能把任意 3020 换成 3001，模型变成 2 件 3001 而库存里那件被标 `consumed`，账实不符。
- `allowBomStock: true` 是显式逃生门（保留旧能力），但必须由调用方主动开启，且会记录在 `inventorySource`/摘要里。
- token 必须**件号与颜色同时匹配**；`applyReplace` 只查 partId（`apply.js:640-646`），所以颜色这一层只能由本模块守住。
- `inventoryDigest` 覆盖 `token|partId|color|inModel|state`：`actions-v1` 的 stateHash 只覆盖 `[token, state]`
  （`state.js:127`），两份「同 token 不同件/色」的库存会算出同一个 stateHash。接线方应把
  `expectedInventoryDigest` 与 `expectedStateHash` **一起**传，否则 hash 对账不完整。

## 6. 接线方式（下一阶段 `tools/photo-loop.mjs` 的 `revise` 阶段）

```js
import { mergeCatalogParts } from '../src/core/core.js';
import {
  reviseFromDiagnosis, summarizeRevision, assertMergedCatalog,
  buildRevisionState,
} from '../src/core/photo-revise.js';

const cat = {
  parts: mergeCatalogParts(readJSON('catalog/parts-ldraw.json').parts, readJSON('catalog/parts.json').parts),
  colors: readJSON('catalog/colors.json').colors,
};
assertMergedCatalog(cat);            // 未合并 → 立刻抛 catalog-not-merged，而不是静默无动作

const diagnosis = JSON.parse(fs.readFileSync(path.join(runDir, 'diagnose.json'), 'utf8'));
// 关键前置：诊断必须带渲染口径。no-render 产物跑本模块只会得到 no-action。
const spare = opts.stock || [];      // 仓库/待用件（真正的新件）
const pre = buildRevisionState(model, cat, { spare });
const res = reviseFromDiagnosis(model, diagnosis, cat, {
  spare,
  taskId: runId,
  expectedStateHash: pre.ok ? pre.stateHash : undefined,
  expectedInventoryDigest: pre.ok ? pre.inventoryDigest : undefined,
});

if (res.changed > 0) {
  fs.copyFileSync(currentModelPath, path.join(runDir, `before-${n}.brick.json`)); // 唯一回退手段
  fs.writeFileSync(currentModelPath, JSON.stringify(res.model, null, 2) + '\n');
}
fs.writeFileSync(path.join(runDir, 'revise.json'), JSON.stringify({
  protocolVersion: res.protocolVersion, status: res.status, changed: res.changed,
  gate: res.gate, catalogError: res.catalogError,
  sourceModelHash: res.sourceModelHash, planHash: res.planHash,
  stateHashBefore: res.stateHashBefore, stateHashAfter: res.stateHashAfter,
  inventoryDigestBefore: res.inventoryDigestBefore, inventoryDigestAfter: res.inventoryDigestAfter,
  applied: res.applied, rejected: res.rejected, skipped: res.skipped,
  attribution: res.attribution,
}, null, 2) + '\n');
logger.info(summarizeRevision(res));
```

接线方必须记住的四点：

1. **`before-<n>.brick.json` 是唯一回退手段**：`applyActions` 的 `undo` 只在同一批次内有效（`apply.js:207-208`，计划 §7.3-6）。
2. **不要复用一份旧的 `stateHash` / `inventoryDigest`**：本模块内部每次重算；调用方只在需要核对时传
   `expectedStateHash` + `expectedInventoryDigest`（两个一起传才有完整对账）。
3. **每轮修订后要重新诊断**（层厚已变）。本模块不重跑 `convert-diagnose`，也不缓存照片证据。
4. **`spare` 必须真实**：不传 `spare` 时模型自身 BOM 的件号**不能**当备件，所以"板换砖"会得到
   `inventory-bom-not-spare` 而不是悄悄装上第二件同型号零件。

## 7. 已知边界（属实，不要当成 bug）

- **v10 上 R1 的净收益≈0**：真实 `out/handoff-v1/diagnose.v10.json` 编译出 3 条 `3010→3710`（band 2），
  配齐同色 spare 后每条提交都被 `rejected-postvalidate` 打回（1E `floating` + 12W），与计划 §7.2(c) 的实测一致。
  这说明"逐条严格验收"的闸门是有效的，不是实现失败。
- **R4 的阳性夹具必须构造**：真实 v10 的 `orthoHole.center.present === false`（`reason: 'edge-connected-background'`），
  所以测试用受控夹具；真实运行时要等诊断给出 `center.present === true`。
- **不做穿透开挖**：`hole-depth-limited` 是刻意的保守策略（收益不明 → 无动作）。
- **模型门禁是"整体拒绝"**：SNOT/机关/含子组件模块的模型连"看起来安全的那几层"也不修，
  避免在无法验证的骨架上微调。真实模型实测：`examples/cottage.brick.json` 与
  `examples/mecha.reconstructed.brick.json` 都因 `mechanism-model` + `snot-model` 整体拒绝；
  只有 `examples/lantern.reconstructed.v10.brick.json` 通过门禁（3 条 R1 动作）。
- **`planHash` 是完整性、不是真实性**：任何人可用 `planHashOf` 重算。真正的防伪是
  `revalidatePlanActions` 的语义重推导（§5.1），它不依赖任何调用方声明。

## 8. 定向验证（本会话实跑）

```bash
node --test test/photo-revise.test.mjs
# → # tests 50 / # pass 50 / # fail 0

node --test test/photo-convert.test.mjs    # 相邻模块无回归
# → # tests 41 / # pass 41 / # fail 0

node --test test/render-state.test.mjs     # 引擎侧无回归
# → # tests 15 / # pass 15 / # fail 0
```

真实数据手工核证（非测试断言，仅记录）：

| 输入 | 结果 |
|---|---|
| `examples/lantern.reconstructed.v10.brick.json` + `out/handoff-v1/diagnose.v10.json`（+ 同色 `spare` 3710×3） | `gate=[]`、3 条 `r1-b2-p070/p071/p072` → `rejected changed=0 rejected=3 [rejected-postvalidate] skipped=4`，返回 model 与入参逐字节相同 |
| 同一模型 + `diagnose.v10.norender.json` | `no-action changed=0 rejected=0 skipped=5`，全部 `no-render-thickness` |
| `examples/cottage.brick.json` + 同一诊断 | `gate=["mechanism-model","snot-model"]`、零动作 |
| `examples/mecha.reconstructed.brick.json` + 同一诊断 | `gate=["mechanism-model","snot-model"]`、零动作 |

未运行（不在本切片范围）：全量 `npm test`、`npm run test:all`、`tools/photo-loop.mjs`（W5 归属）、任何渲染/照片流程。

## 9. 审查反馈（B14–B21）修复对照

| 编号 | 审查指出的问题 | 本版修复 | 回归用例 |
|---|---|---|---|
| **B14** | `p.subassembly` 计数为 0，`modules[].subassembly` 成员不触发门禁 | `makeSensitiveCheck(model)` 用 `moduleMap + subOfModule(partModule(p))` 沿 parent 链判定；成员一律敏感安装 → `snot-model` 整体拒绝 | `[W7][B14]` ×2（直接成员 + 祖先链成员） |
| **B15** | `modelRevisionHash` 不吃 `steps/modules/meta.allowCollision/p.module/p.subassembly` | 哈希扩展到 6 类结构语义字段（保留展示性 meta 不入哈希） | `[W7] 版本哈希覆盖结构语义`（逐项断言）+ 原 `[W7] 反例：计划生成后模型被改` |
| **B16** | `applyRevisionActions` 不校验计划：白名单/严格表/颜色/gate 都能绕过 | ① `plan.gate` 非空 → `plan-gated`；② `planHash` 必填 + 复算；③ `revalidatePlanActions` 逐条语义重推导（严格对手件 / 颜色沿用 / detach 必须 R4 板）；④ `compile` 输出 `planHash` | `[W7][B16]` ×5（非严格换件 / 改色 / detach 圆砖 / gate+hash 缺失+篡改 / 混合合规） |
| **B17** | 无 spare 时消费 BOM token「凭空换件」 | `deriveInventory` 标 `inModel:true`；`isReplaceStock` 只认 `spare:`（或显式 `allowBomStock:true`）；新 code `inventory-bom-not-spare` | `[W7][B17]`（拒绝 + 显式逃生门 + spare 正常路径） |
| **B18** | 库存哈希不含 partId/color；红件顶替灰件 | 新增 `inventoryDigest`（覆盖 token/partId/color/inModel/state）+ `expectedInventoryDigest`；选 token 时件号与颜色同时匹配，新 code `inventory-color-mismatch` | `[W7][B18]` ×2（摘要区分性 + stateHash 相同但 digest 不同；颜色不符） |
| **B19** | 同一实例被多个层带重复选中 | 计划级 `usedTargets`（R4 先占用），后续层带跳过并记 `duplicate-target`，仍继续选其它候选 | `[W7][B19]`（3 片高砖跨两带） |
| **B20** | R4 会选中被非板件压住的板，随后必被 `detach-orphans-parts` 拒绝 | 表面层逐块做与 `applyDetach` 同口径的悬空判定 → `hole-covered` 在编译期排除；执行侧仍保留引擎拒绝作双保险 | `[W7] R4 孔口被压住`（编译期跳过 + 强行提交仍被拒）+ `[W7][B20]`（不误伤正常孔口） |
| **B21** | 未合并目录让 14 对严格表静默失效 | `strictFootprintPairs` 返回 `catalogError='catalog-not-merged'` + `detail`；`compile` 把它放进 `gate` 整体拒绝；新增导出 `assertMergedCatalog` | `[W7][B21]`（未合并 → gate + 零动作 + assert 抛错） |

**未在本切片修复（不属于 W7 的文件）**：`src/core/actions-v1/state.js:127` 的 stateHash 仍不含 partId/color；
本模块用 `inventoryDigest` 在本地补上这一层，但引擎侧的门禁缺口依旧存在，应由 actions-v1 的 owner 决定是否修。
