# 重力搁置 `restSupports` 最小可信实现 —— 交付 / API / 集成建议

> 对应设计：`docs/60239-seated-minifig-plan.md`（**只读方案**）。本交付只落地其中「重力搁置」校验语义，
> **不照抄**其 §3.1「只向 `supportAdj` 加一条无向 `(part,on)` 边、只查 id 存在」的漏洞。
> 本交付**不**把 60239 人仔改成坐姿、不改 `partBoxes` / 连接器 / 物理审计阈值 / 目录 / 任何模型 / 既有断言。
> 全部中文精简报告，证据来自本会话实读与实跑命令。

---

## 0. 结论先行

| 项 | 状态 |
|---|---|
| `src/core/rest-support.js`（独立纯函数） | ✅ 新增 |
| `src/core/core.js` 注入（支撑相关函数、只进 `supportAdj`） | ✅ 新增（其余一行未改） |
| `test/rest-support.test.mjs` 定向测试 | ✅ 新增，25/25 过 |
| `docs/数据格式.md` §2.6 字段表 + §3 码表 | ✅ 新增 |
| 未声明时既有行为逐字节不变 | ✅ 四个黄金模型 `validate` 输出 `JSON.stringify` 完全相同；回归 76/76 + 52/53（唯一失败为既有 `P18 ⑶`） |
| 危险悬臂负例仍检出 | ✅ `RS-03` 灯笼 fixture 附加无关声明后 `cantilever-single-stud` 计数不变；`core/physics-audit/viewer-xray/…` 全绿 |
| 60239 保持站立、不宣称可用坐姿 | ✅ 只登记语义，`examples/60239.brick.json` 未改，基线 `ok:true, 0E/0W, cc=4` |

---

## 1. 文件归属（本交付实际改动）

| 文件 | 改动 |
|---|---|
| `src/core/rest-support.js` | **新增**。`computeContact`（从真实盒顶底求接触面与非退化 patch）、`applyRestSupports`（全部硬前置 + 稳定性 + 环检测 + info/stats/edges）、局部凸包/重心实现。不 import core.js，纯函数、被注入依赖。 |
| `src/core/core.js` | ① 顶部 `import { applyRestSupports }`；② 在 `supportAdj` 构造后、`looseAt` 之前插入 opt-in 段（`if (model.restSupports !== undefined)`）：就地算 `restGround`、注入 `isBearerGrounded`（`baseAdj` + `step≤atStep` 可达，`ground` 的 TDZ 规避）、调用、只把生效边加进 `supportAdj`、透出 errors/info；③ `stats` 末尾在声明时写 4 个计数。**不碰** `adj`/`rigidAdj`/`studPairCount`/`partBoxes`/`partsCollide`/`studIntrusionFindings`/`cantileverFindings`/`gravityToppleFindings`/开关边界。 |
| `test/rest-support.test.mjs` | **新增**。25 条定向正/负例，不改任何既有断言。 |
| `docs/数据格式.md` | 新增 §2.6（字段、语义边界、11 条硬前置、info/stats、错误码、与 `illegalLinks`/`mechanisms` 区别）+ §3 码表两行。 |
| 本文 | 交付报告 + API + 集成建议。 |

**未改**：`partBoxes`、连接器目录、`catalog/*`、`examples/*`、`meta.allowCollision`、物理审计阈值（`0.05`/`0.25` 在 `rest-support.js` 内是局部常量）、`src/viewer/*`、`booklet`、`export-ldraw`、`cli/brickkit.mjs`（`validate` 已全量打印 info/stats，无需新子命令）。

---

## 2. 设计文档「无向边漏洞」的修补对照

`docs/60239-seated-minifig-plan.md:90` 原文：
> 「`restSupports` 只在 `core.js:3489` 之后、`reach()` 之前，向 `supportAdj` 加一条 `(part,on)` 无向边」

漏洞：只查 id 存在 + 手写 `contact` 前置，无方向、无步骤、无承重方接地、无稳定性；「A 托 B、B 托 A」悬空环能互相洗白；「碰一下」即判可用。

本实现的修补：

| 漏洞面 | 本实现 |
|---|---|
| 无向边 | 声明是**有向**关系 `part`（被搁置）→ `on`（承重）；方向错误 / 声明写反都被 `no-face-contact` / `wrong-direction` 挡住。 |
| 手写 `contact` 自动生效 | `planeY`/`patch` **一律由 `partBoxes` 实测**，声明的 `contact` 只是待复核证据，不符即 `contact-forged`；不写也能生效、写了不自动生效。 |
| 只查 id | 11 条硬前置：格式 / 非扣合 / face / 零穿透 / 非退化面 / 零凸点侵入 / 方向 / 步骤 / 承重方接地 / 无环 / 稳定性。 |
| 悬空环互洗 | `isBearerGrounded` 在**不含任何 rest 边**的 `baseAdj` 上、`step ≤ part.step` 子图从地面泛洪；rest 边永不当接地证据。再加显式有向环检测。`RS-16`/`RS-17`/`RS-18` 钉死。 |
| 碰一下就判可用 | 承托组件重心 vs 支撑多边形凸包：不可靠代理 / 贴边 → `rest-support-uncertain`（不当边、floating 保留）；明显越界 → `rest-support-unstable` error。 |

---

## 3. 对外 API

### 3.1 模型层（声明式，唯一入口）

`model.restSupports[]`，字段契约见 `docs/数据格式.md` §2.6。不声明时零行为变化。
**当前没有模型声明它**——这是刻意的：坐姿网格 / 承重面证据未定案前不落地。

### 3.2 `validate(model, cat, opts)` 输出

- `errors[]`：新增 13 个 `rest-support-*` error（全可定位，带 `declaration`、`parts`、几何量）。
- `info[]`：
  - `rest-support`（`clutch:false, rigid:false, rest:true, provenStable:true`，带 `planeY`/`patch`/`com`/`supportHull`/`insideClearance`/`componentIds`）——**重力搁置，非扣合非刚性**。
  - `rest-support-uncertain`（`provenStable:false`）——**稳定未证明，只登记接触、不当支撑边、floating 保留**。
- `stats`（仅声明时出现）：`restSupportsDeclared` / `restSupports` / `restSupportsUncertain` / `restSupportsRejected`。均明确为「搁置」计数，与 `adj`/`studPairCount`/悬臂审计完全分离。

### 3.3 独立模块 `src/core/rest-support.js`（可单测 / 可复用）

```js
import { applyRestSupports, computeContact } from './src/core/rest-support.js';

// ① 纯几何：从真实世界多盒求承重接触面
const c = computeContact(onBoxes, partBoxes);
// → { ok, reason, planeY, patch:[x0,x1,z0,z1], hull, patches, bestGap }
//   ok=false 的 reason: 'empty-boxes' | 'not-adjacent' | 'no-face-contact'

// ② 完整校验（引擎已算好的依赖全部注入，不 import core.js）
const out = applyRestSupports({
  declarations: model.restSupports,   // 原样；undefined = 未声明 → declared:false
  boxOf: (id) => boxesMap.get(id) || [],
  defOf: (id) => cat.parts[byId.get(id)?.part],
  partOf: (id) => byId.get(id),
  connMap,                            // id -> {studs, receptors}
  adj,                                // 真实扣合图（只读：非扣合判定 + 承托簇）
  isBearerGrounded: (onId, atStep) => boolean,  // baseAdj、step≤atStep 可达（由 core.js 注入）
  boxesCollide,                       // 引擎零穿模判据
  studIntrusionFindings,              // 引擎凸点侵入判据
});
// → { errors, warnings, info, edges, stats, declared }
//   edges: [{part, on, declaration}] —— 仅「可证明稳定」的，调用方只把它们加进 supportAdj
//   stats: { restSupportsDeclared, restSupports, restSupportsUncertain, restSupportsRejected }
```

`applyRestSupports` 不修改任何传入对象，不产生副作用；`edges` 与 `info`/`stats`/`errors` 一一对应，方便上层决定「只进 `supportAdj`」。

### 3.4 注入点（`src/core/core.js`）

在 `supportAdj = new Map([...adj]...)` 之后、`looseAt` 循环之前：
1. 就地算 `restGround`（与 `reach()` 同口径，规避下方 `ground` 的 TDZ）；
2. `isBearerGrounded(onId, atStep)`：`baseAdj`（= 当前 `supportAdj`，此时**尚未**含任何 rest 边）上、`step ≤ atStep` 从地面泛洪；
3. 调 `applyRestSupports`；
4. 只把 `edges` 加进 `supportAdj`（`add` 双向，供 `reach()` BFS 用；有向语义在模块内已验）；
5. 把 `errors`/`warnings`/`info` 透出，`stats` 末尾合并。

`adj` / `rigidAdj` / `studPairCount` 在注入段之前已定稿，注入段**不引用、不修改**它们。

---

## 4. 集成建议（落地阶段，非本交付）

1. **先证据、后声明**：按设计文档 §3.3 / §6，坐姿腿网格（屈腿 shortcut + 同步 `boxes`/assets/assetLock）、手臂姿态、座舱唯一合法承重面（`on`/`planeY`）都未定案。用 `b.findCandidates` / `partBoxes` 实算，取得「无凸点、零穿模、能承重、坐姿盒放得下」的唯一 `on` 与 planeY 后，再在模型里写 `restSupports`；**不得先写声明再凑几何**。
2. **联系人仔**：`73200`（`receptors=0`）/`76382` 是质量代理不可靠件 → 即便几何全过，落点也走 `rest-support-uncertain`，`floating` 保留、不自动判可用。要让整链 `floating` 消失，须先按官方几何/真实质量**人工复核**并把该件从「不可靠代理」口径里消除（目录侧修正，属独立任务），不能靠调本模块阈值掩盖。
3. **既有断言联动**：`p18` 的 `connectedComponents===4`、`status==='complete'`（`examples/60239.brick.json:44` 现为 `manual-fidelity-in-progress`，本会话回归唯一失败即此既有断言）、`test/60239-manual-fidelity.test.mjs` 的「人仔仍在车体外」——证据充分后统一更新，**不得先改断言凑绿**。
4. **CLI 无需新子命令**：`validate` 已全量打印 info/stats；`--pretty` 下 `rest-support` info 自带完整几何量。viewer / booklet / export-ldraw 不改：`restSupports` 不改变零件位姿/分组，渲染与图纸读数不变。
5. **不扩大 `allowCollision`**：仍 2 组 `KNOWN_CONTACT_PAIRS`；`rest-support-penetration` 与既有 `overlap` 双报，声明不得豁免穿模。
6. **危险悬臂保留**：`cantilever-single-stud` / `step-cantilever` / `gravity-topple` 判据一行不改；rest 边不进 `studPairCount`，这些审计看到的仍是真实拓扑。新增声明不得作为「跳过悬臂审计」的捷径。

---

## 5. 本会话实跑命令清单（逐条，供复核）

| 命令 | 结果 |
|---|---|
| `node --check src/core/rest-support.js && node --check src/core/core.js` | 语法 OK |
| `node --test test/rest-support.test.mjs` | `25 tests, 25 pass, 0 fail` |
| `node --test test/core.test.mjs test/illegal-links.test.mjs test/physics-audit.test.mjs test/viewer-xray.test.mjs test/minifig-audit-semantics.test.mjs test/p16c-cabin-minifig.test.mjs` | `76 tests, 76 pass, 0 fail` |
| `node --test test/engine-connection-guards.test.mjs test/engine-c3-en05-connections.test.mjs test/engine-c3-as05-serialization.test.mjs test/assembly-booklet.test.mjs test/portable-source.test.mjs test/p17c-superstructure.test.mjs test/p18-60239-full.test.mjs test/60239-manual-fidelity.test.mjs` | `53 tests, 52 pass, 1 fail`（唯一失败 `P18 ⑶ status=complete`，`examples/60239.brick.json:44` 为 `manual-fidelity-in-progress`，设计文档 §5/§6 已登记的**既有**冲突，非本方案引入） |
| `node cli/brickkit.mjs validate examples/60239.brick.json --seam-audit --motion-audit --pretty` | `ok:true, errors:[], warnings:[], parts:91, connectedComponents:4, declaredOverlaps:4, gravityOverhangUncertain:1`（与设计文档 §5 基线逐字一致，且**无** `restSupports` 字段） |
| 四黄金模型「带空 `restSupports`」vs「不带键」`JSON.stringify(validate(...))` 对比 | `60239/mecha/cottage` 全 `true`（逐字节一致）；`trex` 文件不存在跳过 |

未运行（按任务约束「单独定向测试」，不扩大规模）：全量 `node --test`、`catalog-verify`、六向 `render`、`diff`（仓库无 60239 实拍照片集，设计文档已登记）。这些是落地阶段 / 全量回归项，本交付只做定向验证。

---

## 6. 已知局限（不冒充可用）

1. **最小版本只支持 `face:"+y"` 重力面**；侧向 / 倒挂承托不在范围（`face-unsupported`）。
2. **稳定性是代理判据**：质量 = 盒体积 × 均匀密度；人仔/薄壳件代理不可靠 → 一律 `uncertain`，不当可用。凸包是接触 patch 的 2D 凸包，不是真实接触应力分布。
3. `rest-support-cycle` 是防御性兜底：在方向 / 步骤 / 接地全部正确的真实重力几何里，互托环本就被 `wrong-direction` / `no-face-contact` / `ungrounded-bearer` 挡住；`RS-18` 用合成盒 + stub 专门验证了这条兜底可触发。
4. 承托组件按 `adj` 扣合连通簇求重心，不含其它 rest 边——刻意保守，避免「多声明互相放大支撑域」。
