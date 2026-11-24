# 60239 说明书还原修复（2026-11-09）

> 目标：修复 `examples/60239.brick.json` 相对官方说明书的位置/装配关系，而不是重新包装旧模型或降低审计阈值。
> 本文所有结论均来自本会话实际读取的官方页面、运行过的命令与生成文件；未跑的检查会明确写「未运行」。
> 保护项已遵守：未重置/清理/提交/推送，未改 `src/core/`、`catalog/`、LDraw 镜像或既有测试；`allowCollision` 仍为原有 2 组、未扩大。

---

## 0. 输入与备份

- 复核图：`out/60239-latest-delivery/review-perspective.png`、`review-opposite.png`（已逐张查看）。
- 官方说明书目录确认：`out/manual-pages/60239/manifest.json` → `pages: 36`、`source: assets/instructions-lego/60239_book1.pdf`；页面命名为 `page-01.png` … `page-36.png`。本轮实际打开/裁切的页：`01, 04, 05, 09, 19, 20, 21, 22, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34`。
- 先用脚本备份全部待改源文件到独立 out 目录：`node out/60239-fidelity-repair/backup-sources.mjs`，输出 5 个备份 + `manifest.json`（含 sha256），位于 `out/60239-fidelity-repair/source-backup/`。实测输出：`count: 5`。
- 修复前基线严格校验：`node cli/brickkit.mjs validate examples/60239.brick.json --seam-audit --motion-audit --pretty` → `ok=true, errors=0, warnings=0`，6 个结构审计码均 0。即「静态校验已过」并不等于说明书还原正确，本轮问题都是视觉/装配关系错误。

---

## 1. 独立证据（逐项看对应官方页，不盲信待复核列表）

| 编号 | 官方页 / 步骤 | 亲眼确认的装配关系 | 修复前模型 | 结论 |
|---|---|---|---|---|
| A | `page-31` Step43、`page-32` Step44、`page-33` 掀顶图；裁切 `screenshots/manual-p33-roof.png`、`manual-p32-step44.png` | 蓝色 1×4 警灯条 **横跨车宽**，与车顶 4 颗凸点相邻、沿车宽方向 | `p096 2431 at[5,12.5,2] rot0` 长轴沿车长 x | 确认错误 |
| B | `page-25` Step35、`page-26` Step36/37、`page-27` Step38；裁切 `manual-p25-step35-lights.png` | 两颗透明蓝圆灯 98138 **同一层、沿车宽左右水平对称**，夹着深蓝中板 | `p112 at[-1.2,0.5,3]`、`p115 at[-1.2,3,3]` 同 z=3、上下差 2.5 片 | 确认错误 |
| C | `page-20` Step25、`page-21` Step27、`page-22` Step29、`page-31` Step43；裁切 `manual-p20-step25.png`、`manual-p21-step27.png` | 尾翼 47456 + 玻璃 3069b 是**后舱两条白色 60477 坡砖之间**的小总成，完全在车身宽度内 | `p130/p131` at z4..8，几何 z 到 8，悬出车宽 z0..6 | 确认错误 |
| D | `page-28` Step39（含零件单件放大 `manual-p28-step39-inset.png`）、`page-31` Step43、`page-32` Step44；封面 `page-01` | 93606 为 2×4 弧形前机盖，**4 格长轴沿车长**、在车宽方向居中，POLICE 徽章在机盖中央 | `p093 at[-1,5.5,0] rot180` 长轴沿 z、仅占 z0..4 半侧 | 确认错误 |
| E | `page-01` 封面、`page-28..33`；`page-05` Step1 底盘朝向 | 前保/机盖/挡风在车头一侧，尾翼/后保在另一侧；本模型坐标下车头是 **-x** | `meta.front: '+x'` | 确认错误 |
| F | `page-04` Step1 人仔四级链、`page-33` 末步黄色箭头；裁切 `manual-p33-minifig.png` | 末步是**掀开车顶、把人仔坐进驾驶舱**，仅 2 个路锥留在地面 | `p161..p164` 站立在车外 x=14 | 确认偏差，且本轮无法合法表达（见 §4） |
| G | 独立复核标为「待确认」 | `p013/p014` 前后轮轴 y 高差、`p049/p050` 后坡砖偏移 | 原样 | **未改**，保留未完成项 |

---

## 2. 实际修复（按模块最小改动，坐标全部由 builder/snap 求得）

生成链：`scripts/gen-60239.mjs` → `scripts/modules/60239-{chassis,subassemblies,superstructure}.mjs` → `examples/60239.brick.json`。
`60239-chassis.mjs` 与备份逐字节相同（sha256 前缀 `c2c44b03…`），未动；改动集中在另两个模块 + 生成器 meta。

| part id | 件号 | 修复前 | 修复后 | 真实扣合关系（`partConnectors` 实测凸点/底孔距离 0） |
|---|---|---|---|---|
| `p096` | 2431 蓝警灯 | `[5,12.5,2] rot0` | `[6,12.5,1] rot90` | `p095 98281` stud#0 `[6.5,12.5,3.5]` ↔ receptor#1 同点；spanZ=4 > spanX=1 |
| `p112` | 98138 左灯 | `[-1.2,0.5,3]` | `[-1.2,0.5,1]` | `p114 3020` stud#6 `[-1.2,1.75,1.5]` ↔ receptor#0 |
| `p115` | 98138 右灯 | `[-1.2,3,3]` | `[-1.2,0.5,4]` | `p114` stud#0 `[-1.2,1.75,4.5]` ↔ receptor#0；与左灯同 y、关于 z=3 镜像 |
| `p111` | 3023b 中板 | `[-1.2,0.5,4]` | `[-1.2,3,4]` | `p114` stud#1 ↔ receptor#0；让出右灯凸点，仍真实扣合 |
| `p130` | 47456 尾翼 | `[10,7.5,4] rot0` | `[11.5,7.5,1] rot0` | `p043 34103` stud#1 `[12,7.5,2.5]` ↔ receptor#1；精确盒 z[1,5] |
| `p131` | 3069b 玻璃 | `[10,9.5,4] rot0` | `[11.5,9.5,1] rot90` | `p130` stud#0 `[12,9.5,1.5]` ↔ receptor#1；精确盒 z[1,3] |
| `p093` | 93606 机盖 | `[-1,5.5,0] rot180` | `[-2,5.5,2] rot270` | `p015 3021` stud#0 `[0.5,6.5,2.5]` ↔ receptor#1；精确盒 x[-2,2] / z[2,4] |
| `p140/p100/p153` | 27263 / 29120 / 29119 | 原「最近零警告候选」 | 重新求解的合法近邻 | 机盖归位后凸点被占，三件兜底装饰件由 `findCandidates` 重算（原本就登记为贪心非原位件）：`[0,6.5,4]`、`[2,10.5,4]`、`[1,8.5,1]` |

`meta` 层：
- `front: '+x'` → `'-x'`（车头证据：`page-01` + 前保/机盖在 x<4、尾翼在 x>9）。
- 新增 `meta.manualEvidence`：逐项记录官方页码/步骤，供查看器与下一阶段复核。
- `meta.status: 'complete'` → `'manual-fidelity-in-progress'`；明确「BOM 91 件全对齐」不等于全模型说明书还原完成。
- `meta.knownIssues` 保留原有 BOM/贴合取舍，追加：人仔坐姿阻塞、共用 LDraw 原点问题、`p013/p014` 与 `p049/p050` 待确认项。
- BOM 未改、91 件/52 种未变；`allowCollision` 未扩大（仍是 `KNOWN_CONTACT_PAIRS` 的 2 组）。

所有落位均经 `place()` → `b.findCandidates()` → `b.tryAdd(on/stud/receptor)` → `snapPart` 求得；没有手写悬空小数坐标，也没有新增 `allowCollision` 或改 `core`/目录/LDraw 来凑通过。

---

## 3. 渲染原点 / 旋转映射调查（共用问题，不在模型里反向偏移）

**判断：表面悬空至少有一部分是共用 LDraw 原点映射问题，不是 60239 模型坐标错误；已给最小复现，交下一阶段，未在模型里加反向偏移。**

证据：
1. `src/ldraw/loader.mjs:169-171`：`buildPart` 用 `def.ldrawOrigin` 把 .dat 顶点重锚到「占地中心、底面 y=0」的本地框；`src/viewer/ldraw-geom.js:3-4` 明确该本地框约定；`src/viewer/geom.js:824-828` 再用 `baseMatrix` 统一施加 `rot/up`。
2. 只读探针 `node out/60239-fidelity-repair/ldraw-origin-probe.mjs` 实测 20 个相关件的烘焙本地包围盒。输出显示 `54200 / 85984 / 93273 / 29119 / 29120` 的精选目录 `ldrawOrigin=[0,2,0]` 与扩展目录 `[0,0,0]` 不一致，烘焙后本地盒底面 `y=0.8 格`（应为 0），标记为 `OFFSET`；`47456`、`76382`、`11303` 还有 x/z 中心偏置。
3. 同一模型双几何对照：`node cli/brickkit.mjs render examples/60239.brick.json -o …/baseline-ldraw.png --geom ldraw` 与 `--geom param`（`screenshots/baseline-ldraw.png` / `baseline-param.png`）显示同一批斜面件在 LDraw 通道被抬高/错位；`baseline-top.png` 对照 `--el 88` 顶视图可见若干白色小件离位。
4. **最小复现（与 60239 无关，2 件）**：`out/60239-fidelity-repair/ldraw-origin-minrepro.json`（`3001` 砖 + `54200` 侧装斜面），渲染图 `screenshots/ldraw-origin-minrepro-ldraw.png` 与 `…-param.png`。两条渲染命令分别为：
   - `node cli/brickkit.mjs render out/60239-fidelity-repair/ldraw-origin-minrepro.json -o out/60239-fidelity-repair/screenshots/ldraw-origin-minrepro-ldraw.png --az 35 --el 26 --w 600 --h 500 --geom ldraw`
   - 同上 `--geom param`
   实测前景包围盒：ldraw `x[163,541] y[109,439]`，param `x[132,540] y[96,454]`，同一件在两通道位置不同。

因此本轮**不**改 `core/`、目录或 LDraw 镜像，也不在 60239 坐标里加反向偏移掩盖；该问题作为下一阶段独立修复项保留。

---

## 4. 阻塞与未完成项（不宣称全模型 complete）

1. **人仔坐姿（硬阻塞）**：官方 `page-33` 是掀顶坐入驾驶舱；当前引擎支撑图只认连接器边，而 `73200` 人仔下肢 `receptors.length === 0`（`partConnectors` 实测）。本会话实测 `node out/60239-fidelity-repair/probe-minifig-seat.mjs`：把下肢放进座舱 `[5,1,2]` → `ok=false, floating p161` + `seam-disconnected`。因此 `p161..p164` 仍是独立站立配件，**明确不等于说明书复原正确**；没有改成「站旁边声称正确」，也没有伪造 mechanisms / illegalLinks。需要引擎补「重力搁置 / 坐姿支撑」语义后再回归。
2. **共用 LDraw 原点映射**（§3）：下一阶段按最小复现修复，再重新渲染对照。
3. **待确认、本轮未改**：`p013/p014` 前后轮轴高差、`p049/p050` 后坡砖 z/x 偏移。
4. **兜底装饰件**：`85984 / 35480 / 2431 / 29119 / 29120 / 2420 / 93273` 等仍在「离原位最近的零警告候选」上，不是说明书原位；已在 `meta.knownIssues` 留痕，不冒充完成。
5. **既有 `test/p18-60239-full.test.mjs` ⑶ 现在失败**：该测试硬断言 `model.meta.status === 'complete'`（`:63-64`），与「不再标全模型 complete 除非证据充分」直接冲突。按用户要求**未修改既有全局断言**，本轮只新增 `test/60239-manual-fidelity.test.mjs`。旧测试需要下一阶段在证据充分后统一处理，不能靠改回 `complete` 掩盖。
6. **未重新导出网页**：按任务要求，导出 `.viewer.html` / booklet 留给下一阶段独立复核后再做；本轮只生成模型与六向截图。

---

## 5. 截图与逐图对照

目录：`out/60239-fidelity-repair/screenshots/`

| 文件 | 对应官方页 | 对照结论 |
|---|---|---|
| `repaired-front.png` (`--az 0 --el 5`) | `page-01`、`page-28` Step39、`page-31` Step43 | 侧面轮廓、两轮、车顶警灯已横向（侧视只见短端）；车头机盖不再沿 z 歪出 |
| `repaired-back.png` (`--az 180`) | `page-27`/`page-31` 背面 | 尾翼/玻璃在车宽内，不再悬出 |
| `repaired-left.png` (`--az 270`) | `page-25` Step35、`page-26` Step37 | 两颗蓝圆灯同一层、左右对称；格栅居中 |
| `repaired-right.png` (`--az 90`) | `page-27` Step38、`page-31` | 右灯与前保关系；人仔仍在车外（阻塞，未假装坐入） |
| `repaired-top.png` (`--az 0 --el 88`) | `page-31` Step43 / `page-32` Step44 / `page-33` 掀顶 | 警灯长轴沿 z、尾翼与玻璃在 z1..5、机盖 x[-2,2]/z[2,4] 居中 |
| `repaired-bottom.png` (`--el -88`) | `page-05` Step1 | 底盘四角轮井、四轮位置；未见因修复新增的穿模 |
| `repaired-six-views-contact-sheet.png` | 汇总 | 六图一页速览 |
| `baseline-ldraw.png` / `baseline-param.png` / `baseline-top.png` | — | 修复前 & 双几何通道对照（§3） |
| `ldraw-origin-minrepro-{ldraw,param}.png` | — | 共用原点问题最小复现 |
| `manual-p*.png` | 各官方页裁切 | 独立证据留痕 |

视觉对账是逐图人工比对，**未**运行 `brickkit diff`（本仓库没有 60239 实拍照片集，`docs/60239-minifig-audit-diagnosis.md:31` 亦记录「说明书重建、无实拍照片集、不宣称视觉通过」）；因此不写「视觉门禁通过」。

---

## 6. 本会话实跑的命令与结果

```bash
# 备份
node out/60239-fidelity-repair/backup-sources.mjs
#   → count: 5，manifest.json 含 sha256

# 共用 LDraw 原点探针 / 最小复现
node out/60239-fidelity-repair/ldraw-origin-probe.mjs
#   → 54200/85984/93273/29119/29120 本地盒底面 y=0.8（OFFSET）；47456/76382/11303 x/z 中心偏移
node cli/brickkit.mjs render out/60239-fidelity-repair/ldraw-origin-minrepro.json -o …/ldraw-origin-minrepro-ldraw.png --az 35 --el 26 --w 600 --h 500 --geom ldraw
node cli/brickkit.mjs render out/60239-fidelity-repair/ldraw-origin-minrepro.json -o …/ldraw-origin-minrepro-param.png --az 35 --el 26 --w 600 --h 500 --geom param
#   → 两通道前景 bbox 不同（见 §3）

# 人仔坐姿阻塞
node out/60239-fidelity-repair/probe-minifig-seat.mjs
#   → at [5,1,2] → ok=false errors=1 codes=floating,seam-disconnected…；E floating p161

# 语法 / 重新生成 / 严格校验
node --check scripts/gen-60239.mjs && node --check scripts/modules/60239-chassis.mjs \
  && node --check scripts/modules/60239-subassemblies.mjs && node --check scripts/modules/60239-superstructure.mjs
#   → OK
node scripts/gen-60239.mjs
#   → 91 件 / 52 种 / 配件 8 件；validate ok=true errors=0 warnings=0 连通块=4；BOM 缺 0 多 0
node cli/brickkit.mjs validate examples/60239.brick.json --seam-audit --motion-audit --pretty
#   → ok=true errors=0 warnings=0；6 码 seam-disconnected / vertical-through-seam /
#     cantilever-single-stud / stud-intrusion / hinge-overconstrained / mech-collision 全部 0；
#     stats.parts=91, connectedComponents=4, declaredOverlaps=4

# 六向渲染（按要求逐个实跑）
node cli/brickkit.mjs render examples/60239.brick.json -o …/repaired-front.png  --az 0   --el 5   --w 1000 --h 800 --geom ldraw
node cli/brickkit.mjs render examples/60239.brick.json -o …/repaired-back.png   --az 180 --el 5   --w 1000 --h 800 --geom ldraw
node cli/brickkit.mjs render examples/60239.brick.json -o …/repaired-left.png   --az 270 --el 5   --w 1000 --h 800 --geom ldraw
node cli/brickkit.mjs render examples/60239.brick.json -o …/repaired-right.png  --az 90  --el 5   --w 1000 --h 800 --geom ldraw
node cli/brickkit.mjs render examples/60239.brick.json -o …/repaired-top.png    --az 0   --el 88  --w 1000 --h 800 --geom ldraw
node cli/brickkit.mjs render examples/60239.brick.json -o …/repaired-bottom.png --az 0   --el -88 --w 1000 --h 800 --geom ldraw
#   → 6× {"ok":true,"geom":"ldraw","ldraw":91,"fallback":0,…}

# 定向测试（未跑全量套件）
node --test test/60239-manual-fidelity.test.mjs
#   → 6 tests, 6 pass, 0 fail
node --test test/60239-manual-fidelity.test.mjs test/p18-60239-full.test.mjs
#   → 11 tests, 10 pass, 1 fail（仅 P18 ⑶ 的 status=complete 旧断言，见 §4.5）
```

`node scripts/gen-60239.mjs` 连续两次生成的 `examples/60239.brick.json` 逐字段相等（本会话实跑比对：`regeneration byte-level reproducible: True`），说明产物可复现。

---

## 7. 新增测试的设计

`test/60239-manual-fidelity.test.mjs` 不镜像一堆硬编码坐标值，而是验证**结构关系**：

- 用 `partBoxes` 求旋转后的精确多盒世界包围盒，断言「警灯 spanZ > spanX」「机盖 spanX > spanZ 且 z 中心 = 车宽中线」「尾翼/玻璃 z 范围落在底盘 z[0,6] 内」；
- 用 `partConnectors` 逐个验证 `snap` 的凸点坐标与底孔坐标距离 `< 1e-6`（真实扣合，不是假连接），并核对父件号（`98281` / `3020` / `34103` / `p130` / `3021`）；
- 用底盘 `p001` 的车宽中线检查两灯水平镜像与同 y 层；
- 检查 `meta.front === '-x'` 与前/后件的 x 半区关系、`manualEvidence` 页码、`status !== 'complete'`、`knownIssues` 保留坐姿阻塞 / LDraw / 待确认项；
- 人仔一节断言「仍在车体外、四级链仍是 accessory、73200 receptors=0」，即把阻塞钉死而不是偷偷改姿态冒充完成。

未修改任何既有全局断言；未运行全量测试套件（按要求只做定向验证）。
