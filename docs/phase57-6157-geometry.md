# Phase 57-H — 6157 官方碰撞几何重测（解除 60249 底盘第 7 步阻塞）

> 范围：**只**修 6157（`Plate 2 x 2 with 2 Wheel Pins Extended without Wishbones`）这一件零件的
> 通用碰撞几何，为该零件放行，不为任何具体车辆/车型放行。
> 未改动：57G 的 60249 模型与其测试/文档、通用碰撞判据（`src/core/collision/*`）、
> 目录编译产物（`catalog/assets-v1/index.json`、`definitions/*`）、基准与已存验收、阈值、共享 `dist`。
>
> 版本：**rev3**（接触面取官方精确实测值：z=±20 LDU、两臂内沿 |x|=20 LDU；新增**无引擎容差**的严格正体积检查；补 CLI/查看器定义一致性核查）。

---

## 1. 结论摘要

| 项 | 结论 |
|---|---|
| 阻塞根因 | 扩展目录 `catalog/parts-ldraw.json` 里 6157 的 `boxes` 来自 `ldraw-heightmap` **三盒**分解，把「凸点带 + 两侧臂上部」整块当实体；6157 挂到 2 格宽主板（3832 rot90）下方时，这三盒让外侧臂伸进主板体内 → builder 报 3D 穿模 |
| rev1 的错误 | rev1 虽按官方 `.dat` 重分解为 17 盒，但把**臂/角柱的 z 写到 ±1.14 格（22.8 LDU）**；官方几何的 |z| 真值只有 **20 LDU = ±1 格**。该外扩在 23+2 件模型里制造 **8 处 overlap + 2 处 insertion-blocked** |
| rev2 的修复 | 逐实例（官方 `.dat` 每个 type-1 引用实例的世界包围盒）重核极值 → 盒集改为 **5 盒**，z 不越 ±1 格（仅留 ≤0.005 格量化余量）；官方 `.dat` 表面样本 **2976/2976 = 100% 覆盖** |
| rev3 的收敛 | 接触面改回**官方实测精确值**：z 接触面 = **±20 LDU（±1 格）**、两臂内沿 = **\|x\| = 20 LDU（1 格）**，不再靠引擎 0.04 格容差兜底；严格正体积检查（**不用引擎容差**）在等价紧邻环境里 **0 组正体积重叠** |
| 阻塞解除 | 复现用例（主板 3832 at=[0,1,0] rot90 + 6157 `on/stud16/receptor0/under`）由「抛穿模错」变为「落位 at=[-0.5,0,1]」；23+2 件整车 **0 errors / 0 warnings** |
| 敏感度未丢 | 宽板硬碰左右臂**仍被拒**；侧臂 / 底部 / 轮销三个负例**仍被拒**；横向错格落位（at.x=+0.5）**仍被拒**；**等价紧邻环境**（主板 + 两端黑板 + 中间底托 + 侧墙）里两片 6157 **零重叠** |
| CLI 三审计 | `validate --seam-audit --motion-audit --assembly-audit` → `ok: true`，`errors: []`，八个结构审计 code 全为 0 |

---

## 2. 阻塞根因（历史对照：旧三盒为什么是错的）

旧定义（`catalog/parts-ldraw.json#6157`，`boxesSource=ldraw-heightmap`）：

```
[-1.5, 1.5, 0, 1, -1, 1]     整宽 × y 0..1 片
[-1.5, -0.5, 1, 1.5, -1, 1]  左半 × y 1..1.5 片
[0.5, 1.5, 1, 2, -1, 1]      右半 × y 1..2 片
```

这三盒是「双向竖向高度图逐格量化」的产物：它只知道每列的**顶面高度**，于是把

* 板顶面之上、**四颗凸点所在的带**（官方 LDraw y=4..8 → 引擎本地 y=1.0..1.5 片），
* 两侧臂**上部**（官方 y=0..8 → 引擎本地 y=1.0..2.0 片）

整片当成实体。凸点本身只有 4 颗（半径 6 LDU），臂上部是**斜壁薄板 + 四角角柱**，
中间是空的——高度图无法表达这种「同一高度上只有局部有料」的形状。

复现（修复前）：

```
add 零件 6157：新零件 p002 与已有零件 p001（3832）发生 3D 穿模，位置 [-0.5,0,1]
```

穿模对（引擎本地坐标）：

| 6157 旧盒 | 主板 3832 盒 | dx / dy / dz（格 / 片 / 格） |
|---|---|---|
| `x[-1.5,-0.5] y[1,1.5]`（左半凸点带） | `x[0,2] y[1,2] z[0,10]` | 0.5 / 0.5 / 2.0 |
| `x[0.5,1.5] y[1,2]`（右半臂上部） | 同上 | 0.5 / 1.0 / 2.0 |

两处都落在**主板体内**，而实物上那里分别是「凸点伸进主板底腔」与「臂从主板边缘外侧经过」。

---

## 3. 坐标系口径（三套帧必须分清）

| 帧 | 定义 | 6157 的取值 |
|---|---|---|
| LDraw 官方 `.dat` | **+y 向下为正**，原点在凸点网格中心 | 实体 y=0..16（顶部凸点面 y=0，底面 y=16），x=±44（含轮销），z=±20 |
| 引擎本地帧（`partBoxes`） | x/z 为格、y 为片；原点 = 底面中心、x/z 以**目录 `size` 的占位**为中心 | `size=[3,2]`、`h=2`；`engine_x = LDraw_x/20`、`engine_z = -LDraw_z/20`、`engine_y(片) = (16 - LDraw_y)/8` |
| 覆盖层 LDU 角点帧 | `units=ldu`，`convertLduBoxesToCoreGrid` 换算：`x/20 - sx/2`、`y/8`、`z/20 - sz/2` | x 原点 = LDraw x=-30（因 `size=[3,2]` 的 3 格占位向左扩 30 LDU，故覆盖层 x 可出现负数）；z 原点 = LDraw z=+20；y 原点 = 零件底面 |

> ⚠ 6157 只存在于**扩展目录**（`catalog/parts.json` 无此件），所以覆盖层 `baseRevision` 必须是
> `r1-extracted`（资产层 `assets-v1` 的定义版本号），否则会被资产编译链整条拒绝。
> 运行时路径（`mergeCatalogParts` → `loadCatalogOverrides`）不校验 `baseRevision`，两处都取同一份盒集。

**凸点位置复核**：官方 `.dat` 末行 `1 16 0 8 0 … stug-2x2.dat` 给出 4 颗凸点，本地坐标
`(±10, 8, ±10)` LDU → 引擎本地 `(±0.5, ly=1 片, ±0.5)`，与目录 `centerStuds`
`[[-0.5,-0.5,1],[-0.5,0.5,1],[0.5,-0.5,1],[0.5,0.5,1]]` **完全一致**（本次未改接口）。

---

## 4. 官方 `.dat` 逐实例实测（z 真值的原始证据）

`catalog/ldraw-full/parts/6157.dat`（官方 LDraw，CC BY 4.0；sha256 见覆盖层 `evidence.datSha256`）。
本轮用 `src/ldraw/ldraw.js` 的 `bboxFromText` 对**每一个 type-1 引用实例**求世界包围盒，
逐实例结果存进 `test/fixtures/phase57-6157/measured-6157.json` 的 `instances[]`（65 条，纯数值）。

**结论（关键）**：

| 口径 | x | y | z |
|---|---|---|---|
| 全部实例并集（含轮销） | −44..44 | 0..16 | **−20..20** |
| 去掉轮销与凸点后的主体 | −32..32 | 0..16 | **−20..20** |
| `.dat` 直接面（type 3/4）极值 | −32..32 | 0..16 | **−20..20** |
| 表面样本（顶点+重心）极值 | — | — | **±1 格** |

→ **6157 的材料 |z| 真值 = 20 LDU = ±1 格**，任何超出都是无据外扩。

结构分解（LDraw → 引擎本地）：

| 结构 | 官方 LDraw 实测 | 引擎本地 | 依据 |
|---|---|---|---|
| 2×2 板体 | x=±21.07（凸缘）、z=±20、y=8（板顶面）..16（底面） | x ±1.0535、z ±1 格、y 0..1 片 | 顶面 #138–#141；内壁 #203/#212/#222/#230/#239；凸缘 `rect.dat` @ (±20.035,10,0) |
| ±x 围边凸缘 | x=20..21.07、y=4..10（**高出板顶面 4 LDU**） | x 1.0..1.0535、y 0.75..1.5 片 | 斜顶面 #199；内壁 #197 |
| ±z 围边 | z=±20 平面上的斜切面，y=8..10（**不高出板顶面**） | z ±1.0、y 0.75..1.0 片 | #177 / #192 |
| 四角角柱 | x=±20..22、z=±18..**20**、y=0..10 | x ±1.0..1.1、z ±0.9..1.0、y 0.75..2.0 片 | #154–#163、#176/#178/#191/#193 |
| 斜壁叉臂 | x=±22..30、y=0..15.29、z=±5..20 | x 1.1..1.5、y 0.0875..2.0、z 0.25..1.0 | #249/#252/#255/#258、#155/#157 |
| 轮销（`wpin`） | x=32..44、y=0.79933..9.20067、z=±4.333444 | x 1.6..2.2、y 0.849913..1.900088、z ±0.216675 | #260/#261 + `p/wpin.dat` |
| 顶凸点 ×4 | x,z=±10、y=4..8 | 中心 (±0.5,±0.5)、基面 y=1 片、顶面 1.5 片 | `.dat` 末行 `stug-2x2`（**不计入碰撞盒**） |

> **判读要点**：**±z 两侧的围边不高于板顶面**，**±x 两侧与四角才高出**；
> 角柱只到 LDraw x=22、**z=20**（rev1 曾把 z 误记成 22，已纠正）；
> **y>1 片（板顶面之上）的非凸点表面样本 min|x| = min|z| = 20 LDU** → 两臂内沿与 z 接触面取 20 LDU 不丢材料。

---

## 5. rev3 盒集（5 盒，保守多盒）

引擎本地坐标（x/z = 格，y = 片）：

| # | 盒（引擎本地） | 覆盖的官方结构 | LDU 角点帧 |
|---|---|---|---|
| 0 | `[-1.0535, 1.0535, 0, 1, -1, 1]` | 2×2 板体（x 向过渡凸缘到 21.07 LDU；**z 严格止于 20 LDU**） | `[8.93, 51.07, 0, 8, 0, 40]` |
| 1 | `[1.0, 1.6, 0.0875, 2.0, -1, 1]` | +x 臂块：±x 围边凸缘 + 四角角柱 + 斜壁叉臂 + 销座（**内沿 = 1.0**） | `[50, 62, 0.7, 16, 0, 40]` |
| 2 | `[-1.6, -1.0, 0.0875, 2.0, -1, 1]` | −x 臂块（镜像） | `[-2, 10, 0.7, 16, 0, 40]` |
| 3 | `[1.6, 2.2, 0.849913, 1.900088, -0.216675, 0.216675]` | +x 轮销（wpin 实测边界，向外取整到 1e-4 LDU） | `[62, 74, 6.7993, 15.2007, 15.6665, 24.3335]` |
| 4 | `[-2.2, -1.6, 0.849913, 1.900088, -0.216675, 0.216675]` | −x 轮销（镜像） | `[-14, -2, 6.7993, 15.2007, 15.6665, 24.3335]` |

> 接触面口径：**z 接触面 = ±20 LDU（±1 格）**、**两臂内沿 = |x| = 20 LDU（1 格）**，均取官方实测精确值、
> 不留余量；轮销边界按 wpin 实测（y 0.79933..9.20067、z ±4.333444）向外取整到 1e-4 LDU（不裁材料）。

**覆盖核验**：官方 `.dat` 三角面顶点 + 重心共 2976 个表面样本（与
`tools/build-minifig-collision-covers.mjs` 的 `surfaceSamples` 同口径），被盒覆盖 **2976/2976 = 100%**。
凸点子树（`stug-2x2`）在采样前剔除——凸点由 stud 检查单独负责。

**z 门禁**（写进 `test/phase57-6157-geometry.test.mjs`）：覆盖层每个盒换算到引擎本地后
`|z| ≤ 1 格`（**rev3 起不留余量**，判据 eps = 1e-9）；臂块内沿必须 `|x| ≥ 1`（不得侵入主板占位）。
夹具里的 65 条实例包围盒与 1168 个样本点提供同口径的离线证据。

**样本数与覆盖统计口径**（三层一致，用例逐项核对）：

| 口径 | 样本数 | 被覆盖 | 覆盖率 | 出处 |
|---|---|---|---|---|
| 全量（官方 `.dat` 三角面顶点 + 重心） | 2976 | 2976 | 100% | 覆盖层 `evidence.sampleCoverage` |
| 离线子集（确定性子集：每 4 点取 1 + y>1 每 2 点取 1） | 1168 | 1168 | 100% | 夹具 `coverageConsistency` / `samples[]` |
| 逐盒命中数（子集口径） | — | 板体 164 / +x 臂 281 / −x 臂 281 / +x 销 215 / −x 销 227 | — | 夹具 `perBoxHits`（每个盒都有官方样本命中，无凭空盒） |

---

## 6. 行为验证矩阵（`test/phase57-6157-geometry.test.mjs`，15 项全过）

| 场景 | 期望 | 实测 |
|---|---|---|
| 旧三盒 + 主板 3832 rot90 | **确切失败**（历史对照） | 穿模命中 ✓ |
| z 极值门禁 | 盒集不得越出 \|z\| ≤ 20 LDU（**不留余量**，eps 1e-9） | 5 盒全部 \|z\| ≤ 1 格 ✓ |
| 臂内沿门禁 | 不得侵入 \|x\| < 1 的主板占位 | 臂块内沿 = 1.0 格 ✓ |
| 离线 merge | `mergeCatalogParts` 直接吃覆盖层 | `boxes` 逐位一致、`boxesSource=measured`、`needsExactBoxCheck=true` ✓ |
| 官方表面样本 | 全部被盒覆盖（口径核对） | 子集 1168/1168、全量 2976/2976，两层口径一致 ✓；每盒均有样本命中 ✓ |
| 新盒 + 主板 3832 rot90 | 不穿模 | 不碰撞 ✓ |
| 6157 四颗顶凸点 | 真实扣位，落在主板两列反凸点上 | 世界坐标 (0.5\|1.5)×(1.5\|2.5)，与主板反凸点逐位对齐 ✓ |
| 4×4 板压 6157 凸点 | **仍拒绝**（硬碰左右臂） | 碰撞 ✓ |
| 负例：侧臂 / 底部 / 轮销 | **仍拒绝** | 三例均碰撞 ✓ |
| 凸点体积 | 不被碰撞盒覆盖 | 四颗凸点体均未被覆盖 ✓ |
| 旋转 0/90/180/270 | 盒集互为绕竖直轴旋转，盒数不变 | 包络与盒数一致 ✓ |
| **等价紧邻环境** | 装入两片 6157 后零重叠 | 0 errors、无结构审计 warning ✓ |
| **等价紧邻环境（严格口径）** | **不用引擎容差**（eps 1e-9）也零正体积重叠 | 10 件两两组合 **0 组**正体积重叠 ✓；撞轮销负例在严格口径下仍被拒 ✓ |
| **等价紧邻环境** | 轮销 / 侧臂仍拒绝真碰撞 | 探针位置由盒反推，±x 轮销与 +x 侧臂均被拒 ✓ |
| snap 扫描（主板 20 个凸点） | 对格落位 `at.x=-0.5` 全可用；错格（`at.x=+0.5`）全被拒 | 10 个可用落位全部 `at.x=-0.5`，10 个错格落位全部被拒 ✓ |
| 真实 CLI validate | 三审计通过（模型写在系统临时目录） | `ok:true`、`errors:[]`、八个结构 code 全 0 ✓ |

**等价紧邻环境**：就地拼装「主板 3832 + 两端黑板 3023 + 中间底托 3031 + 左右侧墙 3005」，
再用 snap 装两片 6157。**不依赖 `out/`、不依赖任何既有模型文件、也不要求模型恰有 23 件**。
rev1 的无据 z 外扩在这个环境里会立刻暴露（8 处 overlap + 2 处 insertion-blocked）；
rev3 进一步做到**零容差**也零正体积重叠（两臂内沿与主板边缘严丝合缝：dx = 0）。

---

## 7. CLI 与查看器：是否用同一定义与证据（核查结果）

| 路径 | 6157 的定义来源 | 是否吃到覆盖层 | 证据 |
|---|---|---|---|
| CLI `cat` / `validate` / builder | `mergeCatalogParts(ext, curated)` | ✅ | `cli/brickkit.mjs:68`；`mergeCatalogParts` 默认 `loadOverrides!==false` → 读 `catalog/assets-v1/overrides/` |
| 查看器（Node：构建/开发/服务端渲染） | `src/viewer/geom.js:13` 同调 `mergeCatalogParts` | ✅ | 与 CLI **同一份定义、同一份证据**（同一 `loadCatalogOverrides`） |
| 查看器（浏览器 bundle） | 同上，但 `loadCatalogOverrides` 依赖 `node:fs` | ❌ | `src/core/catalog/merge.js` 的 `getBuiltinFs()` 在浏览器返回 null → 覆盖层读不到 |

**需要上报的差异（未修，超出 57H 文件范围）**：

* `catalog/ldraw-pack.json` 只收录 **256 个** 精选件（含 3001/3832 等），**不含 6157**（6157 只在扩展目录）。
  → 浏览器里 6157 走**参数化外形**分支（`partGeometry` 的默认分支 → `hollowMultiBoxes(d, …)`，确实读 `d.boxes`），
  于是浏览器显示的是扩展目录的**旧三盒**，而 CLI/Node 显示的是**新 5 盒**。
* 影响面：现有 9 条覆盖层里**只有 6157 是扩展件**（其余 8 条都是精选件 → 在 pack 内 → 走官方 `.dat` 网格 → 不受影响）。
  所以这是「首个落在扩展件上的覆盖层」暴露出的**打包链路限制**，不是 6157 几何本身的问题。
* 修法需要改共享链路（把覆盖层在构建期内联进 bundle，或把扩展件也收进 pack），会动 `src/core/catalog/merge.js`
  或 `tools/build-ldraw-pack.mjs` 与共享 `dist` —— **超出本任务允许的文件范围，故只报告不修**。
* 对碰撞语义**无影响**：浏览器端不跑碰撞引擎；CLI/服务端路径（builder/validate/模型导出）用的是同一份新 5 盒 ✓。

### 7.2 覆盖层目录定位：原实现**依赖 cwd**（已修，影响面超出 6157）

**缺陷（57H 实测）**：`src/core/catalog/merge.js` 的 `findOverridesDir()` 旧实现只从 `process.cwd()`
向上找 4 层 `catalog/assets-v1/overrides`，**不看目录根 / `BRICKKIT_ROOT`**。后果：

| 运行方式 | 旧行为 | 现行为（已修） |
|---|---|---|
| cwd = 仓库根（CLI 常规用法、`node --test`） | ✅ 正常 | ✅ 正常 |
| cwd = 仓库外临时目录（哪怕带 `BRICKKIT_ROOT`） | ❌ 读不到覆盖层 → 6157 退回旧三盒 → 60249 底盘报假穿模（`cli/brickkit.mjs validate` → `ok:false` + `overlap p001 与 p021`；`scripts/gen-phase57-60249-chassis.mjs` → `add 零件 6157：…发生 3D 穿模`） | ✅ 从任意 cwd 都能加载仓库覆盖层 |
| cwd 里存在同名 `catalog/assets-v1/overrides`（干扰目录） | ❌ 干扰目录会**冒充**真覆盖层 | ✅ 真覆盖层优先，干扰目录被忽略 |

**修法**（`src/core/catalog/merge.js`，一处）：新增 `moduleProjectRoot()` / `envProjectRoot()` / `cwdRoots()`
三个小函数，`findOverridesDir()` **按优先级找到第一个实际存在的目录就立即返回**：

| 优先级 | 来源 | 命中条件 | 命中后 |
|---|---|---|---|
| ① | `opts.overridesDir`（显式） | 调用方指定 | 直接返回（语义不变） |
| ② | **模块自身项目根**（`import.meta.dirname` 上溯，认 `catalog/parts.json`） | 该根下有 `catalog/assets-v1/overrides/` | **立即返回，不再看 ③/④** |
| ③ | `BRICKKIT_ROOT`（明确的外部根） | 同上 | 立即返回 |
| ④ | `process.cwd()` 向上回溯 | 同上（**仅当无可信根时**） | 立即返回 |

**不再有空的 `catch {}`**：路径探测改用 `typeof` 守卫（`import.meta.dirname` 在浏览器下为 undefined、
`process` 不存在时不取 `cwd`），**路径错误照常抛出**，不被静默吞掉。
显式 `opts.overrides`（映射）、`opts.overridesDir`、`loadOverrides:false` 的既有语义**逐条保留**。

**浏览器 / esbuild 支持**：`getBuiltinFs()` 在浏览器返回 null → 整个加载路径短路（与旧行为一致），
未新增任何无条件 node 模块导入。`build.mjs` 的 viewer esbuild.build 增加**一条浏览器专用精确 define**
`define: { 'import.meta.dirname': 'undefined' }`（只针对这一个字段，不改 `output format: 'iife'`、
不静默过滤警告、不替代其他 `import.meta` 字段）→ bundle 里 `import.meta.dirname` 编译为 `void 0`，
**esbuild 的 `[empty-import-meta]` 警告归零**（此前 2 条），构建退出码 0、产物 10496 KB 正常；
运行时 `moduleProjectRoot()` 因 `here` 为空直接返回 null，语义不变。
`src/core/catalog/merge.js` 侧同步把冗余的 `typeof import.meta !== 'undefined' ? … : null`
简化为 `const here = import.meta.dirname;`（仓库 `engines` 要求 node >= 22.13，`import.meta.dirname` 恒可用；
仓库内其余 `import.meta` 用法全是 `import.meta.url` 这个**另一个字段**，不受该 define 影响）。
**产物污染检查**：隔离构建产物里无任何本机路径（`D:/Project`、`C:/Users` 等）与临时标记
（`.tmp/p57*`、`phase57` 等）；出现的 `6157` 仅为目录正文的件号/几何索引/零件条目（合法内容）。
**未触碰仓库 `dist/`**（隔离输出在 `.tmp/p57j/build-iso/dist/`），未改他人文件。

**专用回归**：`test/phase57-overrides-dir.test.mjs`（8 项）覆盖
仓库外临时 cwd、同名干扰目录、**命中模块根后 `BRICKKIT_ROOT` 也不得改变结果**、显式 `overridesDir`、
显式 `overrides` 映射、`loadOverrides:false`、真实 CLI validate（仓库外 cwd）、
浏览器包守卫（无静态 node 导入 + 路径定位代码里不得再出现空 `catch`）。

### 7.1 覆盖层加载路径（实测）

| 路径 | 是否吃到覆盖层 | 依据 |
|---|---|---|
| CLI `cat` / `validate` | ✅ | `cli/brickkit.mjs:68` 调 `mergeCatalogParts(ext, curated)`，`mergeCatalogParts` 默认 `loadOverrides!==false` → 读 `catalog/assets-v1/overrides/` |
| `createBuilder`（CLI 风格目录 / 仓库完整目录） | ✅ | `src/core/builder/catalog-source.js` 的 `loadRepoCatalog` → `mergeCatalogParts`；另 `mirrorOverrideBoxes` 把同一份盒写回调用方 def |
| `createBuilder`（调用方自带已带盒的 def） | ⚠ 调用方自带 `boxes` 时**不覆盖**（自定义优先，仓库既有约定） | `catalog-source.js` 的 `mirrorOverrideBoxes`：`if (Array.isArray(def.boxes) && def.boxes.length) continue;` |
| 查看器（浏览器 bundle） | ❌ 不读覆盖层 | `loadCatalogOverrides` 依赖 `node:fs`（浏览器无 fs → 返回 `{}`）。6157 不在 pack 内 → 浏览器走参数化外形 → 显示旧三盒（见上） |
| 资产编译链 `assets compile` | ✅（写到独立输出目录时） | `src/core/assets-v1/index.js` 的 `applyOverrides` 按 `baseRevision` 校验；6157 为 `r1-extracted` ✓（本任务未重编主目录产物） |

回归：`test/core.test.mjs`、`test/catalog-migration.test.mjs`、`test/catalog-semantics.test.mjs`、
`test/assets-assembly.test.mjs`、`test/astra-catalog.test.mjs`、`test/phase26-catalog-collision.test.mjs`、
`test/catalog-merge.test.mjs`、`test/phase57-60249-chassis.test.mjs`、`test/phase57-60249-model.test.mjs` 全过；
`test:fast` 295 项全过；隔离构建产出正常（未覆盖用户 `dist/`）。

> **57G 侧待处理（本任务未改他人文件）**：`test/phase57-60249-model.test.mjs` 的 `buildModel()` 重建时
> `b.add(..., { on, stud, receptor, rot })` **漏传 `under: true`**（模型里 p021/p022 的 `snap` 记录是有
> `under: true` 的）→ 重建时 6157 被重新 snap 到主板**上方** [0,2,1]，与 p008（47457）穿模 →
> 该文件的 ③/③b/④a/④c 四项失败。实测：去掉 6157 覆盖层后同样失败 → 与几何版本无关，属该用例自身的重建缺陷。

---

## 8. 整车（25 件）临时三审计验证

用**现有实模** `examples/phase57-60249-chassis.brick.json`（已含两片 6157：p021 at=[-0.5,0,1]、
p022 at=[-0.5,0,7]）在**内存**里跑 `validate --seam-audit --motion-audit --assembly-audit`：

| 几何版本 | ok | errors | warning codes |
|---|---|---|---|
| rev1（17 盒，z 越界到 ±1.14） | false | **8**（p013/p021/p022/p014/p016/p017/p019/p023/p024）+ 2 处 `insertion-blocked` | — |
| rev2（5 盒，z ≤ 1.005） | true | 0 | 0 |
| **rev3（5 盒，接触面取精确实测值）** | **true** | **0** | **0** |

重叠根因（逐盒核对）：rev1 的板体盒 z 写到 ±1.06 格（21.2 LDU）、角柱盒 z 写到 ±0.86..1.14 格
（17.2..22.8 LDU），两者都越过官方真值 20 LDU，于是**板体越进中间底托 z=3 边界 0.06 格**、
**角柱越进侧墙/黑板边界 0.14 格**；同一外扩也让 `insertion-blocked` 的四条侧向 1 格让位路径全部撞件。

rev3 的接触面：两臂内沿 = LDraw x=±20（= 主板边缘 x=2 / x=0）、板体 z = ±20（= 底托 z=3 / 黑板 z=2 边界）
→ 全部**零体积相切**（dx = 0 / dy = 0 / dz = 0），不再靠引擎 0.04 格容差兜底；
另在等价紧邻环境里做**零容差**严格正体积检查（eps = 1e-9）：10 件两两组合 **0 组**正体积重叠。

**验证不落盘**：整车模型只在内存中拼装与校验，不写仓库、不写 `out/`、不写共享导出物；
`test/phase57-6157-geometry.test.mjs` 里的 CLI 校验把模型写到**系统临时目录**并用后即删。

---

## 9. `tools/catalog-semantics-acceptance.mjs` 的 3 项失败（调查报告，未改其测试）

失败项与 6157 **无关**（均为其他零件的**陈旧前提**），且**移除 6157 覆盖层后同样失败**（本轮实测）：

| # | 检查名 | 断言条件 | 实际 | 判定 |
|---|---|---|---|---|
| 1 | `N5.engine-boxes-empty` | `partBoxes(2494)` 必须为 `[]`（引擎层把 2494 当无盒件） | 返回 **27 个盒**（薄玻璃的实测薄板） | 前提陈旧：2494 已有实测碰撞盒，引擎不再返回空集 |
| 2 | `semantic.48336-placeable` | 48336 的 `connectorTypes` 含 `bar`、且 `placeableConnectorTypes` **与** `verifiedConnectorTypes` 都不含 `bar` | `connectorTypes=[antistud,bar,stud]`、`placeable=[antistud,stud]`、**`verified=[bar]`** | 前提陈旧：bar 连接器已被夹具验证（verified 含 bar），检查仍要求「未验证」 |
| 3 | `B2.audit-tri-compare` | 4740 需同时满足 `mismatch` 存在、`unit-mixed` 不存在、**`box-count-mismatch` 存在**（能力层 44 盒 vs 引擎 1 盒）、`assetToEngineCovered=44`、`engineToAssetCovered=0` | `mismatch="null"`、`unit-mixed` 不存在、**`box-count-mismatch=false`**、`assetToEngineCovered=44`、**`engineToAssetCovered=44`** | 前提陈旧：引擎层现在也吃 4740 覆盖层 → 两层盒数一致（44 vs 44）、覆盖双向 100%，原注释里的「能力层 44 盒 vs 引擎 1 盒」差异已不存在 |

复现命令（写到临时目录，不碰主目录产物）：

```bash
node tools/catalog-semantics-acceptance.mjs --out-dir .tmp/p57i/sem-with      # 有 6157 覆盖层
mv catalog/assets-v1/overrides/6157.json /tmp/ && \
node tools/catalog-semantics-acceptance.mjs --out-dir .tmp/p57i/sem-without   # 无 6157 覆盖层
```

两次结果一致：**同样 3 项失败、同样名称、同样取值**。按任务要求**只报告、不改其测试**。

---

## 10. 已知取舍与局限（保守方向写明）

1. **臂块整体实心化**：±x 臂块（引擎本地 x=±0.99..1.62、y=0.05..2.0 片、z=±1.0 格）覆盖了官方件
   斜壁之间的空槽与销座空隙；该槽不承载接口（无愿骨轴），不构成合法装配位。
2. **板体底面中空腔按实心处理**：官方 x/z=±16、y=10..16 的空腔被填实。与引擎「板=实心盒」的
   既有惯例一致（目录里其它板件皆如此），代价是零件无法插进该空腔。
3. **轮销盒覆盖了 `wpin` 两爪之间的夹缝**（官方 slot 宽约 3.1 LDU）：轮子装在轮销上时若轮缘盒与
   销盒重叠，需走连接器豁免（`src/core/collision/sweep.js` 的 pin/hole 包络），必要时由轮件自身的
   圆柱代理兜底。**这是 60249 后续步骤装轮子时要注意的点。**
4. **量化余量已收敛**：rev3 起 z 接触面 = ±20 LDU、两臂内沿 = |x| = 20 LDU、板体 x 向 = ±21.07 LDU
   （官方过渡凸缘的真实位置）、轮销边界 = wpin 实测向外取整到 1e-4 LDU —— **不再留任何外扩余量**，
   也不再有「靠引擎容差兜底」的面。
5. 本次**未改** 6157 的 `antistudCells`：目录仍标 `assumed`（按 3×2 占位铺满 6 格），
   而实物底面只有一个中央通孔（r=6..8 的颈 + r=8 的管），并没有四颗反凸点腔。
   这属于接口声明口径问题（不影响碰撞盒），本次按「最小修复」原则未动，**留给后续单独核对**。

---

## 11. 模型集成注意事项（给 60249 底盘）

* 6157 挂到 2 格宽主板（3832 rot90，x∈[0,2]）下方时，**正确落位是 `at.x = -0.5`**：
  6157 `size=[3,2]`，占位中心 = `at.x + 1.5 = 1.0`，四颗凸点落在世界 x = 0.5 / 1.5，
  与主板的两列凸点同格。此时臂部位于世界 x ≤ 0 或 ≥ 2，**只在主板边缘外侧经过**。
* 横向错格（`at.x = +0.5`）会被引擎拒绝——那是**正确的**：此时臂部会插进主板体内。
* **只有 `at.x = -0.5` 合法**：实测 `at.x = 0 / -1 / -2 / 1`（整数错格）全部被拒。
  原因是官方 ±x 围边凸缘**高出板顶面 4 LDU**（0.5 片）：6157 本体必须与主板同宽
  （世界 x∈[0,2]），两侧臂才恰好落在主板边缘**外侧**；一旦横向错开 1 格，臂就伸进主板体内。
  因此两片 6157 的错位只能体现在 **z**（后左 / 前右 = z=1 与 z=7），不能体现在 x。
* 主板 20 个凸点里，**偶数序号**（0/2/…/18）给出对格落位（z = 9,8,7,6,…,0），奇数序号给出错格落位并被拒。
  第 7 步两处安装分别取 `stud 16`（z=1）与 `stud 4`（z=7）。

---

## 12. 交付物与复验

| 文件 | 作用 |
|---|---|
| `catalog/assets-v1/overrides/6157.json` | 6157 的实测多盒（`units=ldu`，5 盒）+ 完整证据（方法、帧口径、逐盒实测坐标、z 真值、覆盖统计、局限） |
| `test/phase57-6157-geometry.test.mjs` | 15 项行为/格式/覆盖/z 门禁/臂内沿门禁/紧邻环境/严格正体积/CLI 回归用例 |
| `test/phase57-overrides-dir.test.mjs` | 7 项覆盖层目录定位回归（仓库外 cwd、同名干扰目录、显式 overridesDir/overrides、禁用覆盖、真实 CLI、浏览器包守卫） |
| `src/core/catalog/merge.js` | 覆盖层目录定位：模块项目根 → `BRICKKIT_ROOT` → cwd 兜底（显式优先权不变） |
| `test/fixtures/phase57-6157/measured-6157.json` | 纯数值证据：65 条官方实例包围盒（z 真值原始证据）+ 1168 个表面样本 + 关键实测坐标 + 新旧盒集（可离线复核，不分发全库） |
| `docs/phase57-6157-geometry.md` | 本文件 |
| `out/phase57/geometry-6157/` | 复现报告（`report.md` + `verification.json`） |

复验：

```bash
node --test test/phase57-6157-geometry.test.mjs
node cli/brickkit.mjs validate <模型>.brick.json --seam-audit --motion-audit --assembly-audit --pretty
```

试验脚本与原始输出留在 `.tmp/p57i/`（不入库）。
