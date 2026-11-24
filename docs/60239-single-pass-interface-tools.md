# 60239 单通道 · 接口/姿态求解工具

> 交付范围：`src/core/builder.js`、`src/core/core.js`、新增 `src/core/vehicle-contact.js`、
> 新增 `test/assembly-interface-pose.test.mjs`。
> **不包含**：`src/core/contact-solver.js`、`src/core/rest-support.js`、`src/core/part-pose.js`
> 的修改（另一位负责人），也不跑完整 60239 生成器 / 重建 / render / 导出。
>
> 本文所有代码位置均按本会话实读；所有数值均由本会话实跑命令得到，命令与输出摘要随条记录。

---

## 0. 为什么需要这套工具（一句话）

60239 这类整车模型里，**「引擎报 ok」不等于「装对了」**：

- `findCandidates(...)[0]` 只是排序首位，在 18892 的轮销上它与另外 15 个候选**并列**，
  谁都不是「正确落位」；
- 只要零件带 `wheel` 字段，旧 `gravityToppleFindings` 就把它的 AABB 四角塞进支撑凸包——
  一颗悬空 1 片的轮胎能把支撑多边形撑大 2 格，于是**真实倾覆被漏报**；
- 人仔一旦带 `pose`，「求解用站姿、落位后按坐姿」会得到两套几何，
  builder 的即时穿模判定与 `validate` 会直接分叉。

下面四组工具分别对应这三件事。

---

## 1. pose 从求解第一步贯通（`snapPart` / `findCandidates` / `tryAdd`）

### 1.1 改动

| 位置 | 改动 |
|---|---|
| `src/core/core.js:1795`（`snapPart`）→ `:1809` | 探针 `probe` 带上 `childPart.pose`；缺省不写字段（站姿逐位不变） |
| `src/core/builder.js:880-887`（`tryAdd` 的 autoSnap 分支） | `findCandidates` 调用透传 `pose`；`:907` 落位时 `snapPart` 再透传一次 |
| `src/core/builder.js:917` / `:923`（`tryAdd` 的显式 `stud` 分支） | 同上；`:956` 的 `suggestedCandidates` 回填也带 `pose` |
| `src/core/builder.js:1109`（`findCandidates`） | `opts.pose` 进入探针（`:1220`）与 `countEngagedAndIntrusions` 的 entries，候选的碰撞/侵入判定按姿势几何 |

### 1.2 不变式（可回归的话就是这两条）

1. **站姿恒等**：`pose` 缺省时探针对象里根本不出现 `pose` 键，
   `partBoxes` / `partConnectors` 走同一条旧路径 → 候选集、坐标、排序逐位不变。
   实测：`test/builder.test.mjs` 38 条全过（含 `deepEqual(cands[0].at, [1,3,0])` 与
   `engagedConnectors === 4` 的精确断言）。
2. **姿势盒真不同**：`73200` 的 `seated-v1` 把腿由 y 0..4.63 转平到 y 2.375..4.875
   （`part-pose.js` 的 `posePartBoxes`，本会话实跑
   `posePartBoxes(DEF.boxes, 'seated-v1', '73200', 5)` →
   `[[-0.98,0.98,2.375,4.875,-0.452,1.4],[-0.9,0.9,2.38,5,-0.5,0.5]]`）。
   所以「坐姿底面比站姿高」是可断言的硬事实（测试 ①-1/①-3 断言 > 1 片）。

### 1.3 启用的最小反例

- `test/assembly-interface-pose.test.mjs` ①-1：同一父件、同一 `stud`/`receptor`，
  传不传 `pose` 的 `at/up/rot` 必须逐位相同（连接器不动），但盒必须不同。
- ①-2：先放站姿人仔、再在同位置放坐姿人仔 → 必须 `collision`，且
  `collidingWith` 点名站姿那件、文案带 `pose="seated-v1"`。
- ①-3：`findCandidates('73200', { on:'head', under:true, pose:'seated-v1' })` 的
  首个候选直接 `tryAdd` 复现，`at` 必须一致。

> **限制（如实记录）**：`73200` 只有 `minifig` 榫、没有底孔，正面叠放（`on` 顶面凸点）
> 恒为 0 候选；带 `pose` 的落位必须走 `under: true`（挂到 3626b 头的 `minifig` socket）
> 或 rest 路径。这是**目录连接器事实**，不是本轮改动引入的。

---

## 2. 严格父件/接口筛选、多点扣合、候选歧义诊断（`findCandidates`）

### 2.1 新增 opts（全部 opt-in，缺省行为逐位不变）

| opt | 语义 | 失败方式 |
|---|---|---|
| `parentParts: string[]` | 只接受这些父件 id（可多父件，替代单值 `on`） | 列表里有不存在的 id → **抛错**（拼错父件 id 不得静默变成「零候选」） |
| `requireStudKinds: string[]` | 只接受这些**父件侧**连接器 kind（非 `under` 时约束凸点，`under` 时约束父件受体） | 未知 kind → **抛错** |
| `requireReceptorKinds: string[]` | 只接受这些**子件侧**底孔 kind（`under` 时约束子件凸点） | 未知 kind → **抛错** |
| `minEngagedConnectors: number` | **多点扣合约束**：候选必须至少有这么多对真实扣合 | 不足 → 剔除（不是降权），计数进 `ambiguity.rejected.engagement` |
| `ambiguousDetail: true` | 返回数组上挂不可枚举的 `ambiguity` 对象 | — |

`on` 与 `parentParts` 同时给且互相矛盾 → 抛错。

### 2.2 `ambiguity` 结构

```js
candidates.ambiguity = {
  requested: { parentParts, on, requireStudKinds, requireReceptorKinds,
               minEngagedConnectors, pose, checkPhysics },
  total: candidates.length,
  rejected: { parent, studKind, receptorKind, engagement, collision, intrusion, other },
  duplicatePoses: [{ at, rot, up, hits: [{on,stud,receptor,under}] }],
  ambiguousTie: { engagedConnectors, count, pick: [...] } | null,
  hint: string,
}
```

两条诊断回答的是**不同问题**：

- `duplicatePoses`：同一个 `(at,rot,up)` 由多组不同接口达成 → **落点可靠，但反推不出扣的是哪颗凸点**。
- `ambiguousTie`：排序后最高扣合数并列且来自不同接口 → **几何无法唯一确定，`candidates[0]` 不是正确性证明**。

`ambiguity` 用 `Object.defineProperty(..., { enumerable: false })` 挂载，
所以 `length` / `map` / `JSON.stringify` / `deepEqual` 结果逐位不变
（测试 ②-4 断言 `Object.keys(cands)` 不含 `ambiguity`、JSON 序列化不改变 length）。

### 2.3 实测证据

| 场景 | 命令/输出 |
|---|---|
| 11208 在 18892 上（不筛接口） | 16 个候选，`ambiguousTie = { engagedConnectors: 1, count: 16 }`，hint 含「candidates[0] 不是正确性证明」 |
| 同上 + `requireStudKinds:['pin'], requireReceptorKinds:['axle']` | 仍是这 16 个（11208 只有 `axle` 底孔，18892 的 `top` 路径在 autoSnap 下全被几何剔除）；`studKind` 集合 = `{pin}` |
| 3020 板上 `requireStudKinds:['pin']` | 0 候选，`rejected.studKind > 0`（可追踪） |
| 3022 在 3020 上 `minEngagedConnectors: 2` | 通过；`rejected.engagement = 48` |
| 3022 在 3020 上 `minEngagedConnectors: 5` | 0 候选；`rejected.engagement = 112`（2×2 板最多 4 点） |

### 2.4 「不允许用 candidates[0] 当正确性」的落地写法

```js
// ❌ 旧写法（正确性靠运气）
const hit = b.findCandidates(part, { on })[0];

// ✅ 唯一落位：用 near + 多点门槛 + 歧义必须为空
const cs = b.findCandidates(part, {
  on, near: target, maxDist: 0.5,
  minEngagedConnectors: 2, avoidStudIntrusion: true,
  ambiguousDetail: true,
});
if (cs.length !== 1) throw new Error(`目标位不唯一：${cs.length} 个候选\n${cs.ambiguity?.hint}`);
const hit = cs[0];

// ✅ 指定接口（最硬）：直接点名 on+stud+receptor，绕过枚举
b.tryAdd(part, color, { on, stud: 8, receptor: 0, up: '-y', rot: 0 });
```

---

## 3. 轮件真实接地（`src/core/vehicle-contact.js`）

### 3.1 模块边界

纯函数、**不 import core.js**（避免循环依赖），所有引擎原语由调用方注入：

```js
wheelGroundFindings(wheels, chassisGroundY, { wheelCylinder, PLATE })
```

| 导出 | 位置 | 作用 |
|---|---|---|
| `wheelContact(p, def, deps)` | `:41` | 单颗轮件的圆柱接地几何 |
| `groupWheelContacts(contacts, tol=0.08)` | `:111` | 同心嵌套归组，只留外径最大者 |
| `wheelGroundFindings(wheels, chassisGroundY, deps, opts)` | `:184` | 共面/接地总判定 + 逐轮 findings |
| `DEFAULT_GROUND_TOL = 0.05` | `:29` | 接地容差（片，≈0.16mm） |

### 3.2 单位换算（最容易错的一处）

`wheelCylinder` 返回的 `r` 是**格**，`halfT` 的单位**随轴**（轴向 y → 片；轴向 x/z → 格）：

| 轮轴 | 接地高度 | patch 形状 |
|---|---|---|
| `x` / `z`（平放） | `center[1] − r / PLATE`（格→片，PLATE=0.4 → ×2.5） | 沿轮轴的线段（半厚 `halfT` 格） |
| `y`（圆盘平躺） | `center[1] − halfT`（**已是片**） | 8 边形圆（半径 `r` 格） |

**混用后果**：把 `r` 当片用，1.32 格半径的轮胎接触面抬高到 3.3 片（真实 1.32 片），
整车轮子「浮在空中」；把 `halfT` 当格用，平躺件沉进地里。
测试 ③-1 同时钉住两条：`11209` 平放 `contactY = 3.28 − 3.3 = −0.02`，`up:'+z'` 平躺
`contactY = center[1] − halfT`。

### 3.3 同心嵌套

`11208`（轮辋 r=0.91）套在 `11209`（轮胎 r=1.32）里时，**只有轮胎的圆柱面能着地**
（目录 `bore ≤ rim.outer ≤ tyre.outer`，`core.js` 的 `rimTyreMatches` 同口径）。
`groupWheelContacts` 的归组条件**两条缺一不可**（本会话实测踩过一次）：

1. 垂直平面内圆心重合（±0.08，与 `connectorPairMatches` 同量级）；
2. **沿轮轴的区间重叠**（`center[i] ± halfT`，`i` = 轮轴分量）。

只比 ① 会把车左/车右两个独立轮子并成一个：60239 的前轴两条轮胎轮心都是
`(x=2, y=2.77)`、z 分别 0.3 / 5.7（相差 5.5 格），只按 ① 会判成「右胎嵌套在左胎里」，
整车接地轮数直接少一半。加上 ② 后（轮胎轴向半厚 0.625 格，5.5 格不重叠）才是正确答案。

60239 现有工件实测：8 个轮件 → **4 个接地（4 条轮胎）+ 4 个嵌套件（4 个轮辋）**，
`nestedIn` 分别是 `wF01→wF02, wF11→wF12, wR01→wR02, wR11→wR12`。

### 3.4 两个参考平面必须分开

| 平面 | 定义 | 回答的问题 |
|---|---|---|
| `wheelPlane` | 所有非嵌套轮件 `contactY` 的最小值 | 轮子之间共面吗？（`coplanar` / `maxSpread`） |
| `chassisY` | **非轮件**的最低实体面（调用方给） | 车壳先着地还是轮子先着地？ |
| `groundY` | `min(chassisY, wheelPlane)` | 全模型实际停放面 |

`chassisY < wheelPlane − tol` → `chassisDrags = true`：车壳拖地，轮子根本没挨到地面。
两者分开是为了让「前后轮差 1 片」和「整车悬空」不被报成同一条缺陷。

---

## 4. `gravityToppleFindings` 不再把任意高度轮胎当地面支撑

### 4.1 双口径

| 模式 | 触发条件 | 轮件进支撑凸包的条件 | 支撑点 |
|---|---|---|---|
| **legacy**（缺省） | 不传 `wheelGround`（`gravityToppleFindings` 签名 `:2644`） | `wheelIds` 里的件**无条件**进凸包 | AABB 四角 |
| **exact** | 传 `wheelGround`（`auditStructure` 透传 `:2745`） | 仅 `grounded === true` 的轮件 | 真实接地 `patchPoints` |

exact 模式的第二个修正：非轮件也按**实际地面平面**判接地，不再按「非轮件自己的最低点」——
车壳离地 1 片时，车壳底面的四角不是支撑（它们是悬空的）。

**为什么保留 legacy**：既有回归断言建立在逐字节相同的 warning 输出上
（`test/core.test.mjs` 的 `deepEqual(warnings, [])`、`test/physics-audit.test.mjs` 的逐码账目、
`test/p17a-chassis.test.mjs` 的零警告）。改默认会一次性打破它们，属于「用新检查污染既有门禁」。

### 4.2 启用的最小反例（测试 ④-1，纯合成几何）

```
支撑 base x∈[0,2]  |  外挑臂 arm x∈[2,8]  |  悬空轮 wheel x∈[10,12], y∈[5,5.4]
legacy : topple = []                      ← 轮子把凸包撑到 x=12，质心「在支撑内」
exact  : topple = [{ overhangDist: 2.742 }] ← 轮子没落地 → 不进凸包 → 越界 2.742 格
同几何、把 wheel 标成 grounded:true → exact 也不再报（差异只来自接地事实）
```

### 4.3 60239 现有工件实测（只读，不重新生成）

`examples/60239.brick.json`（91 件、8 个轮件）：

| 轮 | part | 接地高度（片） | 判 |
|---|---|---|---|
| `wF02` / `wF11` | 11209 | −0.53 | 前轴，比后轮高 1.00 片 |
| `wR02` / `wR12` | 11209 | −1.53 | 后轴，最低，定出 `wheelPlane` |
| `wF01`/`wF11`/`wR01`/`wR11` | 11208 | 0.495 / −0.505 | 嵌套在轮胎里，不算接地 |

（`wF11` 与 `wF02` 不在同一根轮轴上——前者 z=−0.2、后者 z=5.2——但接地高度相同，都是 −0.53。）

→ `coplanar: false`、`maxSpread: 1`、`wheel-noncoplanar` 恰好 1 条。

**两种目录口径的 `chassisY` 不同，因此 `wheel-not-grounded` 的条数也不同**（这是实测差异，不是 bug）：

| 目录 | `chassisY` | 全模型地面 `groundY` | 接地 | 悬空 | wheel-not-grounded | `chassisDrags` |
|---|---|---|---|---|---|---|
| 精选 `catalog/parts.json` | −0.50 | −1.53（后胎定面） | 2（后轴两条胎） | 2（前轴两条胎，高 1.00 片） | **2 条**（`wF02`, `wF12`） | false（车壳在后胎之上） |
| 合并 `mergeCatalogParts` | −2.00 | −2.00（`p118` 前保险杠定面） | 0 | 4 | **4 条**（4 条胎全部高于 −2.00） | true |

精选目录这一行就是 L-03 的干净读数：**后轮定地面、前轮悬空 1 片**，车壳不拖地。
合并目录多出 `3023b`（前保险杠，只存在于 LDraw 扩充目录），它的底面 y=−2.00
比所有轮子都低 → 车壳先着地、4 条胎全部悬空——这是同一个既有问题的另一种表述。

两者都如实指向 L-03，本轮只**度量并报出**，不修改 60239 坐标、不改目录。

### 4.4 新增 warning 与 stats（仅 `wheelGroundAudit: true`）

| code | 级别 | 含义 |
|---|---|---|
| `wheel-noncoplanar` | warning | 接地轮之间的高度跨度 > `tol`（轮子自定停车面口径） |
| `wheel-not-grounded` | warning | 单颗轮件相对**实际地面**高出 > `tol`（悬空）或低出 > `tol`（沉地） |

`stats.wheelGround` 只有审计跑过才写；**缺字段 = 未运行，不是「全部接地」**。
测试 ③-5 钉住这条：不传 `wheelGroundAudit` 时 `wheel-*` 一条不出现、`stats.wheelGround === undefined`。

---

## 5. 交接项（不属于本轮负责文件）

| 事项 | 归属 | 需要做什么 |
|---|---|---|
| CLI `--wheel-ground-audit` 旗标 | `cli/brickkit.mjs`（`case 'validate'`，`:150-180`） | 加 `const wheelGroundAudit = Boolean(flag('wheel-ground-audit'));` 并透传进 `validate` 的 opts。core 侧已就绪 |
| `contact-solver.js` / `rest-support.js` 的轮件口径 | 另一位负责人 | 若这两处也用「带 wheel 字段就算支撑」，建议改调 `wheelGroundFindings`，避免与 gravity 口径再次分叉 |
| `part-pose.js` 的臂关节 | 另一位负责人 | 当前 `POSES['seated-v1'].joints[0].members.connectors = []`（髋榫在不动的胯件上，正确）。将来给臂/手登记 label 前缀时，`snapPart` 的探针 pose 透传已就位 |
| 60239 L-03 四轮接地 | 模型侧 | 前轮比后轮高 1.00 片（本文件 §4.3）。是否修由模型负责人决定；本轮**只提供度量工具，不改坐标** |

---

## 6. 复跑清单（本轮实际跑过的）

```bash
node --check src/core/builder.js src/core/core.js src/core/vehicle-contact.js
node --test test/assembly-interface-pose.test.mjs          # 14/14 pass
node --test test/builder.test.mjs test/core.test.mjs test/physics-audit.test.mjs \
           test/minifig-audit-semantics.test.mjs test/contact-solver.test.mjs \
           test/rest-support.test.mjs test/minifig-pose.test.mjs test/mechanism.test.mjs \
           test/plan.test.mjs test/ext-connectors.test.mjs test/t2-gaps.test.mjs \
           test/underside-recess.test.mjs test/harness-boost.test.mjs          # 221/221 pass
node --test test/engine-c3-en05-connections.test.mjs test/engine-c3-as06-snot.test.mjs \
           test/engine-connection-guards.test.mjs test/p17a-chassis.test.mjs \
           test/p17b-subassemblies.test.mjs test/p17c-superstructure.test.mjs  # 36/36 pass
node --test test/60239-manual-fidelity.test.mjs test/assembly-booklet.test.mjs  # 25/25 pass
node --test test/assets-assembly.test.mjs                                      # 49/49 pass
node --test test/door-interface-validate.test.mjs test/door-interface-report.test.mjs \
           test/observations.test.mjs test/photo-revise.test.mjs               # 77/77 pass
```

合计 14 + 221 + 36 + 25 + 49 + 77 = **422 条断言全过，0 失败**。
**未跑**（按任务书要求留给主脚本统一执行）：完整 60239 生成器、完整重建、render、导出、全量 `node --test`。
