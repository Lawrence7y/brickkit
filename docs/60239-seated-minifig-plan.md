# 60239 人仔坐姿与重力搁置：可实施设计（只读方案，不改 core / 目录 / 模型）

> 性质：**仅设计文档**。本会话未改 `src/core/`、`catalog/`、`examples/`、LDraw 镜像、测试、CLI，仅新增本文（`docs/60239-seated-minifig-plan.md`）。
> 所有结论均来自本会话实读文件、实跑命令与前序交付文档；未跑到的检查明确写「未运行」。
> 遵守约束：不重置/清理/提交/推送，不降低结构/视觉门槛，不扩大 `allowCollision`（仍 2 组），不伪造扣合、不引入全局 floating 豁免、不手写非法 links；危险悬臂检测保留。

---

## 0. 结论先行（含「部分完成 / 不可用」声明）

1. **73200 没有可复用的「髋关节/腿旋转几何」**。`catalog/ldraw/parts/73200.dat:20` 是 LDraw **shortcut**（`0 !LDRAW_ORG Shortcut`，组合件），只引用一次 `3815c01.dat` 且无旋转矩阵；`3815c01.dat:24-26` 把 `3815`（胯）、`3816`/`3817`（两腿）以**单位矩阵写死**在同一件里。人仔实物确有绕胯轴的转动副（官方几何 `catalog/ldraw/parts/s/3815s01.dat:43-46` 的 `4-4cylc/4-4disc/4-4edge` 在 `y=12, x=±9.92..±2` 构成横向髋轴），但**该自由度为实物的，不是模型的**——shortcut 把它烘焙成单一刚体网格，BrickKit 的碰撞代理（`catalog/parts.json:5554-5571` 的 2 个 `boxes`）也是直立双腿的两盒，没有「腿段可绕髋轴转」的数据。**因此「把直立腿平移进座舱叫坐姿」是错的**：平移不改变网格与碰撞盒，得到的仍是直立站姿，只换了位置。
2. **76382 没有手臂姿态表达**。`catalog/ldraw/parts/76382.dat:13-17` 把 `973`（躯干）、`3818/3819`（双臂）、`3820×2`（双手）以固定变换矩阵烘焙成一件（臂矩阵 `0.985 ±0.17`，手部 `0.707` 项）。`3818.dat:8-13` 的 `!HELP` 明确写「把臂绕 x 轴旋转到所需抬角（0/-45/-90/-135）」——**这是给 LDraw 建模者手工重排子文件的说明，不是运行时参数**；BrickKit `buildPart` 直接吃烘焙后的 `76382.dat`，无逐臂变换入口（`src/ldraw/loader.mjs:164-175`）。`catalog/parts.json:5615-5648` 的 4 个 `boxes` 也只覆盖这一个固定姿态。
3. **既有 `mechanisms / pose / assembly groups` 都不能表达坐姿**：
   - `mechanisms[].restAngle` 是**绕单轴把整个 mechanism 的 `parts` 统一旋转**（`src/core/core.js:2663-2677` `_restObbs`、`core.js:3140-3146`），且要求真实铰接证据（`docs/数据格式.md:140-146` `mech-axis`），不是分肢关节；
   - `actions-v1/pose.js` + `orientations.js` 的「姿态」是**整件 24 正交朝向**（`orientations.js:2-5`，`pose.js:1-6`），不是人仔肢体角；
   - `mechanisms[].groups` / `subassembly` 是**多刚体同步运动 / 子组件挂装**（`docs/数据格式.md:111-138`、`core.js:3481-3539`），都以「组内刚体 + 组外真实连接边」为前提，不能凭空产生一个坐姿网格。
   - 全仓 grep（`src/viewer`、`src/core/actions-v1`、`src/core/assembly-v1`）无 `gravitySupport/restContact/搁置/重力支撑` 任何实现；`src/core/core.js` 里 `gravity` 只指 `gravity-topple`（倾覆）与 `gravity-overhang-uncertain`（不确定带），**与「支撑」无关**。
4. **引擎当前无「重力搁置」语义，坐姿必报 floating**：支撑图 `supportAdj` 只由连接器边 `adj` + `illegalLinks` + 子组件挂装构成（`core.js:3489-3495`、`3501-3539`）；`reach()` 从基准层泛洪（`core.js:3654-3675`）。`73200` 的 `receptors.length === 0`（本会话 `partConnectors` 实测；`test/60239-manual-fidelity.test.mjs:162-163` 亦钉死）。把四级链放进座舱 → `floating` error（`out/60239-fidelity-repair/probe-minifig-seat.mjs` 本会话重跑：`at [5,1,2] → ok=false errors=1 codes=floating,seam-disconnected…`，`E floating … p161`）。
5. **「无底孔 ≠ 不能合法搁置」成立，但要先证明真实支撑/碰撞与姿态**。本会话实跑两个最小对照：
   - 无凸点光板 `4162` 上搁 `73200`（底 `y=1` = 板顶 `y=1`）→ `ok=false errors=[floating] warnings=[]`（**只有支撑图缺边，无穿模**）；
   - 有凸点板 `3020` 上搁同一件 → `ok=false errors=[floating] warnings=[stud-intrusion]`（凸点被实心腿底吞入）。
   即搁置要合法，必须同时满足：① 有明确的**承重接触面**（无凸点/凸点已被接住）；② 零穿模（含 `stud-intrusion`）；③ 姿态是真的坐姿（腿网格与碰撞代理同步弯曲）；④ 支撑图有一条**方向明确、与扣合分开**的边。**当前引擎四条都不满足**，所以本文只给方案，不宣称可用。
6. **部分完成 / 未知项（不假装可用）**：官方 page-33 的坐入是「掀顶 → 整只人仔插入」的**一步装配**，官方并**未**画出屈腿网格；LEGO 实物坐姿靠胯轴转动，但 LDraw 官方库里（`catalog/ldraw/parts/`）**没有坐姿腿的独立 .dat 或 shortcut**（本会话 `ls` 仅 `3815/3815c01/3816/3817/73200`；`find | grep -i sit` 只命中无关词）。因此「真实坐姿腿网格」需要**新作一版带屈腿矩阵的 shortcut + 同步的碰撞盒/资产定义**，其角度（约 90°）须由官方实物/说明书姿态复核，本文**不擅自定死数值**。在这版几何与「重力搁置」语义都落地并回归前，60239 人仔保持独立站立配件，`meta.knownIssues` 保留坐姿阻塞登记（`docs/60239-manual-fidelity-repair.md:52,78`）。

---

## 1. 官方几何证据（逐条可复核）

| 事实 | 证据（本会话实读） |
|---|---|
| 73200 是 shortcut 组合件、腿写死 | `catalog/ldraw/parts/73200.dat:1-20`（`!LDRAW_ORG Shortcut`、唯一 `1 14 0 0 0 … 3815c01.dat`） |
| 3815c01 = 胯 + 双腿，单位矩阵 | `catalog/ldraw/parts/3815c01.dat:24-26`（`3815` @0、`3816`/`3817` @`(0,12,0)`，无旋转） |
| 髋轴是实物横向铰、非模型自由度 | `catalog/ldraw/parts/s/3815s01.dat:29-30`（`hipstud` @`±10,0,0`）、`:39-46`（`4-4edge/4-4disc/4-4cylc` @`y=12` 构成绕 z 的圆柱轴） |
| 腿部 .dat 自带「下移 12 对齐胯」提示 | `catalog/ldraw/parts/3816.dat:7`、`3817.dat:7`（`!HELP Move down 12 units`）——只是建模提示 |
| 胯顶双榫 = 目录 `minifig.pegs` | `catalog/parts.json:5540-5552`（`[[-0.5,6,0],[0.5,6,0]]`）；`tools/gen-parts-catalog.mjs:66-68` 注明来自 `3815s01 hipstud x=±10 LDU` |
| 73200 无底面受体 | `catalog/parts.json:5539`（`antistudCells: []`）；`partConnectors` 实测 `receptors=0`；`p16c` 回归 `test/p16c-cabin-minifig.test.mjs:143` 断言空数组 |
| 73200 碰撞代理 = 直立双腿两盒 | `catalog/parts.json:5554-5571`（腿盒 `y 0..4.63`、胯盒 `y 2.38..5`）；`catalog/assets-v1/definitions/73200.json` `collision.boxes` 同源换算；`test/p16c-cabin-minifig.test.mjs:205-208` 逐字钉死 |
| 76382 是 shortcut、臂手固定矩阵 | `catalog/ldraw/parts/76382.dat:1-17`（`973` + `3818/3819` @`±15.552,9` 旋转矩阵 + `3820×2`） |
| 臂抬角是建模 HELP，非运行时参数 | `catalog/ldraw/parts/3818.dat:8-13`、`3819.dat:8-13`（`-45/-90/-135` 抬角说明） |
| 76382 碰撞代理 = 固定姿态四盒 | `catalog/parts.json:5615-5648`；`catalog/assets-v1/definitions/76382.json` `collision.boxes`；`test/p16c-cabin-minifig.test.mjs:211-216,285-291` |
| 官方几何核对尺寸（代理取天花板） | `catalog/ldraw/verification.json:63305+`（73200 measured `39×51×21` LDU）、`:64711+`（76382 measured `62.3×50.9×34.1` LDU），均 `ok:true`、`handWritten:true` |
| 官方 page-33 是「坐进驾驶舱」 | 本会话打开 `out/manual-pages/60239/page-33.png`：黄色向下箭头把人仔插入掀顶后的座舱、白车顶+蓝灯条以上箭头取下、仅两路锥留地面；`docs/60239-manual-fidelity-repair.md:27,78` 同述 |

---

## 2. 引擎现状：连接 / 支撑 / 碰撞 / 悬臂 四条数据通路（设计必须分流）

| 通路 | 实现 | 语义 | 本方案是否改动 |
|---|---|---|---|
| `adj`（真实连接图 / 扣合图） | `core.js:3312-3360`（`partsConnected` + `lockingClutchStats`） | 只由**连接器实测配对**产生：凸点↔底孔、bar↔clip、pin↔hole、minifig 榫↔榫眼、门铰；`lockingClutches` 计平动锁死离合器数 | **不动** |
| `rigidAdj`（刚性图） | `core.js:3320-3329` | 只 `top/side × antistud` 算刚体边；minifig 榫保留 yaw 自转自由度 | **不动** |
| `supportAdj`（支撑图） | `core.js:3489-3495`、子组件 `3501-3539` | `adj` 克隆 + `illegalLinks` 边 + 子组件锚点边；`reach()`（`3654-3675`）与 `connectedComponents`（`4055-4070`）都用它 | **只增一类新边**（见 §3），不改既有边 |
| `boxesMap` / 3D 穿模 / `stud-intrusion` | `core.js:3167-3296`、`2701-2775` | `partBoxes`（`554-706`）多盒 + `partsCollide`；`stud-intrusion` 要求「凸点未被接住 + 两件无合法扣合」 | **不动判据**，只要求新坐姿盒同步 |
| `cantilever-single-stud` / `gravity-topple` | `core.js:2393+`、`2562+`、`2643-2655`（`auditStructure`） | 基于 `adj` + `studPairCount` + `unreliableProxyIds`；人仔/薄壳分量走不确定带 | **保留**，见 §3.4 约束 |

关键分流原则（落实「core 连接与重力支撑分开、非连接接触不得计为扣合」）：
- **连接 = 扣合**：只有 `adj`（连接器配对）能宣称「扣上了」。`adj` 决定 `partsConnected`、`studPairCount`、`rigidAdj`、悬臂审计。
- **支撑 = 可达**：`supportAdj` 只回答「重力方向上有没有落到已支撑体上」。新增的搁置关系**只进 `supportAdj`，绝不进 `adj`/`rigidAdj`**，因此 `partsConnected(人仔,座舱)` 仍为 false、`studPairCount` 仍为 0、机构刚性图不受影响。
- **接触 ≠ 扣合**：搁置的接触面是几何事实，但不得被计为任何连接器配对；也不得借 `illegalLinks`（`core.js:3416-3467` 每条必发 warning、`kind` 白名单且要求三轴贴住）或 `mechanisms[]`（`core.js:3140` / `docs/数据格式.md:146` 伪造属作弊）来冒充。

---

## 3. 最小扩展方案（数据契约 + 文件归属）

### 3.1 新数据契约：`model.restSupports[]`（模型层，opt-in，默认关闭行为逐字节不变）

```jsonc
// examples/60239.brick.json（落地阶段才写；本文不写）
{
  "restSupports": [
    {
      "id": "seat-minifig",
      "part": "p161",            // 被搁置件（人仔下肢 / 或新的坐姿组合件）
      "on": "p008",              // 承重件 id（座舱内的座椅/光板面）
      "face": "+y",             // 承重方向：被搁置件重力沿 -y 压到 on 的 +y 面
      "contact": {               // 接触证据（由 partBoxes 实测，不手写坐标）
        "planeY": 4.5,          // 世界片层：on 的顶面 y1 == part 的某盒底面 y0
        "patch": [5, 7, 2, 3]   // x0,x1,z0,z1 世界格：两盒水平重叠区（非退化）
      },
      "pose": "seated-v1"        // 可选：引用新零件姿态（见 §3.3），缺省=零件原姿态
    }
  ]
}
```

字段约束（由 `validate` 校验，违反即 error，不得静默）：
- `part`/`on` 必须是存在的零件 id，且 `part !== on`；
- **几何前置（防任意洗白）**：用 `partBoxes(part)` / `partBoxes(on)` 复核 `contact.planeY` 处确实「`on` 顶盒 `y1 ≈ planeY` ∧ `part` 底盒 `y0 ≈ planeY`」且水平重叠 patch 面积 > 0；这是 `illegalLinks` 已有「三轴贴住」前置（`core.js:3439-3464`）的同款保守口径，**不得省略**；
- **零穿模前置**：`partsCollide(part, boxes, on, boxes) === null`（`core.js:1257`），且 `studIntrusionFindings`（`core.js:2728`）对该对不报 `stud-intrusion`——即承重面不得有未被接住的凸点顶住被搁置件。若无凸点光板 `4162` 通过、有凸点板 `3020` 不通过（本会话 §0.5 实测）；
- **不得计入 `adj`**：`restSupports` 只在 `core.js:3489` 之后、`reach()` 之前，向 `supportAdj` 加一条 `(part,on)` 无向边；`adj`/`rigidAdj`/`studPairCount` 一行不改；
- **不得引入全局 floating 豁免**：`reach()`（`3654-3675`）逻辑不变，只是 `supportAdj` 现在多一类有几何证据的边；远处悬空件（`core.js:3430-3438` 评审反例）因 `contact` 前置不成立，仍报 `floating`；
- **可见性**：每条生效的 `restSupports` 写进 `info`（新 code `rest-support`，携带 `part/on/planeY/patch`）与 `stats.restSupports`（计数），与 `declared-overlap`（`core.js:3142-3143`）同款「显式留痕、不静默」；缺该 code 时不得被读成「已扣合」。
- 开关边界：默认不声明 `restSupports` 时，全部行为与现状逐字节一致——保护 `test/core.test.mjs:194,697` 的 `deepEqual(warnings,[])` 与 `p17c:149`/`p18:24` 的零 warning 门禁。

### 3.2 文件归属（落地阶段，本文不改）

| 文件 | 改动 |
|---|---|
| `src/core/core.js` | ① 新增 `validateRestSupports({good, boxesMap, connMap, byId, cat})` 纯函数（贴住/零穿模/零 intrusion 三前置，返回 `{edges, info, errors}`）；② 在 `core.js:3489` `supportAdj` 构造后、`:3673` `reach()` 前注入边（只 `supportAdj`）；③ `info`/`stats` 透出。**不碰** `adj`/`rigidAdj`/`studPairCount`/`partBoxes`/`partsCollide`/`studIntrusionFindings`/`cantileverFindings`/`gravityToppleFindings`/开关边界。 |
| `docs/数据格式.md` | 增 §2.x `restSupports[]` 字段表 + 校验码表一行 `rest-support`（info）；明确「非连接接触不得计为扣合」「与 `illegalLinks`/`mechanisms` 的区别」。 |
| `cli/brickkit.mjs` | 无需新子命令；`validate` 已把 `info`/`stats` 全量打印（`docs/minifig-audit-fix.md:97`）。可选：给 `validate` 的 JSON 输出加字段说明。 |
| `test/rest-support.test.mjs`（新） | 正/负例（§4）；**不修改**任何既有断言。 |
| `src/viewer/*`、`booklet`、`export-ldraw` | **不改**：`restSupports` 只是校验层支撑语义，不改变零件位姿/分组，渲染与图纸读数不变（除非 §3.3 的新零件姿态另需 viewer 支持）。 |

### 3.3 新零件姿态（BOM 不变的前提下设计，不落地）

- **BOM 不变**：`examples/60239.bom.json` 的 `73200/76382/3626b/11303` 各 1 件、`test/p18-60239-full.test.mjs:56-58` 钉死 `model.parts.length === 91`。坐姿**不得**通过「加一件坐姿腿」或「删直立腿」实现；人仔 4 件件号与数量保持不变。
- 两条可选路线（落地阶段二选一，本文不实现、不宣称可用）：
  1. **同件号姿态变体**：给 `73200` 增加一个**派生姿态条目**（如 `73200` 的 `poseVariants.seated`），引用一份**新作 LDraw shortcut**（`3815` + 两条 `3816/3817` 绕胯轴 ~90° 的实例矩阵），放在 `catalog/ldraw/parts/` 之外的**扩展镜像目录**（`src/ldraw/loader.mjs:27` `LDRAW_ROOTS` 已含 `catalog/ldraw-full` 优先位，可放该处而不动官方镜像），通过 `OFFICIAL_ALIASES`/条目字段让 viewer 按 `part.pose` 选 .dat。**关键铁律**：`catalog/parts.json` 的 `boxes`、`catalog/assets-v1/definitions/73200.json` 的 `collision.boxes`、以及新 .dat 网格**必须同步换成屈腿后的多盒**（腿段 + 水平大腿 + 座面接触盒），否则就是「网格坐姿、碰撞盒站姿」的假实现——这正是要求「seated 腿网格和碰撞代理必须同步」。`catalog/assets-v1/index.json` 的 `contentHash` 会随定义变化（`src/core/assets-v1/lock.js:10-11,104-111`），须重跑 assets compile 并同步 assetLock，属落地阶段独立任务。
  2. **仅元数据姿态（不推荐单独用）**：只在 `part.pose` 标注 `seated` 供 viewer 做显示旋转，但引擎 `partBoxes` 仍是直立盒——**违反同步铁律，不能通过验收**，除非同时按 §3.3.1 换盒。
- 姿态角度必须来自官方实物/说明书姿态复核；本会话**未**取得屈腿角度的官方数值（page-33 只画插入箭头，不画屈腿网格），故此项登记为**部分完成 / 未知**，不得填入猜测值。
- `76382` 手臂姿态同理：若要「握方向盘」（page-33 人仔在驾驶位），需按 `3818.dat:8-13` 的抬角矩阵另作带臂姿态的 shortcut + 同步 4 盒；本文不设计其数值。

### 3.4 放置支撑要防穿模和悬空；保留危险悬臂检测

- **防穿模**：`restSupports` 三前置里的 `partsCollide === null` 与「无 `stud-intrusion`」共同保证；`allowCollision` 仍是 `KNOWN_CONTACT_PAIRS` 的 2 组（`examples/60239.brick.json` `meta.allowCollision`，本会话 `validate` 输出 `declaredOverlaps:4`），**不扩大**。座舱内 `p007 73081`（方向盘台，`boxesY 0.5..6.5`）、`p008 2432`（把手光板，`0.5..4.5`）、`p011/p012 22889`（倒斜壳，内腔凸点 `y=3.5`）本会话实测均有实体/凸点，任何坐姿盒必须逐对过 3D 盒检查，不能只挑一个空坐标。
- **防悬空**：`part` 通过 `restSupports` 边连到 `on`，`on` 必须已在 `reach()` 可达集合（其自身经 `adj` 连到底座，见 `core.js:3656-3659`）；`restSupports` 只补「最后一跳」，不替代底座连通。装配步 `step-order`（`core.js:3677-3692`）照常判定：承重件步必须早于人仔步。
- **保留危险悬臂**：`cantilever-single-stud`（`core.js:2393+`）、`step-cantilever`（`core.js:2949+`）、`gravity-topple`（`core.js:2562+`）判据一行不改。因为 `restSupports` 边**不进** `adj`/`studPairCount`，这些审计看到的仍是「人仔链内部 4 件 + 髋部 2 榫双离合器」的真实拓扑——站立人仔髋部 `lockingClutches=2` 不落候选（`docs/minifig-audit-fix.md:90-95,131`），灯笼四臂 / bar↔clip / 梯子倾覆三类负例必须仍全红（`test/physics-audit.test.mjs:162,565,532`）。**不得**用「声明 restSupport 就跳过悬臂审计」的捷径。

### 3.5 说明书 page-33 接触关系（落地后的判定目标）

| 关系 | 物理事实 | 引擎应得结论 |
|---|---|---|
| 人仔下肢底面 ↔ 座舱承重面（`p008 2432` 光板顶 / 座椅面） | 重力搁置、面接触、无凸点扣合 | `partsConnected=false`、`studPairCount=0`、`supportAdj` 有边、`floating` 不报、`overlap`/`stud-intrusion` 不报、`info` 含 `rest-support` |
| 人仔 4 件内部 腿↔上身↔头↔帽 | minifig 榫↔榫眼 + 头顶凸点↔帽底孔，真实扣合 | `adj` 边、`lockingClutches=2`（髋）、单一连通体（`test/p16c-cabin-minifig.test.mjs:381-400` 已钉） |
| 掀开的车顶+灯条 | `mechanisms`/可取下总成（现状 `mechanisms=undefined`，属另一装配关系，见 `docs/60239-manual-fidelity-repair.md:23`） | 不在本方案范围；不得借它给坐姿补连接 |
| 两路锥 | 独立地面配件 | `accessory:true`，保持 `connectedComponents` 语义（`p18:30-31` 现钉 4 块含「车体外站立人仔」；坐姿落地后该数会变，须在证据充分后统一改既有断言，不能先改断言凑绿） |

---

## 4. 可执行正 / 反例（落地阶段 `test/rest-support.test.mjs`，本文未运行）

> 以下为**要写的测试**，不是已跑结果。仅 §0.5 的两个 `validate` 对照与 §4 标注「本会话实跑」的命令在本会话执行过。

**正例（必须 0 error）：**
1. 无凸点光板 `4162` @`[1,0,2] rot90` + `73200` @`[5,1,2]` + 合法 `restSupports{part:p161,on:seat,face:+y,contact}` → `ok:true`，`floating` 消失，`info` 含 `rest-support`，`errors` 无 `overlap`/`stud-intrusion`；`connectedComponents` 合并为 1。
2. 四级链 `73200→76382→3626b→11303`（`test/p16c-cabin-minifig.test.mjs:381-400` 的同款）整体由 `restSupports` 的 `part=p161` 落到座舱 → 整链 `floating` 消失，链内 `partsConnected` 三对仍为 true，**且** `partsConnected(p161, seat)` 仍为 false（证明未伪造扣合）。
3. BOM 不变：`model.parts.length === 91`、四件人仔件号/数量不变（`p18:56-58`）。

**反例（必须报对应 error，不得被洗白）：**
4. **远处悬空**：`73200` @`[100,50,100]` + `restSupports` 指向座舱 → `contact` 前置不成立 → `floating` 仍报、`rest-support-format`/`rest-support-not-adjacent` error（复刻 `core.js:3430-3438` 评审反例）。
5. **凸点顶住**：承重面换成 `3020`（有顶凸点）→ `stud-intrusion` 仍报（本会话实跑 `B_STUDDED_REST`：`errors=[floating] warnings=[stud-intrusion]`），`restSupports` 不得消除它。
6. **实体穿模**：被搁置件盒与承重件盒有正体积交集 → `partsCollide` 命中 → `overlap` error 仍报，`restSupports` 不得豁免（不得借 `allowCollision`）。
7. **伪造扣合回归**：声明 `restSupports` 后 `partsConnected(part,on)===false`、`studPairCount(part,on)===0`、`rigidAdj` 不含该边；`mechanisms`/`illegalLinks` 计数不变。
8. **危险悬臂不回归**：`test/physics-audit.test.mjs:162`（灯笼四臂）、`:565`（bar↔clip）、`:532`（梯子倾覆+配重）在三文件批下仍全绿；`test/viewer-xray.test.mjs:60` 的 `cantilever-single-stud: 32` 精确计数不变。

---

## 5. 回归面（落地阶段必须实跑，本文仅记录基线）

本会话**实跑**的基线（未改任何代码，用于对照）：
- `node cli/brickkit.mjs validate examples/60239.brick.json --seam-audit --motion-audit --pretty` → `ok:true, errors:[], warnings:[]`，`stats`: `parts:91, connectedComponents:4, declaredOverlaps:4, gravityOverhangUncertain:1`，`info` 含 `gravity-overhang-uncertain` + 4 条 `declared-overlap`。
- `node --test test/minifig-audit-semantics.test.mjs test/p16c-cabin-minifig.test.mjs` → `26 tests, 26 pass, 0 fail`。
- `node --test test/physics-audit.test.mjs test/viewer-xray.test.mjs test/core.test.mjs test/p17c-superstructure.test.mjs test/p18-60239-full.test.mjs test/60239-manual-fidelity.test.mjs` → `60 tests, 59 pass, 1 fail`（唯一失败 `P18 ⑶ status=complete` 旧断言，与 `docs/60239-manual-fidelity-repair.md:82-83` 登记的既有冲突一致，**非本方案引入**）。
- 本方案落地后必须重跑以上三批 + 新增 `test/rest-support.test.mjs`，并补跑 `test/engine-c3-*.test.mjs`（`60239.fixed` AS-05 冻结基线）、`test/engine-connection-guards.test.mjs`（连接层统一）、`test/assembly-booklet.test.mjs`、`test/portable-source.test.mjs`；`catalog-verify`（`node cli/brickkit.mjs catalog-verify`）须仍 `hardErrors: []`。**全量 `node --test` 本会话未运行**，按任务约束只做定向验证。

---

## 6. 阻塞 / 未完成登记（不冒充可用）

1. **重力搁置语义缺失**：`restSupports` 只在本文设计，`src/core/core.js` 未改；当前任何「坐进驾驶舱」摆位都是 `floating` error。→ 落地阶段先做 §3.1/§3.2。
2. **坐姿腿网格缺失**：官方 LDraw 库无坐姿腿 .dat/shortcut；屈腿角度无官方数值。→ §3.3 需新作扩展镜像 shortcut + 同步 `boxes` / assets 定义 / assetLock，属独立任务；**在此之前不得把直立腿平移进座舱并称为坐姿**。
3. **手臂姿态缺失**：`76382` 固定矩阵，握方向盘姿态需另作 shortcut + 同步 4 盒；未设计数值。
4. **座舱承重面未定案**：本会话只实测 `p007/p008/p011/p012` 的盒与凸点（`p008 2432` 无顶凸点、`boxesY 0.5..4.5`；`p011/p012 22889` 内腔有 `y=3.5` 凸点），未逐对求出「无凸点、零穿模、能承重、且坐姿盒放得下」的唯一合法 `on` 与 `planeY`。落地阶段用 `b.findCandidates` / `partBoxes` 实算，不得手写坐标。
5. **既有断言联动**：`p18:30-31` 钉 `connectedComponents===4`、`p18 ⑶` 钉 `status==='complete'`、`test/60239-manual-fidelity.test.mjs:153-163` 钉「人仔仍在车体外 / 73200 receptors=0」。坐姿落地后这些断言需在证据充分后统一更新，**不得先改断言凑绿、不得改回 `complete` 掩盖**。
6. **共用 LDraw 原点映射**（`docs/60239-manual-fidelity-repair.md:59-72`）：`76382/11303` 等件 `--geom ldraw` 与 `--geom param` 烘焙盒不一致，属独立下一阶段问题，本方案不触碰、也不在模型坐标里加反向偏移。

---

## 7. 本会话实跑命令清单（逐条，供复核）

| 命令 | 结果 |
|---|---|
| `node cli/brickkit.mjs validate examples/60239.brick.json --seam-audit --motion-audit --pretty` | `ok:true, 0E/0W, parts=91, connectedComponents=4, declaredOverlaps=4, gravityOverhangUncertain=1` |
| `node out/60239-fidelity-repair/probe-minifig-seat.mjs` | `at [5,1,2] → ok=false errors=1 codes=floating,seam-disconnected…`；`E floating … p161`；脚本随后因 `remove` 找不到 p163 抛错（既有探针缺陷，不影响第一条结论） |
| `node --input-type=module -e "<partConnectors/partBoxes 4 件>"` | `73200 receptors=0 studs=2 minifig:peg`；`76382 receptors=2 studs=1`；`3626b receptors=2 studs=1 top`；`11303 receptors=2 studs=0`；4 件 `needsExactBoxCheck=true` |
| `node --input-type=module -e "<TILE_REST / STUDDED_REST>"` | `A_TILE_REST(4162): ok=false errors=[floating] warnings=[]`；`B_STUDDED_REST(3020): ok=false errors=[floating] warnings=[stud-intrusion]`（含 `p161 的实心底面把 seat2 的凸点…整根埋进体内`） |
| `node --test test/minifig-audit-semantics.test.mjs test/p16c-cabin-minifig.test.mjs` | `26/26 过` |
| `node --test test/physics-audit.test.mjs test/viewer-xray.test.mjs test/core.test.mjs test/p17c-superstructure.test.mjs test/p18-60239-full.test.mjs test/60239-manual-fidelity.test.mjs` | `60 tests, 59 pass, 1 fail`（`P18 ⑶`，既有） |

未运行：全量 `node --test`、`catalog-verify`、六向 `render`、`diff`（仓库无 60239 实拍照片集，`docs/60239-minifig-audit-diagnosis.md:31` 已登记）、任何写入 core/目录/模型/测试的操作。本文为**只读设计交付**。
