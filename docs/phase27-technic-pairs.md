# Phase 27 第一批：科技件真实扣合验证与修复（2026-12）

> 范围：`3706`/`3705` 科技十字轴、`4265a` 科技半轴衬、`3673`/`4459` 科技销、`32017` 科技梁 5×0.5，
> 以及由它们推出的通用科技轴向接口口径（销/轴 ↔ 圆销孔/十字轴孔）。
>
> 本轮只改 `src/core/connectors/`（`matching.js` 增量 + `compatibility.js` 增量），
> 新增 `test/phase27-technic-pairs.test.mjs` 与本文档。**没有**改碰撞模块、目录源/生成器、CLI、
> 模型、`dist/`、README 或任何冻结文件；没有提交、恢复、推送。

---

## 1. 结论速览

| 组合 | 结论 | 依据（几何） |
|---|---|---|
| `3673` / `4459` 圆销 ↔ `3700` / `3702` 圆销孔 | **支持** | 圆销杆半径 6 LDU = 圆销孔内孔半径 6 LDU；孔腔由前后两孔口聚合成 `[0,1]` 格 |
| `3705` / `3706` 十字轴 ↔ `3700` / `3702` 圆销孔 | **支持（可转动 + 可轴向滑动，不传扭）** | 十字轴外接半径 6 LDU = 圆销孔内孔半径 6 LDU；**能穿过 ≠ 锁死传扭** |
| `3705` 十字轴 ↔ `4265a` 十字轴孔 | **支持（扭矩链接，可沿轴滑移）** | `axlehol8` 十字截面 vs `axlehole/axl5hol8` ± 形孔 |
| `3673` 销 ↔ `32017` 五个孔 | **支持**（竖直孔轴） | 4 个梁孔孔心记录 + 第 5 孔双孔口 → 孔腔 `0.5` 格 |
| `3673` / `4459` 等标准圆销端 ↔ `4265a` 十字轴孔 | **不支持（明确拒绝）** | 十字孔内接圆半径 ≈3.54 LDU（臂侧壁 2 LDU），圆销杆半径 6 LDU，让不过去 |
| 未核实件 / 轴销混合件（`3749`/`11214`/`18651`/`18892`…）↔ 十字轴孔 | **保持 unknown（不拒绝、不硬当圆销）** | 与修复前一致；需要目录层补出「男/女角色 + 截面族」再收紧（§6） |
| 盲孔深度 / 摩擦等级 / 传扭 | **未建模** | 目录没有 `depth` 与摩擦元数据；本层只判几何配合（能装入、能连通），不判能否传扭 |

`test/phase27-technic-pairs.test.mjs`（14 项）逐条锁定上表：正向能真的扣上并 `validate` 通过，
反向（横向错位、轴向未插入、销尖贴孔口、轴线不同向、圆销插十字孔）一律拒，错位还会照旧报穿模。

---

## 2. 几何依据（全部可从仓库内已跟踪的官方 .dat 复算）

用 `catalog/ldraw/p/`（仓库内置镜像，已跟踪）复核，测试 `P27.10` 自动复算：

| 图元 | 关键尺寸 | 含义 |
|---|---|---|
| `peghole.dat`（圆销孔口） | `4-4edge` 半径 8 / **6** LDU | 内孔半径 **6 LDU** |
| `axlehol8.dat`（十字轴杆外形） | 顶点最外 `|x|=|z|=6` | 十字轴**外接半径 6 LDU** |
| `connect.dat`（标准圆销杆） | `4-4cyli` 杆身半径 **6 LDU**（8 LDU 是基座法兰，4 LDU 是内孔） | 圆销杆半径 **6 LDU** |
| `axlehole.dat` / `axl5hol8.dat`（十字轴孔） | ± 形轮廓：臂**侧壁 2 LDU**，内侧倒角最近点 `(2.5,2.5)` → **内接圆半径 ≈3.54 LDU** | 圆销（半径 6）**过不去**，只有十字截面能通过 |

两条通行性因此是**方向相反**的：

1. **圆销孔 ↔ 十字轴：能穿过**（外接 6 = 内孔 6）。只有绕轴转动 + 沿轴滑动 2 个自由度，
   不锁死、不传扭。第三方资料同样把它记为 1 rotational + 1 translational：
   <https://brickwiki.org/wiki/Technic_axle_to_Technic_hole>、<https://www.oreilly.com/library/view/the-unofficial-lego/9781457172342/ch04.html>。
2. **十字轴孔 ↔ 圆销：插不进去**（内接 3.54 < 圆销半径 6）。只有十字截面能进入，这才是扭矩链接。

> 「能穿过」与「锁死传扭」是两件事：本层只回答「这两件在几何上能否构成配合并因此连通」，
> 不回答「该配合能否传递扭矩」。所以十字轴穿过圆销孔算**连通**（与 `pin`↔`hole` 同为可转可滑的非锁死配合），
> 但不会被计入 `lockingClutchStats` 的抗弯锁死统计。

### 截面族分类（`compatibility.js`，可复算）

| 族 | 判据（官方 .dat） | 当前表内容 |
|---|---|---|
| `cross` | 销杆只由 `axlehol8.dat`（十字轴杆本体）+ `axleend*.dat`（轴端）构成，**且无** `connect*/confric*` 圆销族 | `3705`、`3706` |
| `round` | 销杆来自 `connect*/confric*`（标准圆销族），**且无**轴杆图元 | `3673`、`4459`、`2780`、`6558`、`4274`、`32054`、`65304`、`87082`、`44874`、`15100`、`65487`、`41680` |
| `unknown` | 其余（含 `3749`/`11214`/`18651`/`7222` 这类“轴销混合件”、轮销件） | 默认 |

`P27.11`/`P27.12` 会用 `catalog/ldraw`（已跟踪）复算：`cross` 表项必须「有 `axlehol8` 且无圆销族」；
`round` 表项必须「有圆销族且无轴杆图元」，并在合并目录内有 `pins`；已跟踪镜像内任何「裸轴 + 纯 `axlehol8`」
的件只要没登记进 `cross` 表，测试直接失败（新件进目录必须先补证据）。

---

## 3. 修复前复现的三类问题

### 3.1 误拒：显式 `on + stud + receptor` 对任何科技轴向组合都抛「方向不匹配」

`snapPart()` 旧实现把 `up` 直接设成父件接口的 `dir`。对孔/轴孔来说，`dir` 是**孔口外法线**
（`3700` 的孔 `dir=+z`），拿它当子件 `up` 会把 2L 销转成竖向，轴线 `x≠z`，于是：

```text
add 零件 3673：snap 失败（父零件 p001（零件 3700）的底孔 #2（朝向 +z）与子零件 p002（零件 3673）
的凸点 #0（朝向 +x）方向不匹配：凸点朝向 +x 与底孔朝向 +z 不一致，不构成物理扣合；…）
```

同样的报错也出现在：`4265a` 扣轴 `3705`、`3673` 插 `32017` 孔 —— **真实可装**的组合被误拒。
走 `autoSnap`（`findCandidates` 枚举 ups/rots）能绕过，说明问题只在「显式接口点名」这条最常用的路径上。

### 3.2 误拒：轴向滑移被「点重合」口径挡死

旧判据要求销/轴心与孔口记录**三维点重合**（水平 0.08 格 / 竖直 0.20 片 / 轴向 0.08 格）。
`4265a` 只记录一个孔口，孔腔退化成一个点，于是半轴衬只能停在轴心那一个位置：
把轴衬沿轴移 1 格，`partsConnected` 直接 false —— 实物上半轴衬可以停在这根轴的任意位置。
十字轴穿过 `3700` 圆销孔时的「沿轴滑动」同理被挡死。

### 3.3 假扣合：标准圆销端能插进十字轴孔

目录把「外凸的销/轴」统一记进 `pins`（字段不带截面信息），旧口径对所有 `pins` 一视同仁，于是
`3673`/`4459` 这类**标准圆销端**可以插进 `4265a`（`axlehole` 十字轴孔），`findCandidates` 给出落位、
`validate` 判定通过：

```text
# 修复前：autoSnap（findCandidates 枚举 ups/rots）会把它当成合法落位
b.tryAdd('4459', 4, { on: bush4265a, autoSnap: true })
=> { ok: true, at: [0, 0.125, -0.25], rot: 90 }   # validate ok:true / 0 error
# 显式 on+stud+受体序号那条路径当时反而抛「方向不匹配」（见 §3.1 的朝向推断缺陷），
# 所以这个假扣合是「换了入口才暴露」的：同一个物理组合，两条路径结论不一致。
```

± 形十字孔的内接圆半径只有 ≈3.54 LDU，而圆销杆半径 6 LDU —— 实物上根本进不去。

---

## 4. 修复口径（`src/core/connectors/` 内，最小增量）

### 4.1 轴向接口的三条判据（`connectorPairMatches`）

1. **同轴**：`pin` 与 `hole`/`axle` 的 `axis` 必须相同（沿用旧规则）。
2. **横向不放大**：垂直于轴的两分量仍限 **0.08 格**（水平）/ **0.20 片**（竖直 = 0.08 格），
   与旧实现逐位一致；本轮**没有**扩任何容差。
3. **轴向真实啮合**（替代旧的点重合）：
   - 孔腔区间 = 同轴同径孔口记录的轴向 `[lo, hi]`（格）。前/后两个孔口 → 区间；单孔口 → 点。
   - 轴杆区间 = `[轴心 − 半长, 轴心 + 半长]`，半长取该件沿轴的自身长度：
     裸销/裸轴按整件长度（`3705` 4L→±2、`3706` 6L→±3、`3673`/`4459` 2L→±1）；
     复合件（砖/梁上长出来的销）按 **≤1 格**保守取，绝不把整件长度当销长。
   - 区间有长度 → 参考点落在孔腔内，**或**轴杆完整覆盖孔腔（含 0.06 舍入容差）。
   - 单孔口（点）→ 轴杆必须到达参考点，且在**孔腔朝的那一侧**（零件本体那一侧，由零件几何中面判定）
     再覆盖 **≥0.25 格**；参考点正好在零件中面上则两侧都要。
     这条把「销尖只贴住孔口平面」（零插入）挡掉，同时保留「轴衬夹在轴端面」这种真实装配。
   - 如果 `pins`/`axleHoles` 显式声明了 `len`/`depth`，仍守「销长不得穿出盲孔底」；两个字段都
     显式给才生效（旧实现的默认值 `1.0` 会把长轴/长销误判）。

### 4.2 截面族：只给十字轴孔设闸（`compatibility.js`）

- **圆销孔（`hole`）不做截面闸**：半径 6 LDU 的圆孔对圆销与十字轴都通行（十字轴穿过时只有转动+滑动）。
- **十字轴孔（`axle`）拒收 `round`**：已核实的标准圆销端（`3673`/`4459`/`2780`/`4274`/`6558`/`32054`…）插不进去。
- **`unknown` 保持修复前行为**（不拒绝、也不硬当圆销）：混合轴销件与轮销件如实留在 `unknown`，
  等目录层补出接口角色后再收紧（§6）。这条避免两类错误：把未知件当圆销而误拒、或把未知件当十字轴而误放。

### 4.3 `snapPart` 的轴向姿态求解

- 只在「双方都是轴向接口 + 当前姿态对不上 + **男头是裸销/裸轴**」时枚举 `(up, rot)`，
  判据只认「轴线同向 + 接口类型配对」；**截面族不参与求解**——否则圆销插十字轴孔会在求解阶段
  就找不到姿态、最终报成「轴线不匹配」，掩盖真正的病因。截面族由 `connectorPairMatches` 把关，
  落位后的 `partsConnected` 会把准确病因带出来。
- **显式 intent 不被静默改写**：`up` 给了就锁定；`rot` 只在非 0 时视为显式（CLI `snap` 的
  `--rot` 默认值就是 0，无法与「没给」区分；销/轴绕自身对称轴转 90° 不改变物理）。
- 复合件（砖/梁上长出来的销）不给求解：它的 `up/rot` 决定零件本体朝向，不能替你转。

### 4.4 轴杆半长按真实件长（不再截断到 2 格）

`3706` 是 6L 十字轴，半长必须是 3 格；旧的 `min(2, …)` 上限会把真实轴长截短，导致轴端滑移/穿洞判定偏移。
现在：裸销/裸轴 → `max(0.5, 件长/2)`；复合件 → `min(1, 件长/2)`。

### 4.5 公开记录形状零变化

孔腔/轴杆几何挂在**非枚举 Symbol** 上（`brickkit.boreAxialSpan` / `brickkit.shaftHalfLength`），
与既有的 `CONNECTOR_OWNER_PART` 同一手法：`JSON.stringify`、`Object.keys`、`deepEqual` 逐位不变
（`P27.02` 锁定）。因此 `studs`/`validate`/碰撞包络/查看器的既有消费路径不需要改一行。

---

## 5. 复现与验证（可执行）

```powershell
# 新增配对测试（14 项：接口事实 / 几何依据 / 正向 / 反向 / 表复算 / 姿态求解边界）
node --test test/phase27-technic-pairs.test.mjs

# 受影响的旧回归（编辑器候选枚举 + 连接器 + 组装 + 快照）
node --test test/fix-editor-snap-disconnect.test.mjs `
  test/ext-connectors.test.mjs test/catalog-merge.test.mjs test/builder.test.mjs `
  test/catalog-parts-fixes.test.mjs test/special-connectors-audit.test.mjs `
  test/connection-layer-fixes.test.mjs test/engine-c3-as06-snot.test.mjs

# 全量快扫（基线：P16T.20 在任务开始前就已失败于冻结清单/`src/core/diff` 未提交改动）
node tools/run-fast-tests.mjs
```

本轮实测：

| 命令 | 结果 |
|---|---|
| `node --test test/phase27-technic-pairs.test.mjs` | 14/14 通过 |
| `node --test test/phase27-technic-pairs.test.mjs test/fix-editor-snap-disconnect.test.mjs` | 23/23 通过（编辑器「0-receptor 反向枚举」含 `3705 → 3700 孔砖` 场景照旧成立） |
| 69 个涉及连接器的测试文件（含新增）共 835 项 | 835/835 通过 |
| `node tools/run-fast-tests.mjs` | 228/229（唯一失败 `P16T.20` 为任务开始前的既有失败，原因见 `docs/catalog-usability-audit-2026-12.md`） |
| 全量 `node --test "test/*.test.mjs"` | 除 `P16T.20`（既有失败）外，只有两个**浏览器 E2E 时序**用例在整包并发下超时（`drag-onto-60239` 的「rAF 50ms」性能断言、`fix-viewer-shell` 的弹窗 `waitForSelector`）；单独复跑这两个文件分别为 1/1、7/7 全通过，与本轮连接器改动无关 |

CLI 端到端（`snap` 就是 `snapPart`，无 CLI 改动）：

```text
# 圆销插 3700 圆销孔（修复前必抛「方向不匹配」）
node cli/brickkit.mjs snap <model3700> --parent p001 --stud 3 --part 3673 --receptor 0 --under
=> {"ok":true,"placement":{"part":"3673","rot":90,"up":"+y","at":[0.5,0.75,0],"mount":"p001"}}

# 十字轴穿过 3700 圆销孔（合法：转动 + 滑动，不传扭）
node cli/brickkit.mjs snap <model3700> --parent p001 --stud 3 --part 3705 --receptor 0 --under
=> {"ok":true,"placement":{"part":"3705","rot":90,"up":"+y","at":[0.5,0.75,-1],"mount":"p001"}}

# 圆销插 4265a 十字轴孔（修复前是假扣合；现在按截面族拒收）
node cli/brickkit.mjs snap <model4265a> --parent p001 --stud 0 --part 4459 --receptor 0 --under
=> {"ok":false,"error":"…4459 是标准圆销端（销杆半径 6 LDU），十字轴孔（axle）的内接圆半径只有约 3.54 LDU
   （臂侧壁 2 LDU），圆销让不过去；只有十字轴（3705/3706 的 axlehol8 截面）能进十字轴孔…"}

# 十字轴插 4265a 十字轴孔（扭矩链接）
node cli/brickkit.mjs snap <model4265a> --parent p001 --stud 0 --part 3705 --receptor 0 --under
=> {"ok":true,"placement":{"part":"3705","rot":90,"up":"+y","at":[0,0.125,-1.25],"mount":"p001"}}
```

`validate` 对照（`--seam-audit --motion-audit`）：

| 模型 | 结果 |
|---|---|
| 两颗 `3700` 用 `3673` 对穿（`builder` 生成） | `ok:true`、0 error、0 warning、`connectedComponents:1` |
| `3705` + `4265a`（轴衬扣在轴杆上） | `ok:true`、0 error、0 warning |
| `examples/60239.brick.json`（含 `18892` 轮销 → `11208` 轮毂 16 处 `unknown` 配合） | `ok:true`、0 error、0 warning（轮销链未受影响） |
| `examples/cottage.brick.json` | `ok:true`、0 error、1 warning（既有的 `collision-incomplete`） |
| `examples/60239.fixed.brick.json` | 仍报大量 error —— 该文件 `meta.legacyBaseline:true`，是**故意保留的历史缺陷样本**（见其 `legacyNote`） |

---

## 6. 仍缺的条件（明确报告，不含糊）

本轮**没有**解决下面这些；它们不是 `connectors/` 能单独修好的，需要目录/提取层配合：

1. **纯轴件零男头记录**：`32073`（轴 5L）等 `.dat` 只有 `axlehol8`，而提取白名单**故意**排除
   `axlehol8`（避免把轴杆当孔），于是这些件在引擎里没有任何 `pins`，根本不能作为销/轴使用。
   *需要的条件*：生成器从 `axlehol8` + `axleend*` 提取**男头轴杆**（轴心、轴向、长度、停止环位置），
   并与「轴孔」图元严格区分。
2. **轴端被记成受体（假扣合风险仍在）**：`3749`（Axle Pin）精选目录写的是
   `pins: [[0.5,0.4,0,'x']]` + `axleHoles: [[-0.5,0.4,0,'x']]`，但 `3749.dat` 的另一端是
   `axleend20`（**男**十字轴端）。引擎因此允许把圆销插进这根轴的轴端。`32209` 的 `axleHoles`
   同样来自轴体图元。*需要的条件*：接口记录带**男/女角色**（`male shaft` vs `female hole`），
   由官方 .dat 图元族判定；本轮只能保证「圆销 ↔ 圆销孔 / 圆销 ↔ 十字轴孔 / 十字轴 ↔ 两种孔」这一组
   方向性正确，管不到「目录把男头写成受体」。
3. **`unknown` 截面族仍是放行态**：轮销（`18892` 等）与轴销混合件（`3749`/`11214`/`18651`）没有
   核实过截面，按本轮口径**保持修复前行为**（可插十字轴孔）。这是显式选择：不把未知件当圆销拒掉，
   避免误伤轮销链；代价是这些件插十字孔时仍是假扣合。*需要的条件*：目录层给每个 `pins` 记录标注截面族。
4. **`32017` 的 6 条孔口记录**：提取层对 `beamhol2`（原点=孔心）与 `peghole`（原点=孔口）用了两套
   参考点，同一个 5 孔梁产生 6 条记录。本轮在匹配层按同轴聚合（5 个孔腔），但 `receptors` 列表仍是
   6 条 → `studs`/`findCandidates` 的受体序号里第 5 孔有两个入口。
   *需要的条件*：提取层把孔口参考点统一成孔腔中心（或输出 `bore` 结构），再改记录列表。
5. **盲孔与孔深**：目录不写 `depth`，所以「销长穿出盲孔底」的守卫当前永不触发；
   本轮把旧的默认值守卫改成「两个字段都显式才生效」，避免默认 `1.0` 误伤长轴/长销。
   *需要的条件*：提取 `depth` 与盲/通孔标记。
6. **摩擦等级与传扭**：圆销进圆孔（摩擦）与十字轴进圆销孔（自由滑动）在几何上都能通过，
   本层只判「能否构成配合并连通」，不判「能否传扭 / 摩擦是否足够」；`3673`（无摩擦）与
   `4459`（摩擦）在扣合判据里等价。*需要的条件*：摩擦/锁死元数据与 `lockingClutchStats` 的配合语义扩展。
7. **连接器记录的 `{...c}` 拷贝**：`assembly-access`/`angled-subassembly`/`part-pose` 会浅拷贝
   连接器记录，非枚举 Symbol 随之丢失 → 这些路径退回「点重合」保守口径（只会误拒，不会误放）。
   *需要的条件*：与坐标一起变换孔腔区间的统一拷贝助手。

---

## 7. 文件清单

| 文件 | 改动 |
|---|---|
| `src/core/connectors/matching.js` | 增量：轴向孔腔/轴杆几何（非枚举 Symbol）、轴向啮合判据、截面族闸门（只对十字轴孔）、`snapPart` 姿态求解与归因文案、轴杆半长按真实件长。既有实现（bar↔clip、rim↔tyre、门铰、minifig、`lockingClutchStats` 等）逐位保留 |
| `src/core/connectors/compatibility.js` | 增量：`shaftProfileOf` / `crossProfileShaftParts` / `roundProfilePinParts` / 证据存取 + `CROSS_PROFILE_SHAFTS`、`ROUND_PROFILE_PINS` 两张按官方 .dat 核实的表（既有 `RATCHET`、`connectorFamilyCompatibility` 原样保留） |
| `test/phase27-technic-pairs.test.mjs` | 新增 14 项：接口事实、记录形状、几何依据复算（只用已跟踪 `catalog/ldraw`）、正向 4 组、反向 3 组、表复算与放行面守卫、姿态求解边界 |
| `docs/phase27-technic-pairs.md` | 本文档 |
