# `general-visibility`：自动可见件识别与保护

> 内核：`src/core/repair/visibility.js`（纯函数、零 I/O）
> 命令行：`tools/visible-parts.mjs`
> 测试：`test/general-visibility.test.mjs`、`test/general-visibility-cli.test.mjs`
> 下游消费者：`src/core/repair-visible.js` / `tools/repair-visible.mjs`（锁定证据件）

本模块回答一个问题：**在一份模型自身的六个正交视角里，哪些零件能被看见**，
并把答案整理成 `repair-visible` 直接可用的**锁定集合**——看得见的件与判不准的件一律锁死，
只有被几何证明「六个方向都被严实挡住」的件才允许修复器移动或删除。

---

## 1. 它解决什么问题（以及它不解决什么）

### 解决

`repair-visible` 的「锁定证据件」原本只能靠人工指定（`--lock p12,p31`）。人工点名有两类失败：
漏点（把照片里明明看得见的件交给删除候选）与多点（整模型锁死，工具变成空转）。
本模块把这件事变成**可复算的几何判定**，并且**默认保守**：

| 档位 | 判定 | 是否进锁定集合 |
|---|---|---|
| `visible` | 至少一个视角里，本件是最前件（无并列）且正面像素 ≥ `minPixels` | ✅ 锁 |
| `uncertain` | 露边 / 并列遮挡 / 亚像素 / 缺件 / 目录 schema / 姿态未解算 / 退化栅格 | ✅ 锁（保守） |
| `hidden` | 所有视角都被别的零件严实挡在前面，且自身投影覆盖 ≥ `minPixels` | ❌ 不锁（唯一可动的一档） |

「判不准 = 锁」是刻意的：锁定错了只让修复器少一个候选（还能人工放开），
放开错了会直接把可见特征删掉——两个错误不等价。

### **不**解决（边界，必须先读）

- **不读照片、不做像素分割、不跑视觉模型。** 输入只有模型几何与目录尺寸。
  结论是「**该模型自身几何在六个正交视角下的深度遮挡结论**」，
  **不是**「这张实拍照片里那件一定看得见」，更不是「实物可见性证据」。
  照片侧的可见性归 `brickkit diff` / `check-observations`，两者不可互相冒充。
- **不判断「应该改什么」。** 它只产出锁定集合，候选生成与门禁全在 `repair-visible` 里。
- **不替代 `validate`。** 几何是否合法（零穿模/无悬空/扣合成立）由 `brickkit validate` 判；
  本模块默认接受你给的几何，只在给定几何上判「看不看得见」。唯一例外是解不出几何的件，
  它们不会被判成 `hidden`（见第 6 节）。

---

## 2. 用法

### 命令行

```bash
# 只读识别：报告打到 stdout，不写任何文件
node tools/visible-parts.mjs examples/cottage.brick.json --pretty

# 只要锁定 ID（脚本里最好用的一档）
node tools/visible-parts.mjs examples/cottage.brick.json --ids-only

# 写锁定文件（格式与 repair-visible 的 --lock-file 逐字兼容）
node tools/visible-parts.mjs examples/cottage.brick.json --lock-out out/cottage.locks.json

# 写完整报告
node tools/visible-parts.mjs examples/cottage.brick.json --report out/cottage.visibility.json

# 合并人工指定的锁定证据件
node tools/visible-parts.mjs m.brick.json --lock p12,p31 --lock-file more-locks.json

# 显式视角 / 栅格 / 阈值
node tools/visible-parts.mjs m.brick.json --views "0,0;90,0;180,0;270,0" --resolution 96 --min-pixels 6
```

### 参数

| 参数 | 默认 | 说明 |
|---|---|---|
| `--resolution <n>` / `<WxH>` | `128` | 栅格边长；每边 `16..256`，超出即 `RangeError`（纯 CPU 光栅必须有界） |
| `--min-pixels <n>` | `4` | 判 `visible` 所需的「最前且不并列」像素数；`< 1` 直接拒绝 |
| `--views <list>` | 六面 | 分号分隔的 `az,el`，例 `"0,0;90,0;180,0;270,0;0,89.9;0,-89.9"` |
| `--pad <n>` | `0.08` | 画面留边比例 `0..0.5`（与 `cpu-raster` 一致） |
| `--lock <id,...>` | 无 | 手工锁定件，可重复给多次 |
| `--lock-file <path>` | 无 | `["p1"]` 或 `{ "locked": ["p1"] }`（与 `repair-visible` 同口径） |
| `--lock-out <path>` | 无 | 写锁定文件（`{ format, version, source, counts, locked }`） |
| `--report <path>` | 无 | 写完整报告 |
| `--force` | 关 | 允许覆盖已存在的**非输入**文件 |
| `--ids-only` | 关 | 只按行打印锁定 ID |
| `--pretty` | 关 | 美化 JSON |

### 退出码

| 码 | 含义 |
|---|---|
| `0` | 识别完成（给了 `--report` / `--lock-out` 时表示已落盘） |
| `2` | 参数/输入/写盘路径被拒（用法错误、模型读不出、`--lock-out` 与输入同路径、父目录不存在…） |

写盘护栏完全复用 `tools/repair-visible.mjs` 的 `checkOutputPath`：
拒绝覆盖输入模型、拒绝 `--report` 与 `--lock-out` 指向同一路径、目标已存在必须 `--force`、
父目录必须已存在（不偷偷 `mkdir`）。

### 可编程接口

```js
import { detectVisibleParts, visibilityLocks } from './src/core/repair/visibility.js';

const result = detectVisibleParts(model, catalog, {
  views: [{ az: 0, el: 0 }, { az: 0, el: 89.9 }],   // 省略 = 六面
  minPixels: 4,
  resolution: 128,                                   // 或 { w: 128, h: 96 }
});

result.visibleIds;    // string[]  按模型件序
result.hiddenIds;     // string[]
result.uncertainIds;  // string[]
result.perPart;       // Record<id, PartVisibility>（见第 5 节）
result.views;         // [{ az, el }]，与入参回显

// 锁定集合：visible ∪ uncertain，去重、按模型件序稳定排序
const locked = visibilityLocks(result);

// 合并调用方自己的手动锁（同一套去重与排序）
const merged = visibilityLocks(result, { extra: ['p12', 'p31'] });
```

`detectVisibleParts` 是**同步**函数，不读文件、不联网、无随机、无时间戳；
输入 `model` / `catalog` / `opts` 一律只读，连续调用同一份输入得到逐字节相同的报告。

### 单视角逐像素归属

需要把像素映射回零件时，可显式调用同步 API；只有这条调用才分配逐像素缓冲，不会增大默认报告或 CLI 输出：

```js
import { projectVisibleOwners } from './src/core/repair/visibility.js';

const { w, h, owners, ids, mask } = projectVisibleOwners(model, catalog, {
  az: 0, el: 0,       // 缺省 0 / 0；方位角/俯仰角，单位为度
  w: 128, h: 96,      // 缺省各为 128；宽与高分别指定，支持非方形
  pad: 0.08,          // 缺省 0.08；投影边界外额外留出的比例，范围 0..0.5
});
```

- 返回 `{ w, h, owners, ids, mask }`。`owners` 为 `Int32Array(w*h)`：零基 `ids` 下标表示唯一最近件，`-1` 表示背景，`-2` 表示最近深度并列；`ids` 是对应字符串零件 ID；`mask` 为 `Uint8Array(w*h)`，前景（包括并列）为 `1`、背景为 `0`。
- 像素按行优先排列，`i = py * w + px`；`px` 向画面右、`py=0` 是画面顶行。正交相机中 `az=0` 从世界 `+z` 看向原点（画面左为 `-x`、右为 `+x`），`90` 从 `+x` 看，`180` 从 `-z` 看，`270` 从 `-x` 看；正 `el` 从上方看，负 `el` 从下方看，`|el| >= 89.9` 会夹到 `89.9`。
- 相机按请求的 `w/h` 宽高比适配模型投影边界，再应用 `pad` 留边；非方形尺寸会按实际比例缩放取景。宽高必须是 `16..256` 的整数，且总像素不超过 `65536`。
- 归属复用同一套实体盒、静态斜装/机关默认姿态与深度并列结算。逐件 `owners === index` 的像素数等于对应单视角 `detectVisibleParts(...).perPart[id].views[0].frontPixels`；未能解析几何的件不进入 `ids`。

---

## 3. 判定口径（每一档怎么来的）

### 3.1 深度归属：三遍法，不用单 z-buffer

可见性需要知道「每个像素上最前面的是谁」，而这件事有并列。单 z-buffer 只能记住一个赢家，
**第二、第三名会被丢掉**：三件完全同位时，第三件会因为「像素全被挡住」被误判成 `hidden`，
而 `hidden` 恰好是本模块唯一允许修复器动手的档位——这种假阴性等于把可见零件交给删除候选。

所以单视角走三遍：

1. **全局最近深度** `maxDepth[i]`：所有零件所有面的深度最大值（正交投影下深度越大越靠前）。
2. **达成计数** `achieve[i]`：每个零件在该像素上是否也达到了全局最近深度（容差 `depthEps`），
   达成者计数 +1；同一遍统计每个零件的投影覆盖 `coverage`（与遮挡无关）。
3. **归属结算**：`achieve[i] === 1` → 该件记 `frontPixels`（唯一达成，真的看见）；
   `achieve[i] ≥ 2` → 每个达成者都记 `tiePixels`，**谁也不记** `frontPixels`（并列，判不准）。

`depthEps` = 该视角深度跨度的 `0.4%`（下限 `1e-6` 米制格）。它远小于一片（0.4 格）的 1/10，
所以「前后错开一截的两件」不会被误判成并列，而「完全同位/共面重合」必定落进并列。

三个量之间恒有 `footprintPixels = frontPixels + tiePixels + 被遮挡像素`（同一视角内）。

### 3.2 分档规则（顺序即优先级）

```
几何解不出来              → uncertain（missing-part / part-schema / no-geometry / pose-unresolved）
所有视角都退化            → uncertain（empty-frame）
max(front) ≥ minPixels    → visible   （frontmost）
0 < max(front) < minPixels→ uncertain （edge-exposed，露边）
max(tie) > 0              → uncertain （occlusion-tie，并列遮挡）
max(footprint) ≥ minPixels→ hidden    （fully-occluded）
其余                      → uncertain （sub-pixel，亚像素）
```

两处刻意的保守：

- **`hidden` 需要正面证据**：投影覆盖必须 ≥ `minPixels`。一个在画面上只有 1～2 个像素的零件
  既证明不了「看得见」也证明不了「看得见地看不见」，只能进 `uncertain`（`sub-pixel`）。
- **`visible` 不接受并列**：并列像素只进 `tiePixels`，见上一节。

### 3.3 视角

默认六面正交，方位角沿用 BrickKit 惯例（与 `brickkit render --az` 一致）：

| `az` | 从哪看 | | `el` | 从哪看 |
|---|---|---|---|---|
| `0` | `+z`（正面；画面左 `-x`、右 `+x`） | | `89.9` | 正上（顶视） |
| `90` | `+x`（右侧） | | `-89.9` | 正下（底视） |
| `180` | `-z`（背面） | | `0` | 水平 |
| `270` | `-x`（左侧） | | | |

`|el| ≥ 89.9` 会夹到 `89.9`（与 `cpu-raster.computeModelOrthoProjection` 同一夹取，避免相机基退化）。

> **分辨率与 `minPixels` 是同一个旋钮的两头。** 像素阈值天然尺度相关：同一个模型在 128² 下
> 露出 2～3 个像素的小件会落进 `edge-exposed`（保守、仍锁），在 256² 下就变成 `frontmost`。
> 实测 `examples/60239.brick.json`（91 件）：128² 时 `visible 78 / hidden 12 / uncertain 1`，
> 256² 时 `visible 79 / hidden 12 / uncertain 0`（边缘那块薄板从 `edge-exposed` 变成 `frontmost`）。
> **两档都不错，但不要拿不同分辨率的两份报告互相比阈值**；要严格时固定 `--resolution`。

---

## 4. 几何来源：全部复用，不另立判据

| 需要的东西 | 复用谁 | 备注 |
|---|---|---|
| 零件实体多盒 | `core.partBoxes` | 多盒/空心/支架竖臂/斜面台阶/拱洞/SNOT 六向/实例 `pose` 全在里面 |
| 静态斜装与机关默认角 | `geom/angled-subassembly.js` 的 `isAngledRestSpec` + `transformBoxesToObbs` + `obbToAabb` | 旋转数学不复制 |
| 姿态角度取值 | `mechanism-pose.initialJointValue` | `pose > default > restAngle > range[0]`，与查看器/图纸「屏幕 = 几何校验」同一条链 |
| 相机与像素投影 | 与 `cpu-raster.computeModelOrthoProjection` 逐字同源 | 由测试与 `projectModelBoxesOrtho` 的 mask 逐像素对账钉住 |
| 锁定集合语义 | `repair-visible.resolveLocks` / `LOCK_REASONS` | `locked` = 不删、不换色、不移动 |
| 目录合并、写盘护栏 | `tools/repair-visible.mjs` 的 `loadRepoCatalog` / `catalogForModel` / `checkOutputPath` | 直接 import，不复制 |

### 为什么「机关角」取 `initialJointValue` 而不是只取 `restAngle`

`validate` 是用 `restAngle` 判零穿模的（`_restObbs`），而**屏幕**上的姿态口径是
`initialJointValue(mech)`（`pose > default > restAngle > range[0]`）。可见性问的是
「屏幕上能不能看见」，所以角度取显示口径；没有 `pose`/`default` 时两者数值相同，
也就是 `validate` 判几何的那个姿态。`subassemblies[].restAngle` 走同一套变换。

声明了非零角却缺合法 `pivot`/`axis` 的机关/子组件，其零件**不会**用装配态几何冒充，
一律归 `uncertain`（`pose-unresolved`）。

---

## 5. 报告字段

`detectVisibleParts` 返回（`format: "brickkit-visible-parts"`、`version: "1.0"`）：

| 字段 | 类型 | 说明 |
|---|---|---|
| `visibleIds` / `hiddenIds` / `uncertainIds` | `string[]` | 三档，均按**模型件序**（不是字典序） |
| `perPart` | `Record<id, object>` | 逐件明细，键序 = 模型件序 |
| `views` | `{az,el}[]` | 与入参回显 |
| `counts` | `{parts,visible,hidden,uncertain}` | 恒有 `visible+hidden+uncertain === parts` |
| `settings` | `{minPixels,resolution,pad,views,tieEpsRatio}` | 本次判定的实际参数 |
| `degenerateViews` | `{az,el}[]` | 一个像素都没画出来的视角（不参与 `hidden` 判定） |
| `approximations` | `string[]` | 用了「旋转后外接 AABB」等近似的逐件记录 |
| `notes` | `string[]` | 本次结论的自解释（含「不是照片分割」的边界声明） |

`perPart[id]`：

```jsonc
{
  "id": "p008",
  "part": "3005",
  "index": 7,                 // 在 model.parts 里的下标（稳定排序的依据）
  "status": "hidden",         // visible | hidden | uncertain
  "reason": "fully-occluded", // 见下表
  "reasonLabel": "所有视角均被其它零件严实遮挡",
  "poseId": null,             // 命中的机关/子组件 id（无则 null）
  "detail": null,             // part-schema 时的原始错误
  "frontPixels": 0,           // max over views：唯一达成最近深度的像素
  "tiePixels": 0,             // max over views：并列遮挡像素
  "footprintPixels": 252,     // max over views：投影覆盖（与遮挡无关）
  "visibleRatio": 0,          // frontPixels / footprintPixels
  "bestView": null,           // 正面像素最多的视角
  "boxes": 1,                 // 实体多盒个数
  "views": [                  // 逐视角原始计数（审计用）
    { "az": 0, "el": 0, "frontPixels": 0, "tiePixels": 0, "footprintPixels": 252 }
  ]
}
```

`reason` 全部取值（`VISIBILITY_REASONS`，中文名见 `REASON_LABELS`）：

| `reason` | 档位 | 含义 |
|---|---|---|
| `frontmost` | visible | 至少一个视角里是最前件且像素达标 |
| `fully-occluded` | hidden | 所有视角都被严实遮挡（且投影面积够大） |
| `edge-exposed` | uncertain | 露边：有正面像素但少于 `minPixels` |
| `occlusion-tie` | uncertain | 并列遮挡：同位深度，归属判不准 |
| `sub-pixel` | uncertain | 六个视角投影覆盖都太小，既不能证明可见也不能证明被藏住 |
| `missing-part` | uncertain | 件号不在目录里 |
| `part-schema` | uncertain | `partBoxes` 抛错（目录 schema 缺陷 / pose 未登记） |
| `no-geometry` | uncertain | `occupies:false` 或解析出 0 个实体盒 |
| `pose-unresolved` | uncertain | 机关/子组件声明了非零角但 `pivot`/`axis` 不合法 |
| `empty-frame` | uncertain | 退化栅格：所有视角都没画出任何像素 |

---

## 6. 保守性与已知局限（诚实声明）

1. **AABB 近似**：遮挡判定用零件的世界 AABB（多盒仍是盒），不是真实网格。
   对斜面/拱/支架这类目录盒本身已是保守近似的件，`hidden` 结论只可能「多判隐藏」而不会漏判，
   因此 `hidden` 额外要求「投影覆盖 ≥ `minPixels`」且「没有任何视角落在并列区间」。
2. **旋转件的外接 AABB**：静态斜装/机关角通过 `obbToAabb` 取外接盒，比真实斜件略胖（只会多挡），
   逐件记在 `approximations` 里。
3. **缺件/目录异常不遮挡别人**：解不出几何的件既不参与栅格，也不去遮挡别的件。
   这会让别的件偏「更可见」→ 多锁，是安全方向。
4. **退化视角不参与 `hidden`**：某视角一个像素都没画出来时只记进 `degenerateViews`；
   全部视角都退化时**全体** `uncertain`（`empty-frame`），不宣称任何隐藏。
5. **不锁空、不全锁**：只要有零件几何解不出来就一定有 `uncertain`，不可能悄悄返回空锁定表；
   `hidden` 需要正面证据，也不会把整模型一键判成可见。
6. **不做跨视角一致性推理**：六个视角各自独立判定再取并集，不做「从 A 视角看不见但从 B 看得见，
   所以 A 里应该有它」这类反事实推断。那属于照片侧的证据推理。
7. **斜角方向不判**：默认六个视角都是轴向正交的。一个件在六个轴向视角里都被挡、
   但从 45° 斜角能看到的（例如内凹的角落空腔）会被判 `hidden`。
   需要覆盖斜角时显式传更多视角，例如
   `--views "0,0;90,0;180,0;270,0;0,89.9;0,-89.9;45,30;225,30;135,30;315,30"`（上限 24 个）。
   实测 `examples/cottage.brick.json`：六面 `hidden 3`，加上四个斜角后变为 `hidden 2 + uncertain 1`
   （那块室内件从斜角露出几个像素 → 按「露边」保守归入不确定，仍然锁）。

---

## 7. 与 `repair-visible` 的集成

锁定文件格式与 `repair-visible` 的 `readLocks` 逐字兼容（顶层 `locked` 数组）：

```bash
node tools/visible-parts.mjs m.brick.json --lock-out out/locks.json
node tools/repair-visible.mjs m.brick.json --lock-file out/locks.json --pretty
```

`test/general-visibility-cli.test.mjs` 用一个「底板 + 悬空砖」夹具把这条链路跑通并钉死：

- 不加锁：`repair-visible` 给出「把悬空件吸到凸点上」的候选（`status: "repair-candidate"`，退出码 `0`）；
- 加 `--lock-file`：可见件一个都不许动 → `status: "no-solution"`（退出码 `1`），
  且 `noSolution.perFault[].rejected` 里明确写出 `locked`。

编程接口侧等价于：

```js
const locks = visibilityLocks(detectVisibleParts(model, catalog));
const report = repairVisible(model, catalog, { locked: locks });
// 或与人工证据件合并：
const report2 = repairVisible(model, catalog, { locked: visibilityLocks(result, { extra: manualIds }) });
```

---

## 8. 本地模型验证（本次改动实测）

```bash
node tools/visible-parts.mjs examples/cottage.brick.json --report out/orca-general/t4/cottage.visibility.json
node tools/visible-parts.mjs examples/cottage.brick.json --lock-out out/orca-general/t4/cottage.locks.json
```

`examples/cottage.brick.json`（77 件，含一个 `hinge` 门与一个 `removable` 屋顶）：

- `visible: 74 / hidden: 3 / uncertain: 0`，耗时约 45 ms（128×128 × 六视角）；
- 3 个 `hidden` 件都是**屋顶板**下的室内件（桌、桌腿、椅），与模型自身写下的
  `note: "只在取下屋顶后的俯视图里看到桌面"` 完全一致——屋顶在默认姿态下盖着它们；
- `removable` 机关（屋顶）不施加旋转：装配态即显示态，所以屋顶仍然遮挡，这是正确的默认显示口径；
- 锁定集合 74 件，`hidden` 一个都不在里面。

---

## 9. 测试（与验收清单一一对应）

`test/general-visibility.test.mjs`：

| 用例 | 验收点 |
|---|---|
| 完全包围核心件 → `hidden`，外壳 6 件 `visible` | 完全包围 |
| 被挡一半的件不是 `hidden`；抬高阈值 → `edge-exposed` | 露边 |
| 完全重合两件 → 双方 `occlusion-tie`、`frontPixels = 0` | 同位遮挡 |
| 前后错开半个砖身 → 正常 `visible`/`hidden`，`tie = 0` | 并列容差不误判 |
| 单视角下背面件 `hidden`，六面默认视角下 `visible` | 显式视角 |
| `up:"+z"` 侧装板与同 `at` 正装件可见像素不同；被正面挡住时 `hidden` | 侧装 |
| `default:90` / `restAngle:90` 得到同一姿态；缺 `pivot` → `pose-unresolved` | 默认机关角 |
| `visibilityLocks` 按模型件序、去重、可重复、可合并 `extra` | 稳定排序 / 合并手动锁 |
| `resolveLocks` 后可见件 `movable/removable === false`，`hidden` 件仍可动 | 锁定保护 |
| 模型/目录/视角/栅格/阈值/pad/重复 id 全部早失败 | 非法输入 |
| 调用前后模型与目录逐字节不变 | 输入不可变 |
| 与 `projectModelBoxesOrtho` 的 mask 逐像素一致（砖/斜面/拱/支架/侧装） | 相机口径不漂移 |
| `examples/cottage.brick.json` 端到端 + 两次结果逐字节相同 | 本地模型验证 / 可复现 |

`test/general-visibility-cli.test.mjs`：CLI 只读默认、`--lock-out` 落盘与回读、显式视角回显、
非法参数退出码 `2`、与 `repair-visible` 的锁定联动（加锁前后候选差异）。
