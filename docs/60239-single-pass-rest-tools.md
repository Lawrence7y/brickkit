# 60239 单趟重建：接触求解与完整组件坐姿工具（交付 / API / 序列化 / 集成）

> 性质：**底层工具重建 + 定向反例验证**。本交付只改我负责的 5 个文件与 2 个自有配套文件，
> **不**改 `src/core/builder.js` / `src/core/core.js`（另一负责人）、**不**改 `examples/60239.brick.json`、
> 不改目录/资产锁、不跑完整 60239 生成器、不跑 render / diff / export。
> 本文所有数值断言都有本会话实跑命令可复核（§7）。未跑到的检查明确写「未运行」。

---

## 0. 结论先行

| 项 | 状态 | 证据 |
|---|---|---|
| `src/core/contact-solver.js` 修复三处求解漏洞 | ✅ | §1、`test/contact-solver-assembly.test.mjs` CA-01/02/02b/03 |
| 接触面改为共享 `computeContact()` 逐盒真实面交集 | ✅ | §1.1，CA-01、`rest-support.js:104-190` |
| 完整组件（坐姿腿+躯干+头+帽）候选求解 | ✅ | CA-04/05/07，`tools/60239-contact-candidates.mjs` |
| 组件链逐 rot 扣合审计 | ✅ | CA-04；本会话实测修正前 rot=90/270 会断链 |
| 姿态「不许站姿平移冒充屈腿」守卫 | ✅ | CA-06 |
| 关闭车顶必须参与（不许拿掉车顶求解） | ✅ | CA-08 |
| 质量未知 ⇒ 不直接 stable；提供有界稳定证明 | ✅ | CA-09/10/11、§4 |
| 接触只进 `supportAdj`，不伪造 adj/rigid | ✅（既有边界未动） | CA-12、`rest-support.js` 头注释 §2 |
| 序列化 `restSupports` 数据 | ✅ | `toRestSupportDeclaration` / `serializeRestSupportPlan`，CA-07/12 |
| `src/core/part-pose.js` 加固 | ✅ | §5，originPlates 缺失由静默 NaN 改为抛错 |
| `src/ldraw/part-pose.mjs` | ✅ 未改（复核通过） | §5.3 |
| **60239 人仔坐进驾驶舱** | ❌ **仍为阻塞，不凑绿** | §6（关车顶下 0 候选，如实报告） |

---

## 1. 修复的三处求解漏洞（本轮的核心理由）

### 1.1 ① 联合外框假接触

**修复前** `contact-solver.js` 用整件所有盒的 **union 外框** 判面接触：

```js
const u = union(boxes);                                  // 全部盒的外框
if (Math.abs(u.y0 - be.top) > faceTol) bump('no-face-contact');
const ox0 = Math.max(px0, u.x0), ox1 = Math.min(px1, u.x1);   // 外框 ∩ patch
```

对阶梯件（`93606` 六段台阶，`catalog/parts.json` 六盒）`union.y0` 只是**最低一级**的底面。
若承重面压在另一级下方，外框仍然「贴住」并给出非退化 patch —— 那是空中的假接触。

**最小反例（本会话实测）**：`93606` at `[0,0,0]`，光板 `4162` at `[0,-1,0]`（顶面 y=0，z[0,1]）

| 判据 | 结果 |
|---|---|
| 旧 union（对**被搁置件**取 union） | `ok=true`、假 patch `[0,2,0,1]` |
| 新 `computeContact(slope, tile)` | `ok=false`、`reason='not-adjacent'`、`bestGap=1` |
| 台阶是否有 `y1==0` 的盒 | **没有**（最低一级 y1=1） |

**修复后**：接触面一律走 `rest-support.js` 的 `computeContact()`（**同一实现**，两处共用，杜绝两套口径）。
附带新增 `multiPlane` / `planeYs` / `planes[]`：同一 pose 若同时贴住两个不同高度（刚体不可能），
`computeContact` 如实列出全部平面，求解器据此拒绝候选（CA-02、CA-13）。

> `computeContact` 现在导出 `CONTACT_FACE_TOL` / `CONTACT_PATCH_EPS` / `CONTACT_MATCH_TOL`，
> 求解器用同一组容差 —— 否则「求解器认为贴住、validate 认为没贴住」会变成两个标准。

### 1.2 ② 跳过承重件自身碰撞

**修复前**：

```js
for (const ob of obstacles) {
  if (ob.id === be.id) continue;   // 承重件：只面接触，已由 ③④ 保证
  ...
}
```

注释里的理由（「只面接触，已由外框判据保证」）本身就被 ① 推翻了：它只检查**外框底面**，
不检查被搁置件的**其它盒**是否会插进承重件的**另一个盒**（L 形转角、多盒壳体、带竖壁的座舱）。

**最小反例（本会话实测）**：`22889` 倒斜壳（三盒：底板 `y[0,1] z[0,6]` + 两片竖壁 `y[1,3] z[0,1] / z[5,6]`）
做承重件，`3068b`（2×2 光面砖）放在底板顶面：

| 位置 | 与「底板块」单独比 | 与「整件三盒」比 |
|---|---|---|
| z=0 | 无碰撞（**漏检**） | 与 z[0,1] 竖壁正体积相交 |
| z=2 | 无碰撞 | 无碰撞（真正的合法位） |

**修复后**：承重件的盒与障碍一起进碰撞表（`collisionMap`），候选带 `bearerCollisionChecked: true`。
并且**即使调用方忘了把承重件放进 `obstacles`**，求解器也会把它自己的多盒加进碰撞表（CA-02b 反向断言）。
面接触不会被误判成穿模：`boxesHit` 的 y 容差 0.10 片 > `FACE_TOL` 0.05 片。

### 1.3 ③ 遗漏邻件凸点侵入

**修复前**：`studIntrusionFindings` 只喂两项：

```js
entries: [{ id:'BEARING', ... }, { id:'REST_PART', ... }]
```

承重件之外的**邻件**（车身件、车顶、侧围）顶凸点扎进被搁置件，完全查不到。

**最小反例（本会话实测）**：光板 `4162`（承重，顶 y=1）+ 邻件 `3020` at `[4,0,0]`（顶凸点 y=1），
被搁置件 `3068b` at `[3.5,1,0]`（半格错位）：

| 判据 | 结果 |
|---|---|
| 旧口径（只喂 BEARING + REST_PART） | `0` 条侵入 |
| 新口径（带邻件） | `1` 条：`nb` 的凸点 `[4.5,1,0.5]` 被吞，沿轴压入 `0.45` 片 |

**修复后**：候选附近的**全部**障碍件（`planGap ≤ 0.6` 格、带 `conn`）与**组件的每一个成员**一起进判据，
双向都查。候选上带 `config.studCoverage`：

```
{ neighboursTotal, neighboursWithConnectors, neighboursMissingConnectors,
  entries, withConnectors, skipped, defsProvided, evaluated }
```

`neighboursMissingConnectors > 0` 表示有邻件的凸点判不了（调用方没给 `conn`）——**如实暴露，不静默跳过**。
`defsProvided` 同样是集成前置：组件成员必须带 `def`，否则组件内部本来扣合的一对
（头顶凸点 ↔ 帽底孔）会被当成「未扣合的侵入」误报（本会话实测过这个误报）。

---

## 2. 组件模式（完整人仔链）

### 2.1 组件声明

```js
const COMPONENT = {
  id: 'minifig-seated-chain',
  members: [
    { key: 'p161', part: '73200', pose: 'seated-v1', poseRequired: true, offset: [0, 0, 0] },
    { key: 'p162', part: '76382', offset: [0, 6, 0] },
    { key: 'p163', part: '3626b', offset: [1, 12, 1] },
    { key: 'p164', part: '11303', offset: [1, 15, 1] },
  ],
  links: [['p161','p162'], ['p162','p163'], ['p163','p164']],   // 省略则按成员顺序串链
};
```

- `offset` 是**组件本地偏移**（格/格/片），由 solver 按候选 `rot` 做刚体旋转。
  数值来自真实 snap 链（`test/p16c-cabin-minifig.test.mjs` ⑾ 的 `snapPart` 结果：+6 / +(1,12,1) / +(1,15,1)）。
- `poseRequired: true` 的成员必须真的带 pose，否则整组件致命（见 §3）。

### 2.2 刚体旋转的正确口径（本会话修掉的一处真 bug）

**不能直接把成员 `at`（min-corner）当点旋转**：90°/270° 下 min-corner 会映射成 max-corner。
实测症状：人仔链在 `rot=0/180` 扣合，`rot=90/270` **断链**（`torso↔head`、`head↔cap` 断开）。

正确换算（`contact-solver.js` 内 `memberAt` 的推导，逐项可复核）：

```
partBoxes 世界盒 = at + L(rot)          // L(rot) 是 at=0 时的本地盒集
整体绕组件原点刚体旋转 R：
  R(at + L(0)) = R(at) + R(L(0))
而 L(rot) = R(L(0)) + t
用盒足迹中心 c(rot) 表达：
  at_R + c(rot) = R(at_0 + c(0))     ⇒   at_R = R(at_0 + c(0)) − c(rot)
```

修复后 4 个 rot 全部扣合（CA-04），且 `rot=90` 的组件 footprint 与 `rot=0` 严格互换 x/z 跨度：

| rot | footprint x | footprint z | chainTopOffset |
|---|---|---|---|
| 0 | `[-0.06, 3.06]` | `[0, 3.38]` | 17.34 |
| 90 | `[0, 3.38]` | `[-3.06, 0.06]` | 17.34 |
| 180 | `[-3.06, 0.06]` | `[-3.38, 0]` | 17.34 |
| 270 | `[-3.38, 0]` | `[-0.06, 3.06]` | 17.34 |

### 2.3 链扣合审计（`auditComponentChain`）

逐 `rot` 用引擎 `partsConnected()` 复核每条 `links`：

```js
const audit = auditComponentChain({ probe, rot, atY, links: probe.links, partsConnected });
// → { connected, links:[{a,b,connected,faceGap}], broken:['torso↔head', ...] }
```

`solveRestContacts` 在有 `links` 且注入 `partsConnected` 时**自动逐 rot 调用**；
断开即 `rejected['chain-broken@rotN']` + `config.chainBroken[rot]`，该 rot 整体不出候选。
**只在 rot=0 校一次就沿用四向结论 = 未察觉的假连接**，这条是本轮新增的硬门。

### 2.4 chainTopOffset 由实际盒反解

`probe.topOffsetAt(at, rot)` = `max(组件盒 y1) − at.y`，实测 **17.34 片**（`73200 座姿 + 76382 + 3626b + 11303`），
四向一致。调用方不再需要手填 `17.34` 常数（旧 `tools/60239-contact-candidates.mjs` 是硬编码的）。
`clearance.chainTopOffset` 若仍被传入，只能**放大**净高要求（取 `max`），不能覆盖真实几何。

---

## 3. 姿态守卫：不许站姿平移冒充屈腿

三种致命情形（CA-06）：

| `config.fatal.reason` | 触发条件 | 消息要点 |
|---|---|---|
| `standing-pose` | `poseRequired: true` 但成员没写 pose（或写成站姿） | 「站姿平移不能冒充屈腿」 |
| `pose-not-applied` | 声明了 pose，但注入的 `boxesFor` 返回的盒与站姿**逐盒相同** | 「网格坐了、盒还站着」 |
| `bad-pose` | pose 未在 `part-pose.js` 注册 / 用错零件 / 未知 pose | 带 `part-pose.js` 的原始报错 |

正例对照（`poseEvidence.hips`）：

```
{ pose:'seated-v1', applicable:true, moved:true, maxShift:2.375 }
```

`maxShift` 是逐盒角点最大位移（仅诊断幅度）。判定只看 `moved`（盒签名是否变化），
不看幅度 —— 幅度阈值会变成新的伪造入口。

---

## 4. 稳定判据：质量未知不得直接 stable

### 4.1 原有语义（未放松）

`applyRestSupports` 的原口径保留：体积加权质心 vs 支撑多边形（接触 patch 的 2D 凸包），
`proxyReliable=false`（人仔 / 薄壳）一律 `uncertain`，**不当支撑边、`floating` 保留**。

### 4.2 新增：质量无关的**有界稳定证明**

本轮新增 `footprintContainment(boxes, hull)`：

> 静止刚体的质心水平投影必须落在支撑多边形内；而质心必然落在「实体材料的水平投影」之内
> （质量只会分布在实际材料上）。因此 **footprint ⊆ supportHull ⇒ 无论质量如何分布，
> 质心都在支撑多边形内 ⇒ 不会倾覆**。

这是纯几何**上界证明**：不读任何质量/密度字段、不假设均匀密度、不编造质量。
凸包与每个盒都是凸集，只查盒的 4 个角点即可判定完全包含（凸函数极值在顶点）。

判据优先级（`rest-support.js` 稳定性段）：

| 顺序 | 条件 | `stability` | `stabilityBasis` |
|---|---|---|---|
| 1 | `footprint ⊆ hull`（且 hull ≥ 3 点） | **stable** | `footprint-contained` |
| 2 | 质心越界 > `RESOLUTION` 且代理不可靠且 ≤ `UNCERTAIN_ABOVE` | uncertain | `proxy-unreliable-and-near-edge` |
| 3 | 质心越界 > `RESOLUTION` | unstable | `com-outside-hull` |
| 4 | 质心在凸包外但越界 ≤ `RESOLUTION` | uncertain | `com-on-edge` |
| 5 | 代理不可靠（且足迹未被包住） | uncertain | `proxy-unreliable` |
| 6 | 质心内部裕度 ≤ `RESOLUTION` | uncertain | `com-on-edge` |
| 7 | 其余 | stable | `volume-proxy` |

`info` / `errors` 上新增可复核字段：

```
stabilityBasis, footprintContained, footprintOutside（格，0=完全落在支撑多边形内）,
footprintWorstPoint, massAssumed: false,
multiPlane, planeYs, contactPlanes[{planeY, area, patch}]
```

### 4.3 实测对照（同一坐姿人仔下肢，承重面宽度不同）

| 承重面 | 结果 | basis | footprintOutside | stats |
|---|---|---|---|---|
| `69729` 6×2 光面砖 | `rest-support`, provenStable | `footprint-contained` | 0 | `restSupports=1` |
| `87079` 4×2 光面砖 | `rest-support`, provenStable | `footprint-contained` | 0 | `restSupports=1` |
| `3070b` 1×1 光面砖 | `rest-support-uncertain`, floating 保留 | `proxy-unreliable-and-near-edge` | 1.472 | `restSupportsUncertain=1` |
| `4162` 8×1 光板 | `rest-support-uncertain` | `proxy-unreliable` | 1 | `restSupportsUncertain=1` |

即：**宽支撑面能给出质量无关的稳定证明，窄支撑面仍然诚实地判 uncertain**。
不是「人仔一律 uncertain」也不再是「碰一下就 stable」。

---

## 5. `part-pose.js` / `part-pose.mjs`

### 5.1 修掉的一处静默假阴性

`catalogPlateBoxToLdu` / `lduBoxToCatalogPlateBox` 在 `originPlates = undefined` 时，
`top = NaN` → 经 `r12` 静默归 `0`，把整个盒压成**零高度退化盒**（与 `core.js` 里 bracket 缺 `vH`
的 P0-b 守卫同一种假阴性来源）。实测（修复前）：

```
posePartBoxes(..., 'seated-v1', '73200', undefined)
→ [[-0.98,0.98,0,0,-0.6,-0.6], ...]     // y 区间塌成 0，z 被 0-偏移拉歪
```

**修复**：新增 `requireOriginPlates()`，非有限数直接抛中文错；`posePartBoxes` 也在施加关节前
显式 `requireOriginPlates`（站姿恒等路径不受影响，仍零依赖）。

### 5.2 站姿恒等与姿态隔离（未变）

- `poseMeshMatrix(undefined, ...)` / `normalizePose` 的站姿别名 → 单位阵 / `stand-v1`，逐字节不变；
- `poseGeometryKey` 站姿仍是 `part|color`（旧缓存键），非站姿 `part|color|pose=<id>`；
- 坐姿盒与站姿盒的差异实测 `maxShift = 2.375` 片（不是平移）。

### 5.3 `src/ldraw/part-pose.mjs`（本轮未改，复核通过）

```
verifyInputHashes() → { ok: true, mismatches: [] }
buildPoseDatText('seated-v1') 与 src/ldraw/pose-assets/73200-seated-v1.dat 逐字一致
```

派生件仍只重排 `3815c01.dat` 的三条 type-1 行（`3815` 单位阵 + `3816/3817` 的 `R_x(-90)`），
不新增官方件号、不回写官方目录。

---

## 6. 60239 现状：坐进驾驶舱**仍为阻塞**（不凑绿）

`node tools/60239-contact-candidates.mjs --plan`（**关闭车顶**，全车 87 障碍 / 23 承重面）：

```
chainTopOffset: 17.34       poseEvidence.p161: { applicable:true, moved:true, maxShift:2.375 }
fatal: null                 chainBroken: null
candidateCount: 0
rejectedReasons: { penetration:p001:58, penetration:p007:52, penetration:p008:161,
                   penetration:p011:30, penetration:p012:19, penetration:p094:25,
                   penetration:p095:1, ... no-face-contact:222, not-adjacent:460 }
```

即：**在真实关闭车顶的几何上，整条坐姿人仔链没有任何一个「面接触 + 零穿模 + 零凸点侵入 + 车顶净高够」的位置。**
`--without-roof` 诊断模式会给出 1 个候选（`bearing=p016, at=[7.88,4.125,1.06], rot=270`，
contact margin 仅 **0.07 格**），但该候选：

1. 在**拿掉车顶**的几何上得出 —— 按本轮新增的 `missing-roof` 硬门，**结论不可用于落地**；
2. `contact margin 0.07` 远低于 `serializeRestSupportPlan` 的默认阈值 `minContact=0.25`；
3. `chainTop=21.465` 远高于车顶 p095 的盒顶 12.5 —— 会整车顶穿出去。

因此本交付**不**宣称「人仔已坐进驾驶舱」，也不给模型写 `restSupports`。
这与 `docs/60239-fidelity-integration.md` §3 的既有结论一致（那条记录的是「质量代理 uncertain」，
本轮补上更根本的一条：**几何上也没有可行位**）。

---

## 7. 纯函数 API（供 builder / 生成器接线）

`src/core/contact-solver.js` 导出：

```js
import {
  solveRestContacts, buildComponentProbe, auditComponentChain,
  toRestSupportDeclaration, serializeRestSupportPlan, rotateXZLocal,
} from './src/core/contact-solver.js';
```

### 7.1 `solveRestContacts(p)`

| 参数 | 说明 |
|---|---|
| `component` / `boxesFor` / `connectorsFor` / `defFor` / `partsConnected` | **组件模式**（推荐）。`defFor` 与 `partsConnected` 是组件内部扣合判定的必需注入 |
| `partBoxesAt` / `connectorsAt` / `partDef` | **单件模式**（向后兼容，旧调用不变） |
| `bearings` | `[{ id, top, boxes, def?, conn? }]`。`top` 必须是 `boxes` 里某个盒的 `y1`，否则 `bearing-top-not-a-face` |
| `obstacles` | `[{ id, boxes, def?, conn? }]`。承重件**自动并入**，不进也行 |
| `containment` | `{ x:[min,max], z:[min,max] }`（**必填**，缺失抛错，不接受无边界枚举） |
| `clearance` | `{ roofIds?:string[], solidCeiling?:number, chainTopOffset?:number }`。`roofIds` 缺件即 `missing-roof` 致命 |
| `studIntrusionFindings` | 引擎原语 |
| `opts` | `{ rots?, step?, faceTol?, neighborGap? }` |

返回 `{ candidates, rejected, config }`。候选字段：

```
bearing, at, rot, planeY, localBottom, patch, patches,
footprint{x,z}, margins{contact, containmentX, containmentZ, roof, faceY},
faceContact, clutch:false, rigid:false, massProxyReliable:null,
contactMember, memberContact{planeY,patch}, serializable, serializationBlockers[],
chainTop, chainTopOffset, roofClearance, bearerCollisionChecked
```

`config` 关键字段：`mode`、`poseEvidence`、`poseFatal`/`fatal`、`chainAudit`、`chainBroken`、
`studCoverage`、`contactImpl`、`msg`。

`rejected` 的键就是拒绝原因：`no-face-contact` / `multi-plane-contact` / `not-adjacent` /
`outside-containment` / `wrong-direction` / `solid-ceiling` / `penetration:<id>` / `stud-intrusion` /
`missing-roof` / `chain-broken@rotN` / `bearing-top-not-a-face` / `standing-pose` / `pose-not-applied` / `bad-pose`。

### 7.2 序列化

```js
// 单条：必须 serializable（接触面属于单一承重成员，且该成员单独复核过）
const decl = toRestSupportDeclaration(candidate, { id: 'seat-p161-on-p008' });
// → { id?, part, on, face:'+y', contact:{ planeY, patch:[x0,x1,z0,z1] } }
//   （上面 id 里的 on=p008 只是命名示例；实际 on 取自 candidate.bearing）

// 批量：每个 (承重成员, 承重件) 只保留 contact margin 最大的一处；按 minContact 过滤
const plan = serializeRestSupportPlan(result.candidates, { idPrefix: 'seat', minContact: 0.25 });
// → { restSupports: [...], stats:{ candidates, groups, emitted, minContact } }
```

`contact` 用 `candidate.memberContact`（**该承重成员单独**跑 `computeContact` 的结果），
因此写回模型后不会被 `rest-support-contact-forged` 推翻（CA-12 端到端验证）。
不可序列化的候选（多成员同时接触 / 接触面不属于任何成员）→ `toRestSupportDeclaration` **抛错**，
绝不写出一个假声明。

**`restSupports` 序列化数据的完整形状**（可直接落 `model.restSupports`）：

```jsonc
{
  "id": "seat-hips-on-p008",          // 可选，非空字符串、不可重复
  "part": "hips",                     // 被搁置件（= candidate.contactMember）
  "on": "p008",                       // 承重件（= candidate.bearing）
  "face": "+y",                       // 最小版本只支持 +y
  "contact": {                        // 与 validate 的 computeContact 同输入同实现
    "planeY": 4.5,
    "patch": [5.98, 7.83, 1.08, 1.15]
  }
}
```

### 7.3 `buildComponentProbe(component, { boxesFor, connectorsFor, defFor })`

纯函数，返回 `{ members, links, boxesAt, connectorsAt, byMemberAt, poseEvidence, poseFatal, defs, topOffsetAt }`。
可在**不求解**的情况下单独用于：姿态证据检查、链扣合审计、`chainTopOffset` 反解。

`src/core/rest-support.js` 导出：

```js
computeContact(onBoxes, partBoxes)
// → { ok, reason, planeY, patch, hull, patches, planes[{planeY,patches,hull,area,patch}],
//     multiPlane, planeYs, bestGap }
//   reason: 'empty-boxes' | 'not-adjacent' | 'no-face-contact'

footprintContainment(boxes, hull)
// → { inside, maxOutside, minClearance, point, reason? }

applyRestSupports({ declarations, boxOf, defOf, partOf, connMap, adj,
                    isBearerGrounded, boxesCollide, studIntrusionFindings })
// → { errors, warnings, info, edges, stats, declared }   语义未变，只增可复核字段

CONTACT_FACE_TOL / CONTACT_PATCH_EPS / CONTACT_MATCH_TOL   // 共享容差常量
```

---

## 8. 集成步骤（**给另一位负责人，本交付不改 `builder.js` / `core.js`**）

### 8.1 `src/core/core.js`（本轮**未改**，注入点已存在）

`core.js:3732` 的 `applyRestSupports({...})` 调用**逐字段签名未变**，所以本轮改动对它向后兼容：
`computeContact` 返回值仍含 `ok/planeY/patch/hull`，新增字段只被 `base` 透出到 `info`。
唯一**行为变化**是稳定性判定优先级：新增 `footprint-contained` 有界证明，
原本走 `uncertain` 的「宽支撑 + 人仔」组合现在可能变 `stable`（`restSupports` 计数 +1、`floating` 消失）。
这条变化**对既有测试是安全的**（本会话 `test/rest-support.test.mjs` 25/25 仍全绿，
`RS-20` 的窄支撑 uncertain 未放松），但落地阶段必须重跑 `test/core.test.mjs` 的 `deepEqual` 断言。

### 8.2 `src/core/builder.js`（另一位负责人）

建议接线（纯函数，无副作用）：

```js
import { solveRestContacts, serializeRestSupportPlan } from './contact-solver.js';
import { partBoxes, partConnectors, partsConnected, studIntrusionFindings } from './core.js';

export function planRestSupport({ component, bearings, obstacles, containment, clearance, defFor, opts }) {
  return solveRestContacts({
    component,
    boxesFor: (part, pose, at, rot) => partBoxes({ id: '__probe', part, at, rot, pose }, defFor(part)),
    connectorsFor: (part, pose, at, rot) => partConnectors({ id: '__probe', part, at, rot, pose }, defFor(part)),
    defFor, partsConnected, studIntrusionFindings,
    bearings, obstacles, containment, clearance, opts,
  });
}

// 只把可序列化的候选写进 model.restSupports，绝不写 adj / rigidAdj / allowCollision
const plan = serializeRestSupportPlan(result.candidates, { minContact: 0.25 });
```

**硬约束**（已在模块内实现，接线时不要绕过）：

1. 求解失败 / 0 候选时**不要**编造 `contact` 坐标 —— `applyRestSupports` 会用 `computeContact` 推翻；
2. 组件成员必须给 `defFor`（否则组件内部扣合对会被误报 `stud-intrusion`）；
3. `poseRequired` 必须真的配 `boxesFor`（否则 `pose-not-applied`）；
4. `containment` 必须给（否则抛错）；
5. 关闭车顶必须在 `obstacles` 里且列进 `clearance.roofIds`。

### 8.3 生成器（`scripts/modules/60239-*.mjs`，另一位负责人）

`tools/60239-contact-candidates.mjs --plan` 已经是可跑的参考实现：
它把**完整人仔链**（p161..p164，与 `scripts/modules/60239-superstructure.mjs` 同件号）作为组件，
承重面取真实盒顶面、障碍取全车（含 `p095/p096` 车顶），并以 `--without-roof` 诊断模式作对照。
本会话结论：**默认（关车顶）0 候选**，故生成器**不应**写 `restSupports`。

---

## 9. 本会话实跑命令与结果（逐条可复核）

| 命令 | 结果 |
|---|---|
| `node --check src/core/contact-solver.js` | OK |
| `node --check src/core/rest-support.js` | OK |
| `node --check src/core/part-pose.js` | OK |
| `node --test test/contact-solver-assembly.test.mjs` | **16 tests, 16 pass, 0 fail** |
| `node --test test/contact-solver.test.mjs test/rest-support.test.mjs test/minifig-pose.test.mjs test/contact-solver-assembly.test.mjs` | **64 tests, 64 pass, 0 fail** |
| `node --test test/core.test.mjs` | 13 pass |
| `node --test test/p16c-cabin-minifig.test.mjs test/minifig-audit-semantics.test.mjs` | 26 pass |
| `node --test test/physics-audit.test.mjs test/viewer-xray.test.mjs test/illegal-links.test.mjs` | 37 pass |
| `node --test test/p18-60239-full.test.mjs` | 5 pass |
| `node tools/60239-contact-candidates.mjs --plan` | `candidateCount: 0`、`fatal: null`、`chainBroken: null`、`chainTopOffset: 17.34`、`rejected` 见 §6 |
| `node tools/60239-contact-candidates.mjs --without-roof` | `candidateCount: 1`（诊断，**不可用于落地**） |
| `verifyInputHashes()`（`src/ldraw/part-pose.mjs`） | `{ ok: true, mismatches: [] }` |
| `buildPoseDatText('seated-v1')` vs `src/ldraw/pose-assets/73200-seated-v1.dat` | 逐行一致 |

**未运行**（按任务约束只做组件最小反例）：

- 全量 `node --test`（由后续主脚本统一执行）；
- `node cli/brickkit.mjs validate examples/60239.brick.json --seam-audit --motion-audit --pretty`（完整模型校验）；
- 任何 `render` / `diff` / `viewer` / `booklet` / `export-ldraw`；
- `node build.mjs`；
- 完整 60239 生成器 `node scripts/gen-60239.mjs`；
- `node cli/brickkit.mjs catalog-verify`。

---

## 10. 文件归属（本交付实际改动）

| 文件 | 改动 |
|---|---|
| `src/core/contact-solver.js` | **重写**：共享 `computeContact` 真实面交集、承重件自身碰撞、邻件凸点侵入、组件模式（刚体旋转 + 链审计 + 姿态守卫 + 车顶硬门）、`toRestSupportDeclaration` / `serializeRestSupportPlan` / `buildComponentProbe` / `auditComponentChain` / `rotateXZLocal` |
| `src/core/rest-support.js` | `computeContact` 增加逐平面聚合（`planes`/`multiPlane`/`planeYs`，主承重面 = 面积最大层）、导出共享容差常量；新增 `footprintContainment`（质量无关有界稳定证明）；稳定性判定接入有界证明并透出 `stabilityBasis`/`footprintContained`/`footprintOutside`/`massAssumed:false`；`computeContact` 的多平面信息透出到 info/errors |
| `src/core/part-pose.js` | `catalogPlateBoxToLdu` / `lduBoxToCatalogPlateBox` / `posePartBoxes` 增加 `requireOriginPlates` 守卫（缺 `ldrawOrigin[1]` 由静默 NaN 改为抛错） |
| `src/ldraw/part-pose.mjs` | **未改**（复核 `verifyInputHashes` 与派生 .dat 一致性） |
| `test/contact-solver-assembly.test.mjs` | **新增**：16 条组件最小反例（CA-00..CA-14） |
| `tools/60239-contact-candidates.mjs` | 重写到组件 API（原文件硬编码 `chainTopOffset=17.34`、手工旋转 offset、无链审计 / 车顶硬门） |
| 本文 | 交付报告 + API + 集成步骤 |

**未改**：`src/core/builder.js`、`src/core/core.js`、`examples/*`、`catalog/*`、`src/viewer/*`、
`src/ldraw/loader.mjs`、`src/ldraw/pose-assets/*`、任何既有测试文件、`dist/*`。

---

## 11. 已知局限（不冒充可用）

1. **60239 坐进驾驶舱仍阻塞**（§6）：关车顶下 0 候选，且连 `--without-roof` 的唯一候选也顶穿车顶。
2. **组件链的扣合判据依赖注入**：不给 `defFor` / `partsConnected` 时，`auditComponentChain` 会跳过
   （`config.chainBroken` 不出），组件内部扣合对也可能被 `studIntrusionFindings` 误报。
   本轮选择「如实暴露前置」而不是「模块内猜目录」。
3. **`multiPlane` 在 `applyRestSupports` 侧不判死**：仍按面积最大的主承重面处理（保持既有语义），
   只把 `multiPlane`/`planeYs`/`contactPlanes` 透出供复核。是否要在 `validate` 侧升级成 error
   属于 `rest-support.js` 的语义决定，本轮保守未改（避免打破 `test/rest-support.test.mjs` 既有断言）。
4. **有界稳定证明是充分条件，不是必要条件**：证明不成立不代表实物会倒（体积代理仍可能给出 stable）。
   反过来，证明成立就一定不会倾覆（这一点是严格的）。
5. **`neighborGap = 0.6` 格**是凸点侵入的预筛半径（凸点半径 0.28 格 + 余量）。
   更远的邻件不参与判定 —— 但 `boxesHit` 的零穿模检查仍覆盖全部障碍。
6. **`opts.step` 的粒度决定候选密度**：0.5 格步长会漏掉 0.25 格级的微调位；本轮未改默认值。
7. **未做质量/密度数据接入**：本轮所有 stability 结论都只用几何，`massAssumed` 恒为 `false`。
   若要引入真实质量，必须另建证据链，不能改本模块的阈值来「凑出 stable」。
