# LDraw 原点/锚点保真修复（2026-11-09）

> 范围：只修**共享烘焙入口** `src/ldraw/loader.mjs` 的一处目录锚点误加高度；不改模型坐标、
> 不重写目录/资产锁、不动查看器变换。本文所有数字均来自本轮实跑命令，路径为仓库相对路径。

## 1. 复现与现象

入口材料：`out/60239-fidelity-repair/ldraw-origin-probe.mjs`（只读探针）、
`out/60239-fidelity-repair/ldraw-origin-minrepro.json`（最小复现：3001 砖 + `up:-x` 的 54200）。

```
node out/60239-fidelity-repair/ldraw-origin-probe.mjs
```

修复前 5 件 `yBottom = 0.8`（探针按「本地底面应≈0」判定 `OFFSET`）：

```
54200  [0,2,0]  [-0.5,0.8,-0.5]..[0.5,1.58,0.5]   0.8  OFFSET
85984  [0,2,0]  [-1,0.8,-0.5]..[1,1.58,0.5]        0.8  OFFSET
93273  [0,2,0]  [-0.5,0.8,-2]..[0.5,1.6,2]         0.8  OFFSET
29119  [0,2,0]  [-0.5,0.8,-1]..[0.5,1.6,0.85]      0.8  OFFSET
29120  [0,2,0]  [-0.5,0.8,-1]..[0.5,1.6,0.85]      0.8  OFFSET
```

对照图片（`out/60239-fidelity-repair/screenshots/`）：
`anchor-before-ldraw.png`（斜砖整组悬在砖面之上）vs `anchor-before-param.png`、
`ldraw-origin-minrepro-ldraw.png`（54200 浮在 3001 上方）。**注意 param 图是品类近似外形，
只作视觉对照，不是权威几何**——见 §6。

## 2. 根因：两套官方 DAT 建模口径，精选目录写错了一件

`src/ldraw/loader.mjs:106` 的换算 `local_y = -LDraw_y/20 + ldrawOrigin[1]*PLATE`，
其中 `PLATE=0.4`。LDraw y 向下为正，官方零件有两种建模口径：

- **凸点顶面原点（绝大多数）**：`.dat` 的 y=0 在凸点顶面，实体向 +y 延伸到 `h*8` LDU。
  目录写 `ldrawOrigin[1]=h 片`，把实体最低材料平移回 `local y=0`。例：`3001.dat` 主体
  y∈[0,24]，加 `h=3` 片后本地 y∈[0,1.2]。**正确**。
- **底面原点（一小撮新式 cheese / 双弧面斜砖）**：`.dat` 的 y=0 直接在零件底面，
  实体向 -y 延伸。例：`54200.dat` 主体 y∈[-15.6,0]（见 `catalog/ldraw-full/parts/54200.dat`
  与 `s/54200s01.dat`），加 `h=2` 片（0.8 格）后整件被抬到 y∈[0.8,1.58]。**错**。

关键交叉证据——两份目录对同一零件的 `ldrawOrigin[1]` 不一致：

| part | 扩展目录(官方 DAT 自动提取) | 精选目录(人工/安装面口径) | 合并后 | h | 官方 DAT 实体底面 LDU |
|---|---|---|---|---|---|
| 54200 | 0 | 2 | 2 | 2 | 0 |
| 85984 | 0 | 2 | 2 | 2 | 0 |
| 93273 | 0 | 2 | 2 | 2 | 0 |
| 29119 | 0 | 2 | 2 | 2 | 0 |
| 29120 | 0 | 2 | 2 | 2 | 0 |
| 11477 | 0 | 2 | 2 | 2 | 0 |
| 15068 | 0 | 2 | 2 | 2 | 0 |
| 92946 | 1 | 3 | 3 | 3 | 8 |
| 3001 | 3 | 3 | 3 | 3 | 24 |

`catalog/parts-ldraw.json` 由 `tools/gen-parts-catalog.mjs:374` 从官方 `.dat`
按「几何最低点」实测生成，给出的是 0 / 1；`catalog/parts.json` 按标准砖安装面口径写了 h / 3。
合并 `mergeCatalogParts`（`src/core/core.js:164`）以精选目录为骨架，于是 7 件沿用了错的 h。

**这不是「所有 mesh bbox 的 minY 都应归零」**：全库实测 4446 件里 64 件烘焙底面
`|minY|>0.12`，但它们的成因不同（见 §4），一刀切归零/居中会把真实下挂销轴、非整数实测锚点、
连接点偏置全部抹平。

## 3. 区分：凸点 / 底孔 / 空腔 / 目录锚点

用官方 DAT 自身几何判定，而不是拿 mesh bbox 直接归零：

- **凸点顶面平面**：`3001.dat` 的 stud 图元在 y=0、底孔 `stud4` 在 y=24；
  目录锚点把 y=24 映射到本地 y=0（底面），y=0 映射到 y=1.2（含凸点再 +0.2）。
  `partConnectors`（`src/core/core.js:1282`）实测：`3001` 顶面凸点世界 y=3 片、底孔 y=0 片
  （`at[1]=0`）；把 54200 放在 `at[1]=3` 时其底孔 receptor 世界 y=3 片，与 3001 凸点同高——
  **引擎的连接平面是对的**（基于 `def.h` 与 `size`，不读烘焙网格），错只在显示用的烘焙几何被抬高 0.8 格。
- **空腔**：`54200s01.dat` 里 `box4` 内腔、`rect3` 斜口是真实几何，不是「空腔误判为底面」；
  探针量的是实体面 groups，边线 lines（辅助线）不参与判定。
- **目录锚点**：非整数 `ldrawOrigin[1]`（76382=4.86、11303=0.99）来自官方 DAT 底缘实测 LDU
  （38.904 / 7.952），`catalog/parts.json` 的 note 已逐件写明依据；这类**不四舍五入、不归零**。

## 4. 明确不改的情况（防止过度补偿）

| 类别 | 代表件 | 实测烘焙底面(修复前后均不变) | 为何不改 |
|---|---|---|---|
| 标准砖/板/圆件 | 3001 3020 3023 3069b 98138 2431 98281 93606 28324 3626b | 0 | 官方 DAT 顶面原点，目录锚点正确 |
| 带下挂销轴 / 侧凸点 | 18677 2444 4081b | -0.55 / -0.55 / -0.1 | 实体底面本就在原点之下，是历史实测重锚结果（`core.js:74-105`），非显示错误 |
| 未证实中间锚点 | 92946 2780 3705 60623 | 0.8 / 0.41 / 0.5 / 0.35 | 官方 DAT 底面在 8 LDU 等中间值，证据不足以判定目录错，**保持不改** |
| 非对称质心偏移 | 47456 76382 11303 | 0 / -0.001 / -0.002 | 连接点锚定，不是质心错误 |

- **47456**：`ldrawOrigin=[0,2,-1.5]`，note 说明 z 向 -1.5 是为让 2 颗顶凸点落在格心
  （`.dat` 凸点在 X=±10、Z=0，主体 Z 跨度 -60..10）。烘焙 x 中心仍≈0、z 中心 -0.25 是真实
  外挑，自动居中会把凸点挪出网格。
- **76382 / 11303**：x/z 质心偏移（76382 zMid≈0.351、11303 zMid≈0.299）来自手臂/帽檐外挑，
  `size` 名义占地装不下真实进深，由 `boxes` 兜住。**非对称几何质心偏移不自动是错**，
  优先官方 DAT 坐标与连接点锚定。
- **92946**：精选目录写 3、扩展写 1，但官方 DAT 底面在 8 LDU（不是 0），不满足
  「底面原点 DAT」签名；本轮无充分证据推翻，**留待后续独立核实**。

## 5. 修复（单一入口，不重复补偿）

`src/ldraw/loader.mjs` 新增 `anchorYCorrection(declaredStuds, rawMinY, rawMaxY)` 与常量
`ANCHOR_EPS=0.06`，在 `buildPart`（唯一烘焙入口）按官方 DAT 自身实体面几何判定：

三条同时成立才动，缺一不可（这是「框架口径不一致」的签名，不是通用归零）：
1. 目录声明了正高度锚点（`declaredStuds > EPS`，即 assumed top-origin）；
2. 官方 DAT 实体底面已在 y≈0（`|rawMinY| ≤ EPS`，bottom-origin 口径）；
3. 实体确实向上延伸（`rawMaxY > EPS`，排除退化面/纯线框）。

修正量 `= -declaredStuds`，在 `buildPart` 里把该件的 groups + lines 一起平移回官方 DAT 框架；
查看器 `src/viewer/ldraw-geom.js`、导出、diff 都只消费这份烘焙几何，**没有任何第二处补偿**。

- **自退役**：若集成把目录改成 0（与 parts-ldraw 一致），`anchorYCorrection` 返回 0，
  烘焙几何与当前逐点相同（本轮实测 `identical geometry: true`）——不会重复扣减。
- **全库实测命中 7 件**：`11477 15068 29119 29120 54200 85984 93273`，全是同一类
  斜砖，无一件标准砖/下挂件/非对称件被误伤。

修复后（`node out/60239-fidelity-repair/ldraw-origin-probe.mjs`）：5 件 `yBottom=0`；
`47456/76382/11303` 仍标 `OFFSET`（那是 x/z 质心，不是 y，属 §4 的保留项）。

### 机器测量（before → after，单位格）

```
part     ext  cur  h   DAT底面LDU  bakedMinY(before)  bakedMinY(after)  delta
54200    0    2    2   0           0.8                0                 -0.8
85984    0    2    2   0           0.8                0                 -0.8
93273    0    2    2   0           0.8                0                 -0.8
29119    0    2    2   0           0.8                0                 -0.8
29120    0    2    2   0           0.8                0                 -0.8
11477    0    2    2   0           0.8                0                 -0.8
15068    0    2    2   0           0.8                0                 -0.8
92946    1    3    3   8           0.8                0.8               0 (未证实，不改)
47456    2    2    2   16          0                  0                 0 (非对称锚定)
76382    4.86 4.86 6  38.904      -0.0012            -0.0012           0 (非对称锚定)
11303    0.99 0.99 2  7.952       -0.0016            -0.0016           0 (非对称锚定)
3001     3    3    3   24          0                  0                 0 (基准)
18677    2.38 1    1   19          -0.55              -0.55             0 (下挂，不改)
```

对照图：`screenshots/anchor-{before,after}-ldraw.png`（`ldraw-anchor-compare.json` 平面摆放，
修复后斜砖落回砖面）、`anchor-after-minrepro-ldraw.png`（54200 贴住 3001）。

## 6. 参数图不是权威几何

`--geom param` 用 `src/viewer/geom.js:311 partGeometry` 的品类近似：
`cheese` 类顶面按 `d.h*PLATE=0.8` 格生成，恰好与官方 DAT 的 0.78 格接近，
但这只是巧合——**参数图不含官方 DAT 的底面 LDU、空腔、倒角、凸点图元信息**。
本修复的期望值全部来自 `catalog/ldraw-full/parts/*.dat` 的实体面三角坐标
（经 `buildPartFromText(origin=0)` 换算），测试 `test/ldraw-anchor-fidelity.test.mjs`
只把 param 当「不是权威」的对照记录，绝不拿它的 bbox 当断言基准。

## 7. 目录变更建议（提出，由集成决定，本轮不执行）

确有目录错误且证据充分：**`catalog/parts.json` 中上述 7 件的
`ldrawOrigin[1]` 应从 `2` 改为 `0`**（与 `catalog/parts-ldraw.json` 及官方 DAT 一致）。
实测这 7 件合并后**没有任何带 ly 的继承连接器字段**（`antistudCells` 等均为 `[[i,k]]`
无第三位，本轮逐件核对为 `{}`），故改精选值不会扰动 `frameShiftPlates` 重锚的连接器坐标；
但本轮**仍不直接重写目录/资产锁**，由集成决定，原因：
1. `ldrawOrigin` 是全仓共享口径（`mergeCatalogParts` 的 `frameShiftPlates`、
   引擎 `partBoxes`/`partConnectors`、导出 `ldrawLine` 共用），改动应随全量
   `validate --seam-audit` / 数值对账一并复核，不孤立改。
2. `catalog/assets-v1/definitions/*.json` 不携带 `ldrawOrigin`（本轮实测 11 件均为 null），
   资产锁不受影响；但改目录前仍需确认无其它 `ldrawOrigin` 消费者回归。
3. 本次 loader 修正已让**渲染 / 查看器 / diff / booklet**（都走 `buildModelGeometries`）
   即时正确且自退役；目录改正后烘焙结果逐点不变，两条路径可平滑收敛。

### 已知残留（不在本轮改动范围，如实记录）

`export-ldraw`（`cli/brickkit.mjs` → `src/core/core.js:4182 ldrawLine`）**不消费烘焙几何**，
它直接引用官方 `.dat` 文件名并用 `ldrawOrigin` 算挂装行位置。实测 54200 在 `at[1]=3`
时导出行 y = -40 LDU（3001 同位置为 -48 LDU），仍按错锚点多算了 2 片 = 16 LDU。
`core.js` 不在本轮获派的「loader.mjs 或 viewer」修改范围内，且该残留的干净解法正是 §7 的
目录改正（改完 `ldrawLine` 自动正确）。**本轮未改、未验证修复，留待集成决策**。

## 8. 测试与定向验证

新增 `test/ldraw-anchor-fidelity.test.mjs`（7 例，全过）：
- `anchorYCorrection` 纯函数正反例（含容差边界）；
- 正例 7 件：官方 DAT 底面 LDU=0、ext 目录=0、curated=h、烘焙底面回 0、顶面≈0.8；
- 反例：标准砖/下挂件/未证实中间锚点，烘焙几何与目录锚点逐点一致（不被归零/居中）；
- 非对称件 47456/76382/11303 质心偏置保留；
- 四向 `rot` × 六向 `up`：`baseMatrix` 与 `localToWorld` 闭环、`partConnectors` 连接平面一致、
  无二次补偿；
- `buildModelGeometries` 去重后同一 `part|color` 只补偿一次；
- param 图仅作对照记录。

本轮实跑（均通过，`node --test`）：
```
node --test test/ldraw-anchor-fidelity.test.mjs                     # 7/7
node --test test/ldraw-loader.test.mjs test/v1-ldraw-up.test.mjs test/ldraw.test.mjs   # 26/26
node --test test/catalog-dimension-search.test.mjs test/v1-door-collision.test.mjs test/v1-booklet-parity.test.mjs  # 12/12
```
按任务要求**未跑全量套件**。渲染对照用 CLI `render --geom ldraw|param` 定向执行。

## 9. 边界

- 不动 `examples/60239.brick.json` 及任何模型坐标（60239 用到 85984/54200/47456/29120/
  29119/93273/76382/11303，本修复只改共享映射，不改坐标掩盖）。
- 不扩大 `allowCollision`、不改结构/视觉门槛、不伪造扣合。
- 未证实的偏移（92946、2780、3705、60623 等）保持不改；47456/76382/11303 的质心偏置
  保持不改；x/z 一律不自动居中。
