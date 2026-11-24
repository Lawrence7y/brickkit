# 60239 单次独立优化周期：姿态 / 锚点「导出一致性」交接

> 性质：`docs/60239-single-pass-policy.md` 的**补充交接**，只覆盖「姿态与锚点在
> render / viewer / booklet / MPD 四条链路上是否一致」这一件事。
> 它不改协议、不改 reservation 规则、不改评分锚，也不触碰历史两轮产物。
>
> 边界（本轮严格遵守）：**未运行**完整 60239 生成器、未跑 `world.run`、未做全量
> `node --test`、未 render/viewer/booklet/export 任何真实模型、未运行完整重建。
> 本文所有结论都来自本会话实跑的**局部 fixture**（命令与输出见 §8）。

---

## 1. 一句话结论

| 链路 | 本轮前 | 本轮后 | 证据 |
|---|---|---|---|
| 烘焙（render / viewer / diff / booklet 共用的 `buildModelGeometries`） | 7 件底面原点斜砖已按官方 DAT 修正 | 不变（逻辑上移到 `src/ldraw/anchor.mjs`，两处共用） | §4.1 |
| **LDraw 导出**（`core.ldrawLine` / `toLDraw`） | 这 7 件**多抬 2 片（16 LDU）**，与烘焙分叉 | **与烘焙逐点一致**；`at[1]` 堆叠也自洽 | §4.1、§8 的 `catalog-y/-16 → export-y/0` |
| **MPD 姿态** | 零件行只写 `<part>.dat`，坐姿件导出成站姿 | 可把受控派生 `.dat` **内联成 MPD 子文件**并让零件行引用它；缺派生件时拒绝导出 | §4.2 |
| **booklet 几何缓存** | 键 `part|color`，`geometryFor` 只传 `(part, color)` → 坐姿件拿站姿网格 | 键 = `poseGeometryKey`（站姿仍是旧键）；`geometryFor(part,color,pose)`；缺姿态几何**抛错中止** | §5 |
| **booklet 零件清单 / callout** | `bom()` 把站姿/坐姿同件号并成一行、共用站姿缩略图 | 按 `(part,color,pose)` 分行，缩略图画的就是该姿态 | §5.3 |
| **viewer 缺姿态几何** | 回退参数化（= 站姿外形） | 载入前预检 + 逐件二道防线，**拒绝载入**，不画站姿 | §5.1 |

**没有变成「姿态已全部支持」**：仍然只有 `73200` 的 `seated-v1` 一个姿态、只有一件派生资产；
其他 pose、其他零件的姿态仍然是不支持的（`normalizePose` 会抛中文错）。本轮只是把
「不支持」从**静默站姿**变成**可执行的导出 + 显式的失败**。

---

## 2. 本轮改动清单（文件 → 职责）

| 文件 | 状态 | 职责 |
|---|---|---|
| `src/ldraw/anchor.mjs` | 新增 | 锚点判定的**唯一**实现：`ANCHOR_EPS` / `anchorYCorrection` / `BOTTOM_ORIGIN_DAT_PARTS` / `exportAnchorCorrection` / `effectiveLdrawOrigin`。纯函数，无 fs/DOM |
| `src/ldraw/derived-export.mjs` | 新增 | 派生件（`src/ldraw/pose-assets/*.dat`）的读取、去重、能力探测、MPD 段包装、`toLDrawWithPose` 入口 |
| `src/viewer/pose-geometry.js` | 新增 | viewer/booklet 共用的查表键（`poseKeyOf`）、解析（`resolvePoseGeometry`）、体检（`poseGeometryReport`）、提供器判真（`providerDistinguishesPose`）、booklet 运行时能力探测（`probeBookletPoseCapability`）、探测用几何壳（`probeShell`） |
| `src/ldraw/loader.mjs` | 改 | 删除本地 `ANCHOR_EPS`/`anchorYCorrection` 定义，改为 import + re-export `./anchor.mjs`（旧 import 路径仍可用）。烘焙行为逐字节不变 |
| `src/core/core.js` | 改（**仅末尾导出区块**） | `ldrawLine(p, def, opts)` 用 `effectiveLdrawOrigin`；支持 `opts.ldrawRef`；`toLDraw(model, cat, opts)` 注入 `poseSubfiles` 并内联派生段；`ldrawExt(model, opts)` 与真实产出对齐 |
| `src/viewer/main.js` | 改 | `geomFor` 切到 `resolvePoseGeometry`；`prepareModel` 姿态预检（两道）；`buildBooklet` 的 `geometryFor` 透传 `pose` |
| `src/viewer/booklet.js` | 改 | `makeGroup(part, code, pose)` / `partThumb(part, color, pose)` / `invRowsOf()`；`load()` 姿态预检；清单页姿态标注 |
| `test/export-pose-coherence.test.mjs` | 新增 | 23 条最小 fixture（不跑 60239、不 render、不导出 PDF） |
| `docs/60239-single-pass-export-coherence.md` | 新增 | 本文 |

**未改动**：`cli/brickkit.mjs`、`tools/60239-single-pass-*.mjs`、`test/60239-single-pass.test.mjs`、
`examples/**`、`catalog/**`（含 `parts.json` 的 7 个 `ldrawOrigin`）、历史 ledger / rubric / expectation、
`src/core/builder.js`、`src/core/part-pose.js`、`src/ldraw/part-pose.mjs`。

> 我一度在 `cli/brickkit.mjs` 里接过 `export-ldraw` 的派生件注入，随后**完整回退**
> （`git diff -- cli/brickkit.mjs | grep -c derived-export` = 0）：该文件不在本子代理的
> 负责范围。接线方式见 §7，只需改 3 行。

---

## 3. 为什么「锚点」必须与「姿态」一起交付

两者是同一类缺陷：**模型坐标系在一条链路上被改、另一条链路上没改**。

- 锚点：loader 按官方 `.dat` 自身几何把 7 件撤掉目录误加的 `h` 片；
  `core.ldrawLine` 原来直读 `def.ldrawOrigin`（`src/core/core.js:4470` 旧实现），
  于是同一模型在 viewer 里贴着安装面、在 Studio 里悬空 2 片。
- 姿态：loader / viewer 已按 `poseGeometryKey` 区分姿态；booklet 的缓存键还是 `part|color`、
  `toLDraw` 完全不看 `pose`。同一坐姿件在 viewer 里坐着、在图纸和 MPD 里站着。

共同点：**修一半比不修更危险**，因为它让「看图对」变成错误的验收证据。
所以本轮把两条都收在「同一份判定 → 两条链路共用」的结构上，而不是各打一个补丁。

---

## 4. 导出侧实现细节

### 4.1 锚点：从「烘焙专用」变成「两条链路共用」

`src/ldraw/anchor.mjs` 暴露两组入口：

```js
// loader（有 .dat 文本）：按真实几何判定
anchorYCorrection(declaredStuds, rawMinY, rawMaxY) → 0 或 -declaredStuds

// 导出（无 .dat 文本）：按静态表判定，条目必须能被 loader 实测复现
exportAnchorCorrection(part, def) → 0 或 -declaredPlates*PLATE
effectiveLdrawOrigin(part, def)  → 与 def.ldrawOrigin 同形（y 已撤掉误加高度）
```

`BOTTOM_ORIGIN_DAT_PARTS`（7 件，全部经本会话实跑 loader 复现）：

```
11477  15068  29119  29120  54200  85984  93273
```

**防分叉机制**：`test/export-pose-coherence.test.mjs` 用 `.dat` 文本对同一 7 件重跑
`anchorYCorrection`，断言「实测集合 === 静态表」。目录或官方镜像任何漂移，先红这条，
而不是让导出默默错位。

**效果实测**（`at=[0,0,0]`，单位 LDU；`anchor:'catalog'` 是旧口径对照）：

| 零件 | 旧（catalog） | 新（export） | 差 |
|---|---|---|---|
| 54200 | -16 | 0 | **16 LDU = 2 片** |
| 85984 | -16 | 0 | 16 |
| 29119 | -16 | 0 | 16 |
| 3001（标准砖，反例） | -24 | -24 | **0** |

堆叠自洽：`3001@y=0` 与 `54200@y=3` 的导出行都落在世界第 3 片（`-24 LDU`）。
`x` / `z` 一分不动（`47456` 的 `ldrawOrigin[2] = -1.5` 仍原样进导出）。

> 明确保留的旧口径入口：`ldrawLine(p, def, { anchor: 'catalog' })`。它只用于对照与回归，
> **不是产品路径**；任何验收都不该用它。

### 4.2 MPD 姿态：内联受控派生件，而不是在 core 里重算矩阵

`core.js` 是纯函数（浏览器也 import），**不能读盘**，也不该再维护第二份「官方子件行」常量
（那会与 `src/ldraw/part-pose.mjs` 的 `poseMeshMatrix()` 分叉）。所以分工是：

- `src/ldraw/derived-export.mjs`（Node）读 `src/ldraw/pose-assets/<part>-<pose>.dat`，
  逐文件算 sha256，去重后交给 core；
- `core.toLDraw(model, cat, { poseSubfiles })` 只做两件事：
  1. 非站姿实例的 type-1 行把 ref 从 `<part>.dat` 换成 `<part>-<pose>.dat`；
  2. 在 MPD 末尾追加 `0 FILE <part>-<pose>.dat` + 派生件**原文**（含 `0 // inputHashes:` 自证头）+ `0 NOFILE`。

派生件本身由 `poseMeshMatrix()` 序列化，与 `posePartBoxes` / `posePartConnectors` 共用同一关节变换，
因此「MPD 里的坐姿」与「viewer 里的坐姿」是同一份矩阵——不是两条独立实现。

**可解析性闭环**（§8 的 fixture）：把导出的 MPD 按 `0 FILE`/`0 NOFILE` 拆开，用**只看内联段**
的 resolver 解析派生件，得到的 world bbox 与 `buildModelGeometries` 的烘焙几何**逐轴相等（1e-3）**，
顶点数相等，且与站姿 bbox 明显不同。这排除了「写出去了但 Studio 解析不了」和
「内联段与烘焙不是同一几何」两种假通过。

**缺派生件时不产出**：`toLDrawWithPose()` 返回 `{ ok:false, reason:'pose-asset-missing', missing[] }`，
**不返回任何可写出的文本**。CLI 侧应据此退出非 0（见 §7）。

**未注入 `poseSubfiles` 时的行为**：`toLDraw` 保持旧文本（引用 `<part>.dat`）。
这是**显式的站姿引用**，不是「已支持」——调用方必须自己把它当失败上报。
`ldrawExt(model)` 因此也**不**因为「有姿态件」就报 `.mpd`：扩展名必须与真实产出内容一致
（旧写法会把单文件内容命名成 `.mpd`）。`ldrawExt(model, { poseSubfiles })` 才报 `.mpd`。

---

## 5. viewer / booklet：缺姿态几何必须失败

### 5.1 viewer（`src/viewer/main.js`）

- `geomFor` 不再自己拼键/回退，统一走 `resolvePoseGeometry`：
  - 命中 → 返回烘焙几何；
  - 站姿缺失 → 参数化回退（**既有行为不变**，计入 `geomStat.fallback`）；
  - **非站姿缺失 / 条目在但构不出几何 → 返回 `null`**，并记进 `stat.poseMissing`。
- `prepareModel` 两道预检，任一不过就 `{ ok:false }` → `loadModel` 走 `showFatal`，**拒绝载入**：
  1. `poseGeometryReport(model, { data: LDRAW.data })`：逐实例查表，列出 `(part, pose, key, instances)`；
  2. 逐姿态件真跑一次 `resolvePoseGeometry` + `ldrawLocalGeometry`，抓「条目在但解析失败」。
- 构建循环里还有第三道：`geomFor` 返回 `null` 时直接返回错误，不建空 `Mesh`。

也就是说：**参数化几何永远不会被当成姿态件画出来**。

### 5.2 booklet 几何（`src/viewer/booklet.js`）

- `makeGroup(part, code, pose)`：缓存键 = `poseGeometryKey(part, code, pose)`。
  站姿 → `part|color`（与旧实现逐字节相同）；非站姿 → `part|color|pose=<id>`。
- `load()` 在建模前做**姿态预检**，判据是**双重**的：
  1. `geometryFor(part, color, pose)` 返回非空；
  2. `providerDistinguishesPose()` —— 同一 `(part,color)` 的「姿态几何」与「站姿几何」必须是
     **不同对象**。

  为什么第 2 条必需：参数化提供器 `(part) => partGeometry(part)` 按件号缓存，
  会**静默返回站姿网格**。只判「非空」会把这种假支持放过去——这正是旧 runner 的
  `probeBookletPoseSupport` 栽的坑（它 grep 源码里的 `` const key = `...` `` 字面量，
  实现改成 `poseGeometryKey()` 调用后就再也匹配不到，见 §6）。
- 任一不过 → `throw new Error('图纸中止：…')`。**不生成半套站姿图纸**。

### 5.3 booklet 零件清单 / callout

`core.bom()` 按 `part|color` 合并，会把「站姿 73200」和「坐姿 73200」并成一行、
共用一张站姿缩略图。booklet 内改用 `invRowsOf()`：分组键 = `poseGeometryKey`。

- **件号与数量口径不变**（BOM 对账仍是 `part/color`，见 §7 的注意）；
- 站姿模型下输出与旧实现逐项相同（行数、qty、排序键都在测试里钉死）；
- 坐姿行在件号后追加 `· seated-v1` 标注，缩略图画坐姿。

---

## 6. runner 现状：为什么它现在会**误报**「booklet 不支持姿态」

`tools/60239-single-pass-evaluate.mjs:345-357` 的 `probeBookletPoseSupport` 是**源码正则**：

```js
const sig = /geometryFor\s*:\s*\(([^)]*)\)/.exec(mainSource);       // 能匹配到 (part, color, pose)
const keyExpr = /const key = `([^`]+)`/.exec(bookletSource);        // ← 现在匹配不到
cacheKeyHasPose = Boolean(keyExpr && /\$\{[^}]*pose/.test(keyExpr[1]))
```

本会话实跑（`node --input-type=module`，见 §8）：

```json
{
  "supported": false,
  "mainGeometryForArgs": "part, color, pose",
  "bookletCacheKey": null,
  "mainTakesPose": true,
  "cacheKeyHasPose": false
}
```

`mainTakesPose` 已 true（签名确实带 pose），但 booklet 的实现改成了
`const key = poseGeometryKey(part, code, pose);`，正则要求 `const key = \`…\`` 且含 `${…pose…}`，
两边都不满足 → `cacheKeyHasPose:false` → `supported:false`。

**这是探测方法的假阴性，不是能力缺失**。而且它的反向也不可靠：只要写一句
`` const key = `${part}|${color}|${pose}` ``（哪怕根本没用）就会让它报 true。

`test/60239-single-pass.test.mjs` 的 `[SP-11]` 因此变成红灯（它断言 `real.supported === false`）。
**我没有改这条测试**：改它等于把「源码正则」这个判据合法化，而那是 runner 负责人的文件。
正确处理是 runner 换用下面的运行时 API，并同步更新 `[SP-11]`。

### 6.1 建议 runner 采用的运行时能力检测 API

全部已实现并有测试覆盖，**不需要 runner 新增基础设施**：

```js
// ① LDraw 导出（替代 probeLdrawPoseSupport 的「同一行加不加 pose」比较）
import { poseExportCapability } from '../src/ldraw/derived-export.mjs';
const cap = poseExportCapability({ model, entries });   // entries 可省略 = 从磁盘读
// → { supported, required, posed:[{part,pose,key,instances}],
//     entries:[{part,pose,subfileName,available,inlined,sha256,bytes}], missing[], method }

// ② booklet / viewer（替代 probeBookletPoseSupport 的源码正则）
import { probeBookletPoseCapability } from '../src/viewer/pose-geometry.js';
import { Booklet } from '../src/viewer/booklet.js';
const book = probeBookletPoseCapability({ BookletClass: Booklet, model });
// → { supported, required, posed[], checked:[{part,pose,key,distinct,error}], reason, method }
//   判据：makeGroup(pose) 与 makeGroup(站姿) 的 mesh.geometry 必须是不同对象
```

两条 API 的共同性质，正好是 runner 需要的：

1. **fail-closed**：模型无非站姿件 → `supported:true, required:false`（不产生假失败）；
   有非站姿件而派生件/缓存键不区分 → `supported:false` + 逐条 `missing`/`checked`。
2. **不得被注释或声明骗过**：判定读的是真实派生件字节与真实 `makeGroup` 返回对象。
3. **证据可入 report**：`entries[].sha256` / `checked[]` 可直接进 `poseGaps[].evidence`，
   与现有 `poseGaps` 结构（`code/parts/evidence/artifacts`）字段兼容。

探测用几何壳（`probeShell`）的 `edges` 是**空** BufferGeometry：`Booklet.makeGroup` 会把它塞进
`LineSegmentsGeometry`，若给三角形位置会算出 NaN 半径并打印 THREE 警告（探测结论仍正确，
但会往 stdout/stderr 带噪声，runner 的日志应当干净）。

**必须同时保留的硬约束**（否则 API 会被绕开）：runner 的 `report.exports.poseGaps` 仍要
按「`cap.supported === false` → gate failure」处理；`cap` 只决定**判定依据**，不改变
「姿态未导出就是失败」的口径。

### 6.2 更根本的一条：runner 应校验导出产物**内容**，而不只校验导出器**能力**

即使能力探测报 supported，导出的 MPD 也可能没真内联（例如生成器绕开 CLI 自己写文件）。
建议在 runner 的 `ldrawExportStats` 旁加一条独立的产物检查（纯文本、无需新依赖）：

```js
// 对每个 posedInstances(model) 的 (part,pose)：
//   ① MPD 里必须存在 `0 FILE <part>-<pose>.dat` 段；
//   ② 该段文本 sha256 必须等于 src/ldraw/pose-assets 下同名文件的 sha256；
//   ③ type-1 行里不得出现 ` <part>.dat`（站姿引用）与该件的 pose 实例数量相同次数。
```

`ldrawExportStats` 现有实现只统计 `<件号>.dat` 出现次数，**天然统计不到派生件引用**
（`73200-seated-v1.dat` 的 stem 不是 `73200`），所以「件号齐备」这条检查在姿态场景下是假绿。
本轮**未改** `tools/60239-single-pass-evaluate.mjs`（不在负责范围），此建议需由 runner 负责人落地。

---

## 7. 集成待办（需要别人改的文件，本轮只写接线方式）

### 7.1 `cli/brickkit.mjs`：`export-ldraw` 接派生件（3 行）

```js
// 顶部
import { toLDrawWithPose } from '../src/ldraw/derived-export.mjs';
import { ldrawExt } from '../src/core/core.js';   // 已在 import 列表里

// case 'export-ldraw'
const r = toLDrawWithPose(m, cat, { toLDraw });
if (!r.ok) { out({ ok: false, poseGaps: r.missing }); process.exit(2); }
fs.writeFileSync(o, r.text);
out({ ok: true, file: o, format: r.format, posed: r.posed, poseSubfiles: r.poseSubfiles });
```

注意：`toLDrawWithPose` 内部已处理「缺派生件 → 不给文本」，CLI 不应自行回退到
`toLDraw(m, cat)`（那就是站姿假成功）。

### 7.2 `tools/60239-single-pass-evaluate.mjs`

1. `probeBookletPoseSupport` / `probeLdrawPoseSupport` → 换成 §6.1 的两个运行时 API；
2. `ldrawExportStats` 增加 §6.2 的派生段校验（否则姿态场景下「件号齐备」是假绿）；
3. `report.exports.poseGaps` 的 `evidence` 用 `cap.entries` / `book.checked` 填充；
4. runner 的 `export-ldraw` argv 不变，但要把 stdout 的 `format` 与 `poseSubfiles` 记进 report
   （`format` 现在区分 `.mpd` 的依据之一是是否真的内联了派生段）。

### 7.3 `test/60239-single-pass.test.mjs` 的 `[SP-11]`

红灯原因见 §6。修法不是「把期望从 false 改成 true」，而是**改成对运行时 API 的断言**：

```js
const real = probeBookletPoseCapability({ BookletClass: Booklet, model: posedModel });
assert.equal(real.supported, true);
assert.equal(real.required, true);
assert.equal(real.checked[0].distinct, true);
// 反例：旧式 part|color 缓存的 Booklet 子类 → supported:false
```

`test/export-pose-coherence.test.mjs` 已包含这一正反例（见 §8），runner 负责人可直接复用。

### 7.4 目录（**建议，本轮不执行**）

`catalog/parts.json` 里这 7 件的 `ldrawOrigin[1]` 仍写 `2`（应为 `0`，与 `catalog/parts-ldraw.json`
和官方 DAT 一致）。本轮在两条消费路径（loader 烘焙 + core 导出）都做了补偿，
**改目录后两条路径结果逐点不变**，因此这次改动可以平滑收敛为「删掉 anchor.mjs 的静态表」。

未执行原因不变（与 `docs/ldraw-anchor-fidelity-fix.md` §7 相同）：`ldrawOrigin` 是全仓共享口径
（`frameShiftPlates` 重锚、引擎 `partBoxes`/`partConnectors`、导出共用），改动必须随全量
`validate --seam-audit` + 数值对账一并复核，不能孤立改。

---

## 8. 本会话实际运行的检查（逐条可复现）

命令一律在仓库根 `D:\Project\brickkit` 执行；`node` = v22.22.2。

| # | 命令 | 结果 |
|---|---|---|
| 1 | `node --check src/ldraw/anchor.mjs` / `derived-export.mjs` / `loader.mjs` / `src/core/core.js` / `src/viewer/pose-geometry.js` / `src/viewer/main.js` / `src/viewer/booklet.js` | 全部退出 0 |
| 2 | `node --test test/export-pose-coherence.test.mjs` | **23 tests / 23 pass / 0 fail** |
| 3 | `node --test --test-concurrency=2 test/core.test.mjs test/v1-ldraw-up.test.mjs test/ldraw-anchor-fidelity.test.mjs test/minifig-pose.test.mjs test/v1-booklet-parity.test.mjs test/ldraw-loader.test.mjs test/ldraw.test.mjs` | **67 tests / 67 pass / 0 fail**（前 5 个文件单跑是 47/47，加后两个 loader 测试后 67/67） |
| 4 | `node --test --test-concurrency=2 test/assembly-booklet.test.mjs test/assembly-tree.test.mjs test/engine-v2.test.mjs test/harness-boost.test.mjs test/p16c-cabin-minifig.test.mjs` | **65 tests / 65 pass / 0 fail** |
| 5 | `node --test --test-concurrency=2 test/p16a-chassis-wheels.test.mjs test/p16b-body-snot.test.mjs test/p17a-chassis.test.mjs test/p17b-subassemblies.test.mjs test/p17c-superstructure.test.mjs test/p17d-antistud-primitives.test.mjs` | **56 tests / 56 pass / 0 fail** |
| 6 | `node --test test/booklet-camera.test.mjs`（Playwright/Chromium，真跑 booklet 四步） | **6 tests / 6 pass / 0 fail** |
| 6b | `node --test --test-concurrency=2 test/export-pose-coherence.test.mjs test/booklet-camera.test.mjs`（最终合并复跑） | **29 tests / 29 pass / 0 fail** |
| 6c | `node --test --test-concurrency=2 test/export-pose-coherence.test.mjs test/core.test.mjs test/v1-ldraw-up.test.mjs test/ldraw-anchor-fidelity.test.mjs test/minifig-pose.test.mjs test/v1-booklet-parity.test.mjs test/assembly-booklet.test.mjs test/engine-v2.test.mjs` | **111 tests / 111 pass / 0 fail** |
| 7 | `node --test --test-concurrency=2 test/60239-single-pass.test.mjs` | **28 pass / 1 fail**：`[SP-11]` —— 原因与本轮判断见 §6，**未改该文件** |
| 8 | 全目录锚点扫描（一次 `node --input-type=module` 探针，遍历 4606 个有 `.dat` 的件） | `corrections 7`，即 `11477 15068 29119 29120 54200 85984 93273`，与静态表完全一致；耗时约 56 s |
| 9 | 导出锚点差异量化（`anchor:'catalog'` vs 默认） | 54200/85984/29119：`-16 → 0`（16 LDU）；3001：`-24 → -24`（0） |
| 10 | 堆叠自洽探针 | `3001@y=0` 与 `54200@y=3` 导出行均 `-24 LDU`（世界第 3 片） |
| 11 | 最小 fixture 端到端导出（3 件 + 1 坐姿件） | `format mpd`；type-1 行含 `73200-seated-v1.dat`；`0 FILE` 含 `main.ldr` 与 `73200-seated-v1.dat`；产物 1908 字节（临时文件已删） |

### 明确**未**运行

- 完整 60239 生成器、`world.run`、完整重建；
- 全量 `node --test`（`test/*.test.mjs` 全量）；
- 任何真实模型的 `render` / `viewer` / `booklet` / `export-ldraw` / `diff`；
- `node cli/brickkit.mjs export-ldraw`（CLI 未接线，见 §7.1）；
- 真实 `examples/60239.brick.json` 的 MPD 导出与 PDF 生成。

`[SP-11]` 的 1 条失败是**已知且已定位**的 runner 探测方法问题，不是本轮实现缺陷；
它不能靠改断言消除，需要 §7.3 的接线。

---

## 9. 已知残留与明确限制

1. **只有一个姿态**：`POSES` 里只有 `seated-v1`（零件 `73200`）。其他「坐姿人仔上半身」
   （`76382`）没有派生件，`poseAssetFile('76382','seated-v1')` 不存在 → 导出/图纸会走
   「缺派生件 → 显式失败」。这是**如实的不支持**，不是可以通过调参绕过的。
2. **手臂姿态未装配**：`POSES['seated-v1'].joints` 只有髋-腿一个关节，肩轴只登记不装配
   （`test/minifig-pose.test.mjs` 已钉死）。MPD 里的坐姿人仔手臂仍是站姿。
3. **booklet 的 `geometryFor` 仍可能在裸调用处省略 pose**：`main.js` 的 `buildBooklet` 已透传，
   但 `Booklet.load` 的默认参数是 `(part) => partGeometry(part)`；若别处 `new Booklet().load(...)`
   不传 `geometryFor`，姿态预检会因为「提供器忽略 pose」而抛错（**失败而非假通过**）。这是刻意的。
4. **MPD 段的 `0 NOFILE` 与派生件自身的结束行 `0` 并存**：两者语义不同（前者结束 MPD 子文件，
   后者是 LDraw 文件结束标记），原样保留。Studio 接受；若某工具对裸 `0` 行挑剔，应改派生件生成器，
   而不是在导出处删行（删行会让内联段与资产 sha256 不再一致）。
5. **`ldrawExt` 的签名扩展**：`ldrawExt(model, opts)`。旧调用 `ldrawExt(model)` 行为不变
   （只看子组件），但**有姿态件而没注入派生件时不再擅自报 `.mpd`**——扩展名与内容一致。
6. **未验证 Studio / LPub3D 实机打开**：本会话没有可用 LDraw 查看器，MPD 的「可解析」证据
   来自仓内 loader（按 MPD 段拆解 + 逐点比对），不是第三方渲染器。

---

## 10. 交接结论

- 姿态与锚点在 **loader 烘焙 / viewer / booklet / MPD 导出**四条链路上现在共用同一份判定
  （`anchor.mjs` 与 `part-pose.js` 的 `poseGeometryKey`），并有 23 条最小 fixture 闭环。
- 「不支持」一律表现为**显式失败**（`toLDrawWithPose.ok:false`、`Booklet.load` 抛错、
  `prepareModel` 拒绝载入），不存在「静默画站姿」的通道。
- 唯一剩下的红灯 `[SP-11]` **不是实现问题**，而是 runner 仍用源码正则探测；修法与现成 API 见 §6/§7.3。
- 任何后续「唯一一次完整尝试」必须由 runner 用 §6.1 的 API 判定姿态能力，并按 §6.2 校验
  MPD 里的派生段内容，否则「产物齐全」仍可能掩盖姿态缺口。
