# 60239 人仔场景 × 新物理审计 冲突诊断（P17-C⑹ / P18⑴ 交接）

- 日期：2026-11-08；分支：`fix/catalog-verify-hard-errors`（HEAD `1fa64d60`）；node v22.22.2 / win32
- 作者：60239 模型生成工作流（诊断交接任务，**未改动**模型/模块/测试/core/LDraw）
- 裁决来源：主脚本对本文前身的升级裁决——不修模型凑 ≥2 凸点、不改 p17c/p18 零警告断言、不伪造 mechanisms、不加通用 minifig 豁免；本任务以诊断交接收口，core 审计修正归下一阶段独立任务。

---

## 1. 结论摘要（含对旧报告结论的更正）

1. **更正 `docs/catalog-semantics-delivery.md` §7.2② / §7.4 的过早结论**。旧报告把两条 warning 称为「2 条**真实**结构发现」，并建议「p161↔p162 换成 ≥2 颗凸点扣合或锁止副」「微调配重/裁剪」。本文证实：
   - `cantilever-single-stud` 对**任何**按官方场景搭出的站立人仔（腿→上身→头→帽四级链）**必然触发**，是审计「水平跨度 ≥3 格」启发式把「竖直腰部接合的上身件（盒宽 3.1 格）」误判成横向悬臂——不是模型的可修复缺陷；
   - 报告的建议修复在人仔接口上**机械不可行**：73200/76382 的接口只有 minifig peg/socket（见 §4），`core.js:3252-3256` 只把 `top`/`side` 凸点 × `antistud` 计入配对颗数，人仔副**恒为 0**，不存在「换成 ≥2 颗凸点」的任何自由度；
   - `gravity-topple` 的 0.073 格越界 ≈ **0.58 mm**（1 格 = 20 LDU ≈ 8 mm），来自均匀密度盒代理，是否构成真实倾覆风险未经证实（§6）。
2. **穷举证明**：对钉死的四级链做 rot × snap(stud/receptor) 全 legal 变体穷举（512 组合），`512/512` 全部报 `cantilever-single-stud`，零警告组合数为 **0**（§5）。静态图分析与此一致（§4.2）。
3. **模型侧逃生口全部封死**（§4.3）：伪造 mechanisms 属作弊；illegalLinks 每条必发 warning；与车体/路障合并连通块既无接口也破坏 P17-C⑹ 钉死的 4 连通块；官方说明书 page-33 的「人仔坐进驾驶舱」姿态在引擎里是 floating error（支撑图仅连接器边）。
4. **现状**：`test/p17c-superstructure.test.mjs:149`（⑹）与 `test/p18-60239-full.test.mjs:24`（⑴）保持失败，作为**下一阶段（core 审计修正）的明确阻塞**登记；不等于接受红灯交付。两条 warning 的发出方是工作区未提交的 `src/core/core.js`（HEAD 中这两个 code 出现 0 次 / 工作区 2 与 6 次），与旧报告 §7.2② 的归因（同期审计新增）一致。

---

## 2. 现状与文件归属

| 事项 | 状态 |
|---|---|
| 模型产物 `examples/60239.brick.json` | **原样保留**（mtime 2026-11-07 21:20，未改）；生成入口 `scripts/gen-60239.mjs:127`，模块 `scripts/modules/60239-{chassis,subassemblies,superstructure}.mjs` 未改 |
| `test/p17c-superstructure.test.mjs` / `test/p18-60239-full.test.mjs` | 未改（⑸ 钉四级链 snap 链序，⑹ 钉零警告 + 4 连通块，P18⑵ 钉 BOM 91 件精确对账） |
| `src/core/core.js` / `examples/60239.fixed.brick.json` / LDraw 镜像 | 不属本工作流，未动（`60239.fixed` 是 AS-05 冻结基线，归同期改动作者） |
| 本任务新增 | 仅本文档 + `.tmpwork/p17c-probe-*.mjs` 只读探针（scratch，可随时删除，证据已内联进本文 §3/§5） |
| 实测回归（本会话实跑） | `node --test test/p17c-superstructure.test.mjs test/p18-60239-full.test.mjs` → **12 用例 10 过 2 败**（败=P17-C⑹、P18⑴，即本文主题）；三文件批 `node --test test/p17c-superstructure.test.mjs test/p17d-antistud-primitives.test.mjs test/p18-60239-full.test.mjs` → **16 用例 14 过 2 败**（P17-D⑵ 已转绿：`catalog/ldraw/p/stud4f1n.dat` 现已存在，系 LDraw 工作流同步镜像，非本任务所为）；`node --test test/p16a-*.test.mjs test/p16b-*.test.mjs test/p16c-*.test.mjs test/p17a-*.test.mjs test/p17b-*.test.mjs` → **58/58 全绿** |

照片对账口径：60239 是**说明书重建**（36 页官方手册 `out/manual-pages/60239/page-01..36.png`），仓库内无实拍照片集（`examples/` 下无 `60239.photos.json`；`out/60239-photos-selftest.json` 是自渲染对照）。故不适用 AGENTS 的照片接手对账，也**不宣称任何视觉通过**。

---

## 3. 复现命令（全部本会话实跑）

### 3.1 全模型（CLI，seam/motion 双开）

```bash
node cli/brickkit.mjs validate examples/60239.brick.json --seam-audit --motion-audit --pretty
```

结果：`ok: true`、`errors: []`、`warnings` 恰 2 条：

```
cantilever-single-stud: p161↔p162 只靠无锁止转动副（0 颗凸点扣合）相连，而外侧悬臂有 3 件（最长 3.1 格）
  parts: ["p162","p163","p164"]
gravity-topple: 3D 重心水平投影 [x=15.476, z=2.123]（高 y=8.88）超出地基支撑多边形外侧 0.073 格
  parts: ["p161","p162","p163","p164"]
```

### 3.2 最小反例（4 件独立人仔，与车体无关即可复现两条 warning）

```js
// node --input-type=module -e "<下述内容>"（或存为 .mjs 后 node 运行）
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const core = await import(pathToFileURL(path.resolve('src/core/core.js')).href);
const { loadCatalog } = await import(pathToFileURL(path.resolve('scripts/modules/60239-chassis.mjs')).href);
const catalog = await loadCatalog();
const model = { format: 'brickbuild', version: 1, meta: { name: 'minimal-minifig', front: '+x' }, parts: [
  { id: 'p161', part: '73200', color: 272, at: [14, 0, 1], rot: 0, up: '+y', step: 46, accessory: true },
  { id: 'p162', part: '76382', color: 212, at: [14, 6, 1], snap: { on: 'p161', stud: 0, receptor: 0 }, rot: 0, up: '+y', step: 46, accessory: true },
  { id: 'p163', part: '3626b', color: 14, at: [15, 12, 2], snap: { on: 'p162', stud: 0, receptor: 1 }, rot: 0, up: '+y', step: 46, accessory: true },
  { id: 'p164', part: '11303', color: 272, at: [15, 15, 2], snap: { on: 'p163', stud: 0, receptor: 1 }, rot: 0, up: '+y', step: 46, accessory: true },
] };
const r = core.validate(model, catalog, { seamAudit: true, motionAudit: true });
console.log(r.ok, r.errors.length, r.warnings.map(w => w.code));
// 实测输出：true 0 [ 'cantilever-single-stud', 'gravity-topple' ]
```

即：**不需要 60239 整车**，任何「腿→上身→头→帽」站立人仔都触发同两条 warning。这是审计口径与人仔场景的冲突，不是 60239 搭建错误。

---

## 4. 接口事实（下一阶段 core 审计修正的输入）

### 4.1 连接器清单（`catalog/parts.json` + `core.partConnectors` 实测）

| 件 | kind | 尺寸 | 出向连接器（studs） | 入向连接器（receptors） | 与链上邻件的实际配对 |
|---|---|---|---|---|---|
| 73200 人仔下肢 p161 | minifig | 2×1, h6 | 2×minifig peg `[[14.5,6,1.5],[15.5,6,1.5]]` dir +y | **无**（receptors=[]） | peg0↔上身 socket0、peg1↔socket1（两副同时就位） |
| 76382 上身 p162 | minifig | 3×2, h6 | 1×minifig peg（颈柱 `[15.5,12,2.5]`） | 2×minifig socket `[[14.5,6,1.5],[15.5,6,1.5]]` | socket0/1↔腿 peg0/1；颈柱 peg↔头 socket1 |
| 3626b 头 p163 | minifig | 1×1, h3 | 1×`top` 凸点（头顶 `[15.5,15,2.5]`） | 1×antistud + 1×minifig socket（底 `[15.5,12,2.5]`） | socket1↔上身颈柱；**antistud↔上身颈柱不算**（kind 不配）；头顶 top 凸点↔帽 |
| 11303 警帽 p164 | minifig | 2×2, h2 | **无** | 1×antistud + 1×minifig socket（`[15.5,15,2.5]`） | antistud↔头 top 凸点（**唯一 1 处真实凸点扣合**，studPairCount=1）；socket 同时就位 |

关键事实：

1. `core.js:3252-3256` 的配对颗数只数 `kind ∈ {top, side}` 凸点 × `kind === 'antistud'` receptor。minifig peg（kind `'minifig'`）**永不计入**。因此 p161↔p162、p162↔p163 的 studPairCount **恒为 0**，在 `core.js:2383-2390` 恒为「无锁止转动副」候选边——与摆位、rot、snap 选择无关。
2. 腿件**没有任何底面 receptor**（人仔腿在实物上也不插凸点），无法与车体/底座凸点发生任何合法扣合；链外件要与上身/头/帽建立邻接，必须配 minifig socket 或 top 凸点对 minifig socket（`core.js:1596`），而 60239 BOM（91 件，P18⑵ 精确对账钉死）中具备 minifig socket 的只有这 4 件人仔件自身——**不存在第二个连接路径**（`core.js:2396` `A.has(v)` 分支不可达）。
3. 人仔链 4 件的接口全是点对点：链拓扑恒为 `腿—上身—头—帽`（P17-C⑸ 钉死此序）。断开 腿↔上身 后的另一侧恒为 `{上身,头,帽}` ≥2 件，且上身 76382 union 盒水平跨度恒为 **3.12 格**（双臂盒 `x 13.94..17.06`，`partBoxes` 实测）≥ 阈值 3——`core.js:2412` 的两条件 `branch.size < 2 || maxSpan < 3` 均不满足。

### 4.2 为什么「分支接地侧」恒成立（图论口径）

`core.js:2395-2400`：断边后泛洪，接地侧 = 腿（`y0 = 0 = groundY`，`core.js:3487` 取全模型最小 y0）；悬空侧 = {上身, 头, 帽}（y0 = 6/12/15）。两侧接地性必然不同 → `branch = 悬空侧`。唯一例外是把**头+帽改挂到另一条腿 peg、上身单 peg 挂接**的拆装拓扑（图论上可过），但那把人仔拦腰拆散，直接违反 P17-C⑸ 的「腿→上身→头→帽逐级插接」钉死断言，不构成修复。

### 4.3 逃生口逐一封死的实测依据

| 逃生口 | 实测结果 |
|---|---|
| 伪 `mechanisms[]` 豁免（`core.js:2386` mechParts） | 作弊（把非机构件声明成机构以静默审计），裁决禁止，未采用 |
| `illegalLinks`（cavity-friction）表达「人仔坐进驾驶舱」 | `core.js:3313`：每条必发 warning（「能通过≠被当成正常连接」，语义见 `core.js:3300-3315`），门禁仍红；且属对官方场景的二次曲解，未采用 |
| 人仔并进车体连通块（4→3 连通块） | 接口不存在（§4.1-2）；且 P17-C⑹ 钉死 `connectedComponents === 4`，必然红 |
| 人仔站在路障碗/锥上 | 腿无底 receptor，无法扣合；搁置在锥顶凸点上触发 stud-intrusion（探针实测）；且并入碗组件后 cantilever 分支不变，仍红 |
| 官方姿势：坐进驾驶舱（page-33 实证） | 无连接器 → 支撑图（`core.js:3388`，仅连接器边 + illegalLinks）不可达 → `floating` **error**（`core.js:3549-3550`）。引擎当前无法表达「重力搁置」连接 |
| 帽子 rot180「配重」（纯 gravity 侧） | 可将 CG 拉回支撑包络内（质量中心回移 ≈0.26 格），但 **cantilever 仍红**，且警帽反戴违反外形设计意图——无意义，未采用 |

### 4.4 官方场景证据（与现模型摆位的偏差登记）

- `out/manual-pages/60239/page-04.png`（Step 1）：人仔四级插接、2 个路锥（锥+碗）作为独立子装预组装。
- `out/manual-pages/60239/page-33.png`（末步）：**人仔坐进驾驶舱内**（黄色箭头示插入），白色车顶+灯巴总成扣上，仅 2 个路锥立于地面。
- 现模型把人仔立于车旁地面（`scripts/modules/60239-superstructure.mjs:228-238`，注释自述「说明书里也是单独摆在地上」，见 :230）——与 page-33 不符，属**未登记的场景偏差**（`meta.knownIssues` 未含此条）。本任务按裁决不改模型，此偏差与「坐姿无法过 floating 检查」一并移交下一阶段与 core 审计修正任务统筹（若引擎补「重力搁置/坐姿支撑」语义，可回归官方坐姿；否则需在 knownIssues 登记偏差依据）。

---

## 5. 512 全变体穷举（方法与结果）

变量：腿 rot ∈ {0,90,180,270}；上身 rot ∈ {0,90,180,270} × snap(stud ∈ {0,1}, receptor ∈ {0,1})；帽 rot ∈ {0,90,180,270} × snap(receptor ∈ {0,1})；头固定 rot0/receptor1（1×1 对称）。腿位 [14,0,1]（平移不变量：移动整体不改变分支结构与 CG-足迹相对关系，实测探针 A 与全模型一致）。每组合用 `createBuilder` + `add(on/stud/receptor)` 装配失败即跳过，成功则 `validate(seamAudit+motionAudit)` 计 warning。

脚本（本次实跑原件：`.tmpwork/p17c-probe-brute.mjs`，与下文逐字一致）：

```js
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const ROOT = path.resolve('.');
const core = await import(pathToFileURL(path.join(ROOT, 'src/core/core.js')).href);
const { createBuilder } = await import(pathToFileURL(path.join(ROOT, 'src/core/builder.js')).href);
const { loadCatalog } = await import(pathToFileURL(path.join(ROOT, 'scripts/modules/60239-chassis.mjs')).href);
const catalog = await loadCatalog();
const ROTS = [0, 90, 180, 270];
let total = 0, built = 0; const pass = [];
for (const legRot of ROTS) for (const torsoRot of ROTS) for (const torsoStud of [0, 1]) for (const torsoRec of [0, 1]) for (const hatRot of ROTS) for (const hatRec of [0, 1]) {
  total++;
  const b = createBuilder({ catalog, meta: { name: 'brute', front: '+x' } });
  try {
    b.add('73200', 272, { at: [14, 0, 1], rot: legRot, step: 46, accessory: true, id: 'p161' });
    b.add('76382', 212, { on: 'p161', stud: torsoStud, receptor: torsoRec, rot: torsoRot, step: 46, accessory: true, id: 'p162' });
    b.add('3626b', 14, { on: 'p162', stud: 0, receptor: 1, rot: 0, step: 46, accessory: true, id: 'p163' });
    b.add('11303', 272, { on: 'p163', stud: 0, receptor: hatRec, rot: hatRot, step: 46, accessory: true, id: 'p164' });
  } catch { continue; }
  built++;
  const r = core.validate(b.model(), catalog, { seamAudit: true, motionAudit: true });
  const codes = r.warnings.filter(w => w.code !== 'format').map(w => w.code);
  if (r.errors.length === 0 && codes.length === 0) pass.push({ legRot, torsoRot, torsoStud, torsoRec, hatRot, hatRec });
}
console.log(total, built, pass.length);
```

实测输出：`组合总数 512，可装配 512，零警告 0`；且「无 cantilever 的组合」也为 0（512/512 全部含 `cantilever-single-stud`；站立姿态的变体同时含 `gravity-topple`）。

辅助实测（`.tmpwork/p17c-probe-minifig.mjs`）：整体 rot90 时 gravity 越界**恶化**到 0.312 格（说明 CG 前偏不是纯「面朝方向」分量，帽/臂侧偏也贡献——审计口径对姿态旋转不是不变量，但没有任何姿态逃出阈值）。

---

## 6. gravity-topple 计算口径与局限（供下一阶段独立核实，不下结论）

实现口径（`core.js:2475-2535`）：按连通块做**均匀密度、体积加权**质心（权重 = partBoxes 各盒体积）；支撑凸包 = 组件内 `y0 ≈ groundY`（容差 0.15）盒的四角；越界 > 0.05 判倾覆。

本会话实测数据：

| 量 | 值 | 来源 |
|---|---|---|
| 人仔分量 CG | [15.476, 8.88, 2.123] | validate finding |
| 支撑凸包 | 腿底盒 `x 14.02..15.98, z 1..2.05`（仅 p161 接地） | `partBoxes` 实测 |
| 越界 | 0.073 格 = **0.58 mm**（1 格 = 20 LDU ≈ 8 mm），阈值 0.05 格 = 0.4 mm | finding + LDU 换算 |
| 腿件足迹深度 | 目录盒 1.05 格 ≈ 官方 LDraw 实测 21 LDU（`catalog/ldraw/verification.json` 73200 条目：expected 40×48×20，measured 39×51×21 LDU） | 官方几何 |
| 全帽 rot180 的 CG 回移 | ≈0.26 格（帽盒 z 中心 3.19→1.81，体积占比 ≈19%） | 手算（未采用，理由 §4.3） |

**局限与待核实项**（下一阶段的 physics review 输入，本文不预设结论）：

1. **质量代理**：均匀密度体积加权对中空人仔件（实心腿 vs 空心上身/头）失真，真实质心比代理更靠下靠后；0.58 mm 量级的越界远低于任何人仔真实稳定裕度，是否保留该分量级告警应由质量/支撑假设核实后决定（裁决明确：未经证据不得整体豁免或宣称自稳）。
2. **支撑假设**：凸包只收 `y0≈groundY` 盒；「组件整体被托举（非地面层）」完全跳过——该口径对人仔站立场景是「足底支撑」，口径本身合理，但阈值 0.05 格（0.4 mm）对 minifig 足底接触的分辨率需复核。
3. **与 cantilever 的关系**：同一物理事实（上身+头+帽 CG 前偏 0.766 格）在审计里被 `cantilever-single-stud`（盒宽启发式）与 `gravity-topple`（质心-凸包）双重计报；两者判据语义不同（抗弯 vs 抗倾覆），修正时应分别处理，避免只修其一留下双报。

---

## 7. 对下一阶段「core 审计修正 + 独立审查」的具体输入

裁决要求的修正方向（连接器物理类别 / 自由度与锁止证据 / 真实悬臂方向），本文提供如下实测事实供判据设计：

1. **minifig peg↔socket 的物理类别**：位置三轴锁死（圆柱紧配合），保留 1 个自由度（绕柱轴 yaw），另有摩擦阻尼；与 bar↔clip（可沿杆滑动+转动）、pin↔hole（可转动）不同类。判据应按「连接器类别 × 分支重力方向 × 质量偏距」组合判断，而不是单一「水平跨度 ≥3 格」盒宽启发式。
2. **竖直接合 vs 水平悬臂的可计算区分**：对本例，分支（上身+头+帽）的 union 盒宽 3.12 格是「部件自身宽度」，而分支相对腰轴的**质量水平偏距**为 0.766 格（CG [15.476,2.123] 对腰轴 [15.0,1.5]）；真正吃弯矩的是后者与「分支质量是否被竖直承压路径传至地面」——建议判据用「分支 CG 相对关节轴的水平力臂 × 分支质量 + 分支最低点到关节点的竖直距离」而非盒宽。
3. **必须保留的检出能力（负例回归）**：`test/physics-audit.test.mjs:162`（灯笼四臂单凸点悬臂）、`:565`（bar↔clip 悬挑 ≥2 件跨度 ≥3）、`:532`（gravity-topple 检出+配重归零）三类负例在修正后必须依旧全红→绿；本文 §3.2 最小人仔可作为新的**正例**（零警告）钉进同一文件。
4. **开关边界不动**：审计仍应 opt-in（`seamAudit`/`gravityAudit`），默认关闭行为不变（`core.js:3471-3480` 注释与 `test/core.test.mjs` 两处精确断言的约束不变）。
5. **60239 场景回归路径**：core 修正落地后，重跑 §3.1/3.2 复现命令与三文件批（§2 表），P17-C⑹/P18⑴ 应转绿且 6 个结构审计 code 保持为 0；届时再评估是否把人仔摆位回归官方坐姿（需先解决 §4.3 的 floating 语义），并补 `meta.knownIssues` 登记。

---

## 8. 阻塞登记

| 项 | 状态 |
|---|---|
| P17-C⑹ `test/p17c-superstructure.test.mjs:149` | **红（阻塞）**——等待 core 审计修正任务；模型侧无可行修复（§4/§5） |
| P18⑴ `test/p18-60239-full.test.mjs:24` | **红（阻塞）**——同上 |
| AS-05② / 全量其余失败 | 不属本工作流（见 `docs/catalog-semantics-delivery.md` §7）；P17-D⑵ 已由 LDraw 镜像同步转绿（本会话实测 4/4） |
| 本任务改动 | 无（模型/模块/测试/core/LDraw 零改动；新增本文档与 .tmpwork 只读探针） |
