# 人仔关节姿态（实例级）最小管线：实现交付与集成点

> 性质：**代码已准备、core 内未接线**。本阶段新增一组纯函数 + 受控派生几何 + loader/viewer 烘焙通道 + 独立测试；
> **未修改** `src/core/core.js`（另一任务独占）、60239 生成器、官方 `catalog/ldraw/parts/`、
> `catalog/parts.json`、`catalog/assets-v1/`、资产锁 `contentHash`、`examples/*.brick.json`、任何既有测试的断言。
> 遵守约束：不重置/清理/提交/推送；不降低结构/视觉门槛；不扩大 `allowCollision`；不伪造扣合；
> 不把「网格转了、盒没转」当坐姿；不在 core 内接线（本阶段）。
> 全部结论来自本会话实读文件与实跑命令；未跑到的检查明确写「未运行」。

---

## 0. 结论先行（含部分完成 / 不可用声明）

1. **已实现「实例级关节姿态」的最小管线**：`pose` 是零件实例上的一个字段（`p.pose`），
   缺省/`'stand-v1'` = 站姿（恒等，逐字节不变）；`'seated-v1'` = 屈腿坐姿。
   坐姿的**显示网格**、**碰撞多盒**、**连接器位置**共享 `src/core/part-pose.js` 里**同一个
   `jointTransform()`**（Rodrigues 刚体变换）——不是「只旋转显示网格」。
   派生 `.dat` 的 type-1 矩阵由 `poseMeshMatrix()` 生成，与 `posePartBoxes()` 同源，测试逐位闭环。
2. **角度来自官方几何与物理正交关系推导，不捏造**：髋轴 = 过 `(0,12,0)` LDU、沿 X 的直线
   （`s/3815s01.dat:43` 的 `4-4cylc` 圆柱轴）；屈腿 `-90°` 来自「LDraw `+y` 向下 → 大腿水平
   朝前 `-z`」的正交关系（`R_x(-90)`），**不是**从 60239 page-33 猜的经验角——page-33 只画
   「掀顶→整只插入」箭头，未给屈腿角度数值（`docs/60239-seated-minifig-plan.md:23,111`）。
3. **站姿默认完全不变**：`poseGeometryKey` 站姿键 = 旧 `part|color`；`buildPart` 站姿走官方
   `.dat` 原路径（含前序「锚点修复」`anchorYCorrection`）；`posePartBoxes`/`posePartConnectors`
   站姿返回输入数据的浅拷贝（恒等）。既有 `test/ldraw-loader.test.mjs` 等回归全绿（见 §5）。
   `src/ldraw/loader.mjs:164-221` 的既有锚点修复代码**未被覆盖**（用 import + 增量编辑，先读后改）。
4. **CLI / viewer 按实例 pose 区分 cache key**：`buildModelGeometries` 与查看器 `geomFor`
   都用 `poseGeometryKey(part,color,pose)`。同一 part 号站姿 `73200|14` 与坐姿
   `73200|14|pose=seated-v1` 是两份**不同几何**的 data 条目，绝不共享网格（测试 16 实证）。
5. **部分完成 / 未完成（不冒充可用）**：
   - **core 内未接线**：`partBoxes` / `partConnectors` / `validate` 目前仍不认识 `p.pose`，
     坐姿件的碰撞盒与连接器仍会被引擎按站姿读取。**所以坐姿目前只能用于烘焙/显示，不能用于
     validate** —— 这正是本阶段「可准备代码但不在 core 内接线」的边界。精确接线点见 §3。
   - **重力搁置语义（restSupports）缺失**：`docs/60239-seated-minifig-plan.md:161` 登记的
     `restSupports[]` 仍只在设计里，core 未改；任何「坐进驾驶舱」摆位仍报 `floating`。
   - **手臂姿态未完成**：`76382` 是固定矩阵 shortcut，握方向盘需另作带臂 shortcut + 同步 4 盒；
     座舱方向盘位置（plan §6.4 `p007 73081`）未定案，无官方可复核角度。
     本阶段 `POSES` **不含任何臂 joint**，`SHOULDER_PIVOT_LDU` 仅作证据登记，
     明确标注「未完成」，不编造 driving 角度（测试 18 钉死）。
   - **BOM 不变**：未增/删任何零件；`examples/60239.brick.json` 与 `p18` 的 `parts.length===91`
     未触碰。坐姿是**同件号姿态变体**，靠实例 `pose` 选派生网格，不是加一件坐姿腿。
   - **官方目录 / 资产锁未动**：派生几何放仓内受控扩展 `src/ldraw/pose-assets/`，记录来源许可
     与 10 个官方输入的 sha256；`catalog/ldraw-full` **未跟踪素材不作为唯一依赖**
     （`git ls-files` 确认所用官方件都已在 `catalog/ldraw/parts/` 跟踪，见 §4.3）。

---

## 1. 官方几何证据（逐条可复核，本次会话实读）

| 事实 | 证据 |
|---|---|
| 73200 是 shortcut，只引用一次 3815c01、无旋转 | `catalog/ldraw/parts/73200.dat:20`（`1 14 0 0 0 … 3815c01.dat`，Physical_Colour 锁黄色 14） |
| 3815c01 = 胯 + 双腿，单位矩阵 | `catalog/ldraw/parts/3815c01.dat:24-26`（`3815`@0、`3816`/`3817`@`(0,12,0)`，全 `1 0 0 0 1 0 0 0 1`） |
| 髋轴沿 X、过 y=12 | `catalog/ldraw/parts/s/3815s01.dat:43-46`：`4-4cylc/4-4disc/4-4edge` 在 `y=12, x=-9.92..9.92`；`4-4edge.dat` 基元圆在 XZ 面、轴向 Y，被实例矩阵映到世界 X；`hipstud @ ±10,0,0`（`:29-30`）是胯顶榫不是腿枢轴 |
| 腿子件原点恰在髋轴上 | `3815c01.dat:25-26` 腿实例平移 `(0,12,0)` = 髋轴高度 |
| LDraw `+y` 向下 | `catalog/ldraw/parts/3001.dat` / `s/3001s01.dat`：凸点在 `y=0/-4`、砖体 `y=4..24`；`3816.dat`/`3817.dat` 腿长轴即 `+y`（脚在 `y=28` 侧） |
| 人仔正面 = `-z` | `catalog/assets-v1/definitions/73200.json` `canonicalFrame.sourceToCanonical` 注「LDraw 正面朝 -z」 |
| 腿「下移 12 对齐胯」是建模 HELP | `catalog/ldraw/parts/3816.dat:7`、`3817.dat:7` `!HELP Move down 12 units` |
| 臂抬角是建模 HELP，非运行时参数 | `catalog/ldraw/parts/3818.dat:8-13`、`3819.dat:8-13`（`0/-45/-90/-135`）；`76382.dat:13-17` 把臂手以固定矩阵烘焙 |
| 73200 目录盒 = 直立双腿两盒 | `catalog/parts.json` `parts.73200.boxes`：`[[-0.98,0.98,0,4.63,-0.45,0.55],[-0.9,0.9,2.38,5,-0.5,0.5]]`；`ldrawOrigin[1]=5` |
| 76382 目录盒 = 固定姿态四盒 | `catalog/parts.json` `parts.76382.boxes`（4 盒） |
| 73200 无底面受体、髋榫在胯顶 | `catalog/parts.json` `parts.73200.antistudCells=[]`、`minifig.pegs=[[-0.5,6,0],[0.5,6,0]]`；本次 `partConnectors` 实测 `receptors=[]`、`studs=2 minifig:peg` |

### 屈腿角推导（唯一数值来源，不编造）

```
LDraw 本地帧 L：x 右、y 下、z 后；人仔正面 = -z。
站立腿长轴 = +y（垂下），脚在 y=28 LDU 侧。
坐姿标准姿态 = 躯干竖直、大腿水平（物理正交），即把「垂下 +y」转成「水平朝前 -z」。
绕髋轴（X）R_x(θ)：(0,1,0) → (0, cosθ, sinθ)。
令 = (0,0,-1)：cosθ=0, sinθ=-1 ⇒ θ = -90°。
R_x(-90) 行主序 = [1,0,0, 0,0,1, 0,-1,0]（= poseMeshMatrix('seated-v1','3816.dat')）。
子件实例原点 (0,12,0) 恰是髋轴上一点 ⇒ type-1 行 = pos(0,12,0) + 该矩阵。
```
本次实跑核对：脚端 `(0,40,0)` 经变换 → `(0,12,-28)`（y 落髋轴高度、z 前伸 28 LDU），
与「大腿水平朝前」一致（测试「变换自洽」断言）。

---

## 2. 代码交付清单（本阶段新增 / 增量修改）

| 文件 | 性质 | 内容 |
|---|---|---|
| `src/core/part-pose.js` | **新增** | 纯函数层（零 import、浏览器安全）：`POSES`/`HIP_AXIS_LDU`/`SEATED_ANGLE_DEG`/`SHOULDER_PIVOT_LDU`、`normalizePose`/`isStanding`/`poseGeometryKey`/`poseForPart`、`jointTransform`/`rotatePointLdu`/`poseLduBox`、盒帧↔LDU 互转、`posePartBoxes`/`posePartConnectors`/`poseMeshMatrix` |
| `src/ldraw/part-pose.mjs` | **新增** | 受控派生几何入口：`INPUT_HASHES`（10 个 sha256）、`DERIVED_LICENSE`（CC BY 4.0/2.0）、`verifyInputHashes`、`officialSubfileLines`/`officialShortcutColor`、`buildPoseDatText`（纯函数生成派生 .dat）、`poseAssetFile`/`poseResolverHook` |
| `src/ldraw/pose-assets/73200-seated-v1.dat` | **新增（派生几何）** | `Unofficial_Subpart`，仅把 3815c01 的两条腿子件换成 `R_x(-90)` 实例矩阵；胯 `3815` 保持单位阵。头部写明来源、许可、角度依据、输入哈希 |
| `src/ldraw/loader.mjs` | **增量修改**（先读锚点修复防覆盖） | `import` 3 行；`buildPart` 增 `pose` 参数（站姿原路径不动、非站姿读受控派生 .dat、缺件返回 null 不静默回退）、`built.pose` 溯源；`buildModelGeometries` 的 `builtCache`/`data` 键改 `poseGeometryKey`。**既有 `anchorYCorrection`（第 164-221 行）完整保留** |
| `src/viewer/main.js` | **增量修改**（2 行，不与既有大 diff 冲突） | `import { poseGeometryKey }`；`geomFor` 的 `key` 从 `` `${p.part}|${p.color}` `` 改为 `poseGeometryKey(p.part,p.color,p.pose)`。`geomFor` 不在既有 diff 改动区内 |
| `test/minifig-pose.test.mjs` | **新增** | 18 个独立用例（坐姿/站姿/四向/错误 pose/网格-碰撞一致性/哈希/未完成登记），不修改任何既有断言 |
| `docs/minifig-pose-implementation.md` | **新增（本文）** | 集成点、阻塞、证据 |

**未运行 `node build.mjs`**：`dist/viewer.html` 是前序会话已修改的构建产物（另一任务独占），
不覆盖它。改用内存 esbuild `write:false` 冒烟验证 viewer bundle 编译通过且含 `poseGeometryKey`
（见 §5）。

---

## 3. 精确集成点（后续 core 接线任务，本阶段**未动 core.js**）

> 铁律：接线后 `partBoxes` / `partConnectors` 必须对**有 pose 的实例**返回「姿势后的盒/连接器」，
> 且两者与显示网格共用 `jointTransform`。`part-pose.js` 已把高层纯函数备好，core 只需在各
> 调用点把 `def.boxes` / `partConnectors()` 结果过一遍 pose；**站姿恒等**，不改默认行为。

### 3.1 `core.partBoxes`（最干净的注入点）

`src/core/core.js:554` `partBoxes(p, def)` 第 559 行 `const custom = def.boxes` 直接读目录盒。
两种接法（二选一，推荐 A，改动面最小、不改 `partBoxes` 内部）：

- **A（推荐）**：在 `validate` 的 `boxesMap` 构造 `core.js:3176` 改一行：
  ```js
  // 原：boxesMap.set(p.id, partBoxes(p, def));
  boxesMap.set(p.id, partBoxes(p, { ...def, boxes: posePartBoxes(
      def.boxes || [], p.pose, p.part, def.ldrawOrigin?.[1] ?? def.h) }));
  ```
  同步 `builder.js:259`（`partBoxes` 包装）、`builder.js:838,844,1026,1066,1071`、
  `core.js:1153,1213,1945,3442-3443` 等所有 `partBoxes`/`def.boxes` 直读点。
  **风险**：`def.boxes` 缺省的旧件走 `partBoxes` 按 `kind` 分类路径，此时没有可变换的多盒，
  须明确「pose 只允许用于带 `def.boxes` 的登记件」（`poseForPart` 已按 part 白名单约束），
  否则报错，不要静默退化。
- **B**：在 `partBoxes` 函数体开头（`:555` 之后）对 `p.pose` 做一次性 `def = {...def, boxes: posePartBoxes(...)}`，
  一处覆盖所有调用点。会改 `partBoxes` 本体（另一任务独占，本阶段不碰）。

`posePartBoxes(defBoxes, pose, partId, originPlates)` 返回与 `def.boxes` 同形（y 片、占地中心系）的姿势盒；
本次实测 `seated-v1` 输出：
```
腿盒 [-0.98,0.98,2.375,4.875,-0.452,1.4]   （y 抬到髋轴 2.375 片、z 前伸到 1.4 格）
胯盒 [-0.9,0.9,2.38,5,-0.5,0.5]            （不变）
```

### 3.2 `core.partConnectors`

`src/core/core.js:1287` `partConnectors(p, def)`；`validate` 的 `connMap` 在 `core.js:3259`。
接线：
```js
const raw = partConnectors(p, def);
connMap.set(p.id, posePartConnectors(raw.studs, raw.receptors, p.pose, p.part, {
  worldToLocal, localToWorld, toLdu, fromLdu,   // 由 core 的 partCenter/rotateLocalVec/localToWorld 组合
}));
```
同步 `builder.js:107,984,1066,1072,1098,1107,1202,...` 的 `partConnectors` 调用点。
**73200/seated-v1 当前 `members.connectors=[]`**：髋榫 `minifig.pegs` 长在**不转的胯件 3815** 上，
故连接器位置不变（`posePartConnectors` 返回原样、零 `rotatedDirs`）——这是正确的物理结论，
不是漏做。若后续给臂/手加姿态，需在 `POSES` 的 joint `members.connectors` 里登记 label 前缀，
并提供上面 4 个坐标回调（模块保持零 core 依赖）。

### 3.3 模型数据契约

`examples/60239.brick.json`（后续集成阶段才写，本文不写）：
```jsonc
{ "id":"p161", "part":"73200", "color":14, "at":[...], "pose":"seated-v1" }
```
- `p.pose` 缺省 = 站姿；`normalizePose` 对未知值抛中文错，绝不静默退站姿。
- **BOM 不变**：不加件、不换件号、不改 `parts.length`。
- `pose` 字段需补进 `docs/数据格式.md` 字段表，并注明「非连接接触不得计为扣合」。

### 3.4 重力搁置（restSupports）与既有断言联动

接线后仍**不能**把坐姿人仔直接摆进座舱宣称完成：
- `restSupports[]`（plan §3.1）仍缺，core 支撑图无「搁置边」，摆进去仍 `floating`；
- 座舱承重面唯一合法 `on`/`planeY` 未定案（plan §6.4）；
- `p18:30-31` 钉 `connectedComponents===4`、`test/60239-manual-fidelity.test.mjs:153-163`
  钉「人仔仍在车体外 / 73200 receptors=0」、`p18 ⑶` 钉 `status==='complete'`（现状已红）。
  这些断言须在证据充分后**统一更新**，不得先改断言凑绿、不得改回 `complete` 掩盖。

---

## 4. 受控派生几何：来源、许可、输入哈希（不依赖 ldraw-full 未跟踪素材）

### 4.1 放置与许可

- 派生件：`src/ldraw/pose-assets/73200-seated-v1.dat`，头标 `0 !LDRAW_ORG Unofficial_Subpart`
  与 `0 !LICENSE Licensed under CC BY 4.0 : see CAreadme.txt`，**不冒充官方件、不回写官方目录**。
- 几何来源全部是仓内**已跟踪**官方 LDraw 镜像（`git ls-files` 确认在 `catalog/ldraw/parts/`）：
  `73200/3815c01/3815/3816/3817/76382/3818/3819/3820.dat` + `s/3815s01.dat`，
  许可 CC BY 4.0（各 .dat 头）/ CC BY 2.0（`catalog/assets-v1/definitions/73200.json:11-13`
  `source.license`），官方许可页 `https://library.ldraw.org/license`。
- `catalog/ldraw-full`（未跟踪，`git ls-files` 返回空）只是 `loader.mjs:27` 的优先解析位；
  本模块的 `INPUT_HASHES`/`buildPoseDatText` 一律读 `catalog/ldraw/`，**不以它为唯一依赖**。

### 4.2 输入哈希（sha256sum 实测，`src/ldraw/part-pose.mjs` 的 `INPUT_HASHES` 逐条登记）

```
2af56c59d7e53416b62548403ab55edf5426ef36a9554dd9c32c1ddf63fde4a7  catalog/ldraw/parts/73200.dat
aa9b5ceb0176693142e13ed08b58b9d760a95d8176c535359da3e819477525e9  catalog/ldraw/parts/3815c01.dat
97817b8d90131f69072c3caaff606591ea96aa766f7ec8cd5b570e0bd2abca06  catalog/ldraw/parts/3815.dat
e8c09f1639b6ce3b38c975f44e71a1e3fb80fe61a37c96da63f8866eafd832bb  catalog/ldraw/parts/3816.dat
90510c11a90f6599bc14005e2a41b89cc625e71e41b5f8b54f62f44ffb9513fd  catalog/ldraw/parts/3817.dat
791653113e0304bb4e6b584d1d252d2ea5af85ea50be9c2e0afa9a07526344cb  catalog/ldraw/parts/s/3815s01.dat
c126609ddcc8cfc0923c146ced4608d9d2e5d79624293f40816230ad8d768b01  catalog/ldraw/parts/76382.dat
26c380709d59d175ef5441a3014aad60392b40f4c7c94db6651450b03b58d088  catalog/ldraw/parts/3818.dat
604c257daffba455d0a57523d7f2a36700a4ca25328714a555bf93d8f2c9b4cb  catalog/ldraw/parts/3819.dat
13959ac6763f2a1b5d8b076c99e73951b6eb9586ad486e32bf772a69a726f42f  catalog/ldraw/parts/3820.dat
```
`verifyInputHashes()` 本次实跑 `{ ok:true, mismatches:[] }`（测试「受控扩展」用例）。
任一源变化 ⇒ 必须重新生成派生件并复核矩阵/包围盒/哈希。

### 4.3 颜色口径（防「同一姿态不同色」）

`73200.dat` 是 `Physical_Colour` shortcut，在对 `3815c01` 的引用上把颜色锁成黄色 `14`。
`buildPoseDatText` 用 `officialShortcutColor()` 从 `73200.dat:20` 读 `14` 写进派生件三条 type-1 行，
而不是沿用 `3815c01` 子件行的 `16`（inherit）——否则派生件会跟随实例主色，与站立官方 .dat
渲染口径不一致。测试断言 `officialShortcutColor(ROOT)==='14'`。

---

## 5. 实跑命令与结果（本会话逐条）

| 命令 | 结果 |
|---|---|
| `node --test test/minifig-pose.test.mjs` | **18 tests, 18 pass, 0 fail** |
| `node --test test/minifig-pose.test.mjs test/ldraw-loader.test.mjs test/ldraw.test.mjs test/ldraw-anchor-fidelity.test.mjs test/minifig-audit-semantics.test.mjs test/p16c-cabin-minifig.test.mjs` | **71 tests, 71 pass, 0 fail** |
| `node --test test/core.test.mjs test/physics-audit.test.mjs test/viewer-xray.test.mjs test/p17c-superstructure.test.mjs test/p18-60239-full.test.mjs test/60239-manual-fidelity.test.mjs` | **60 tests, 59 pass, 1 fail**：唯一失败 `P18 ⑶ status=complete`（`'manual-fidelity-in-progress'` vs `'complete'`），与 `docs/60239-seated-minifig-plan.md:154` 登记的既有冲突一致，非本方案引入（未改 60239 模型/meta） |
| `node --input-type=module -e "<esbuild write:false 内存打包 src/viewer/main.js>"` | `esbuild bundle OK, bytes=5535674`，含 `poseGeometryKey: true`（**未运行 `node build.mjs`**，不覆盖既有 `dist/viewer.html`） |
| `node --input-type=module -e "<buildModelGeometries 站/坐混合模型>"` | keys `["73200|14","73200|14|pose=seated-v1","73200|5|pose=seated-v1"]`，`noDat=[]`，`parts=3`，站/坐网格 bbox 不同（`DISTINCT mesh: true`） |
| `node --input-type=module -e "<verifyInputHashes>"` | `{ ok:true, mismatches:[] }` |
| `node --input-type=module -e "<box↔LDU 往返 / posePartBoxes / poseMeshMatrix vs 派生 .dat>"` | 往返恒等；`poseMeshMatrix('seated-v1','3816.dat')=[1,0,0,0,0,1,0,-1,0]` 与派生 .dat 行矩阵逐位相等；生成文本行 = 落盘资产行 |
| `sha256sum catalog/ldraw/parts/{73200,3815c01,3815,3816,3817,s/3815s01,76382,3818,3819,3820}.dat` | 10 个哈希如上 §4.2 |
| `git ls-files catalog/ldraw/parts/3815c01.dat catalog/ldraw/parts/3816.dat catalog/ldraw/parts/73200.dat` | 全部已跟踪；`git ls-files catalog/ldraw-full` 返回空（未跟踪） |
| `node --check src/core/part-pose.js src/ldraw/part-pose.mjs src/ldraw/loader.mjs src/viewer/main.js test/minifig-pose.test.mjs` | `OK`（`node --check` 逐个通过） |

**未运行**：全量 `node --test`（按任务约束只做定向验证）、`catalog-verify`、六向 `render`、
`diff`（仓库无 60239 实拍照片集，`docs/60239-minifig-audit-diagnosis.md:31` 已登记）、
任何写入 core/目录/模型/既有测试断言的操作、`node build.mjs`。

---

## 6. 测试矩阵（test/minifig-pose.test.mjs 18 例，全部通过）

| 组 | 用例 | 守护的不变量 |
|---|---|---|
| 官方证据 | 髋轴/角度/肩轴登记、输入哈希/许可/官方 DAT 未改 | 角度不拍脑袋改；派生件在受控目录 |
| 站姿 | 盒恒等、连接器恒等、缓存键=旧键、烘焙几何逐字节一致 | **默认完全不变**（含锚点修复） |
| 坐姿 | 派生 .dat 矩阵 = `poseMeshMatrix`、盒≠站姿且包住旋转后网格、网格面数相同但 bbox 不同、变换自洽 | **网格/盒/连接器共享同一关节变换**；不是平移、不是只转网格 |
| 四向 | `rot ∈ {0,90,180,270}` 世界盒非退化、`rot=90` 互换 x/z 跨度、站姿 4 向键一致 | pose 不破坏 `rot` 链路 |
| 错误 pose | 未知 pose/用错零件/盒数不符/派生件缺失/缓存键不共享 | 抛错或明确不可用，**绝不静默退站姿** |
| 烘焙 | `buildModelGeometries` 按实例 pose 分键、站/坐两份几何不同、`buildPart` 锚点仍生效 | CLI/viewer 不同姿态不共享网格 |
| 未完成 | `POSES` 无臂 joint、76382 无派生件、派生件不含臂子件行 | **手臂姿态明确未完成**，不捏造 |

### 网格-碰撞一致性（诚实口径）

- **旋转成员闭环**：坐姿腿盒 `[-0.98,0.98,2.375,4.875,-0.452,1.4]` **保守包住**坐姿两腿网格
  bbox（plate 化后 `[±0.975, 2.375..4.875, -0.45..1.4]`）；站姿腿盒同样包住站姿腿网格。
  即「腿网格与腿盒同步屈腿」，这是本管线要守的核心一致性（测试 7 实证）。
- **整件 y 顶的既有口径**：官方目录 `73200` 的胯盒 y 上限写 `5` 片，而官方 DAT 胯件实体
  （含顶榫）实测到 `6.375` 片 —— 这是**前序目录既有取舍**（`catalog/parts.json` `parts.73200.note`
  记「ly=6 是保持扣合后 at 仍为整数格的既有约定」），站姿与坐姿**对称存在**，不是本阶段引入的
  不一致。本文不擅自改它（不降门槛、不改目录）；后续 core 接线时若要收紧，须作为独立目录任务
  并同步 `catalog/assets-v1` / assetLock，不得借 pose 之名夹带。

---

## 7. 阻塞 / 未完成登记（不冒充可用）

1. **core 内未接线**（本阶段边界）：`partBoxes`/`partConnectors`/`validate` 不认识 `p.pose`，
   坐姿件的碰撞盒/连接器仍按站姿读取。→ 后续任务按 §3 接线，且必须在 `builder.js` 的平行
   调用点同步，否则 builder 摆放与 validate 判定会分叉。
2. **重力搁置 `restSupports[]` 缺失**：`docs/60239-seated-minifig-plan.md:161` 登记，core 未改；
   坐进驾驶舱仍 `floating`。座舱承重面未定案（plan §6.4）。
3. **手臂姿态未完成**：`76382` 固定矩阵；握方向盘需另作带臂 shortcut + 同步 4 盒 + 方向盘
   位置证据 + 官方可复核角度。本阶段只登记 `SHOULDER_PIVOT_LDU`，`POSES` 零臂 joint。
4. **资产锁 / 目录未同步**：本阶段派生几何在受控扩展，**未写** `catalog/parts.json`、
   `catalog/assets-v1/definitions/73200.json`、`catalog/assets-v1/index.json` 的 `contentHash`。
   若后续把 `poseVariants` 正式并入目录，须重跑 assets compile + assetLock（plan §3.3 同述），
   属独立任务。
5. **既有断言联动**：`p18:30-31`、`p18 ⑶`、`test/60239-manual-fidelity.test.mjs:153-163`
   仍钉「人仔在车体外 / status=complete」。`P18 ⑶` 现状已红（§5），与本阶段无关；
   坐姿落地后须在证据充分后统一改，不得先改断言凑绿。
6. **共用 LDraw 原点映射**（`docs/60239-manual-fidelity-repair.md:59-72`）：`76382/11303` 等件
   `--geom ldraw` 与 `--geom param` 烘焙盒不一致，属独立下一阶段问题，本阶段不触碰。
7. **`dist/viewer.html` 未重建**：既有产物被另一任务修改，本阶段用内存 esbuild 冒烟而非覆盖；
   viewer 源 `geomFor` 已改，须在集成阶段由构建任务统一 `node build.mjs` 再发布查看器。

---

## 8. 一句话给集成方

`pose` 是一个**实例级**字段；站姿恒等；坐姿 `seated-v1` 的显示网格（loader 派生 .dat）、
碰撞盒（`posePartBoxes`）、连接器（`posePartConnectors`）共用 `jointTransform()`，
cache key 由 `poseGeometryKey` 按实例区分。现在**只完成了烘焙/显示与纯函数**，
引擎判定层（core `partBoxes`/`partConnectors` + `restSupports` + 60239 生成器 + 目录/资产锁）
仍按站姿工作——**不得把当前状态宣称「60239 坐姿已可用」**。
