# 人仔审计语义修正：竖直接合 ≠ 水平悬臂，gravity 分辨率下限

- 日期：2026-11-08；分支 `fix/catalog-verify-hard-errors`；node v22.22.2 / win32
- 交付物：`src/core/core.js`（审计函数 3 处 + 2 个常量）、`test/minifig-audit-semantics.test.mjs`（13 用例）、本文档
- 输入：`docs/60239-minifig-audit-diagnosis.md`（前一阶段诊断交接）、`AGENTS.md` 裁决约束、独立评审反馈（2026-11-08 第二轮，见 §8）
- 授权边界：只写 `src/core/core.js` 审计相关代码、本测试文件与本文档；**未改动** catalog、`test/p17c-*` / `test/p18-*` / `test/physics-audit.test.mjs`、模型与生成脚本、LDraw 镜像、CLI

---

## 1. 结论更正（对前一阶段交付报告 §7.2②/§7.4 的推翻）

旧结论称「p161↔p162 的 cantilever-single-stud 与 gravity-topple 是 2 条真实结构发现，建议换成 ≥2 颗凸点扣合或微调配重」。本次用官方几何与真实质量核验后证实：**两条 warning 都是审计口径缺陷，不是模型缺陷**。

1. **`cantilever-single-stud` 对人仔髋部是误判**（§3）：`core.js` 旧口径只把 `top/side 凸点 × antistud` 计入「抗弯扣合颗数」，minifig 榫（`kind:'minifig'`）恒计 0，于是**两颗榫同时就位**的髋部被当成「0 颗凸点的无锁止转动副」候选边。人仔榫↔榫眼是三轴平动全锁死的圆柱紧配合（仅保留绕柱轴自转），与凸点↔底孔是同一物理类别；「≥2 处锁死离合器 = 抗弯」是审计自己已有的判据（`studPairCount ≥ 2` 从不候选），只是没把 minifig 榫算进去。「换成 ≥2 颗凸点」的建议在人仔接口上机械不可行（前一阶段已证明），而按物理类别它本来就已经满足。
2. **`gravity-topple` 的 0.073 格越界（0.58mm）低于人仔质量代理的分辨率**（§4）：越界由「目录盒对头部/帽子前偏摆放（官方 .dat 实测 +1.0/+1.4 格）+ 薄壳件按实心盒计重（3~7 倍高估）」叠加产生；官方几何位置 + 真实质量分布下质心回到腰带高度、足底支撑内 ~0.5 格。对**人仔组件**而言 0.05 格（0.4mm）的旧阈值低于其代理精度，产出的是代理噪声级的「倾覆」断言。〔二轮评审更正，见 §8〕：该诊断只对人仔/薄壳组件成立——普通砖/板件的同一代理误差实测仅 ~0.01–0.02 格（§2.6），第一轮曾据此把**全局**阈值放宽到 0.25，被独立评审否决并已恢复 0.05；人仔误报改由不确定带（作用域内）消除。

---

## 2. 证据链（全部本会话实跑；探针脚本存 `.tmpwork/`，数据已内联）

### 2.1 官方 LDraw 几何核验（`.tmpwork/mf-dat-volume.mjs` / `mf-dat-anchors.mjs` / 直接 grep `.dat`）

| 件 | 官方构成（.dat 实测） | 关键事实 |
|---|---|---|
| 76382 上身 | `973.dat`（躯干）+ `3818/3819`（双臂）+ `3820×2`（双手）；臂位 x=±15.552 对称 | 躯干主体 bbox z −10..+10 LDU，**z 居中**；手臂对称 |
| 73200 腿 | `3815s01`(胯) + `3816/3817`(双腿) | `hipstud.dat` 在 **(±10, 0, 0)**——双榫 z=0 居中、间距 1 格；件深 21 LDU ≈ 目录足底盒 1.05 格 ✓ |
| 3626b 头 | 对称圆顶 | z ±13 LDU 居中；bbox 26×28×26 与 verification.json 一致 |
| 11303 帽 | 两个镜像壳 `11303s01` + `stud4a`(socket) 在 (0,−4,0) | 帽体 z −27.5..+15.5 LDU；沿帽自身轴翻转后前缘 +1.38 格，**与目录盒前缘 1.38 精确吻合**（盒子尺寸本身合理，问题在摆放） |

### 2.2 目录摆放偏差（碰撞代理误差的第一来源）

- 目录 `76382.minifig.pegs = [[0, 6, 0.5]]`：颈榫放在躯干盒（z −1..0.5）**前缘**上；官方几何颈榫应在躯干 z 中心（躯干与胯同为中心对称、胯盒中心即世界 z 1.5）。头部（经 socket 扣颈榫）与帽子因此整体前偏：**头部盒中心前偏 ~1.0 格，帽子 ~1.4 格**。
- 参照物：目录 `73200` 的双榫 `[[−0.5,6,0],[0.5,6,0]]` 与官方 `(±10,0,0)` **一致** ✓——即 73200 数据正确、76382（及依赖其颈榫位置的 3626b/11303 摆放）前偏。目录文件不在本任务授权范围内，**未修改**，移交目录工作流（§7）。

### 2.3 质量代理核验（有符号网格体积 + 真实质量）

- 有符号网格体积（散度定理）：`3626b` = 12.0k LDU³（网格闭合、质心 [0,9.9,0] 在盒内，**可信**）；`73200` = 4.12k、`11303` = 0.43k（**质心逃出自身 bbox**——网格非闭合/绕向不一致，不可信）。结论：**网格体积不能作为 core 的质量代理**（2/4 件失效）。
- 薄壳实心化高估：盒体积 vs 真实材料体积（社区实测质量/ABS 1.03 g/cm³；来源见文末）：腿 2.8 cm³ vs ~1.1 g、躯干(含臂手) 5.4 vs ~1.0 g、头 1.0 vs ~0.4 g、帽 2.3 vs ~0.3 g——**高估 3~7 倍**，且被高估的恰好是前伸件（帽/头）。
- CG 敏感性（4 件人仔，盒体积、z 以格计）：
  | 质量模型 | CG z | 对足底前缘 2.05 的边距 |
  |---|---|---|
  | 均匀盒体积（旧代理，目录位形） | 2.123 | **越界 0.073**（旧 warning） |
  | 真实质量分数 @ 目录位形（帽 12~20% 区间扫） | 1.90 ~ 2.17 | ±边缘（不可判定） |
  | 官方几何位置 + 真实质量 | ~1.50 | **支撑内 ~0.55 格** |

  即：只有「前偏摆放 × 实心化计重」双重失真同时存在才越过零点，且幅度 0.073 格 ≪ 代理自身误差 ~0.2 格。真实人仔稳定。

### 2.4 支撑接触核验（无需改动）

支撑凸包取「y0≈groundY 盒的角点」：足底盒 z 跨 1.05 格与官方 .dat 件深 21 LDU 一致；AABB 并集含双足间隙，是**高估支撑**的保守方向。支撑侧口径保留原样。

### 2.5 悬臂判据标定（为什么不能用「分支质心力臂」）

| 结构 | engaged 离合器 | 分支 CG 对关节轴力臂 | 现行 maxSpan | 正确结论 |
|---|---|---|---|---|
| 灯笼 v10 臂（4 段×8 关节） | 1 × top×antistud | **0.083 ~ 0.2 格**（竖直 1×1 柱 + 顶居中 3 格板，之字形抵消） | 3（顶部宽板触发） | 现行启发式的触发器在「单离合器 + 宽分支」 |
| bar↔clip 悬挑（physics-audit :565） | bar/clip（**非锁死**） | 2.03 格 | 4 | 可滑动副，真实危险 ✓ |
| 站立人仔髋部 | **2 × minifig 榫**（同时就位） | 1.03 格（四向整体旋转均 1.031，不变） | 3.12 | 与「2 颗凸点扣合」同一事实，不应候选 |

若按「力臂 ≤1 格豁免」设计，灯笼负例（力臂 0.083）会被放走、人仔（1.031）反而留红——**力臂判据恰好反序**，废弃。正确判据是**连接器物理类别 × 离合器数量**：≥2 处平动锁死离合器 = 抗弯（既有口径的推广）；单离合器 + 分支 ≥2 件且跨度 ≥3 格 = 仍报。

### 2.6 gravity 判据标定（二轮评审修正后的两级口径）

判据的输入是「均匀密度 AABB 盒体积代理 + 目录盒摆放」。它的误差**按零件类别分档**，因此阈值也分两级（`GRAVITY_TOPPLE_RESOLUTION` / `GRAVITY_TOPPLE_PROXY_BOUND`，core.js）：

| 零件类别 | 代理质心误差（实测） | 越界行为 |
|---|---|---|
| 普通砖/板件（实心矩形盒、目录摆放与官方 .dat 一致） | **~0.01–0.02 格**（AABB 均匀密度对实心矩形件就是精确质量分布，误差只来自异形件多盒近似） | > **0.05** 断言倾覆；≤ 0.05 视为支撑内 |
| 人仔/薄壳件（`kind === 'minifig'` / `minifig.*` 目录数据） | **~0.2 格**（§2.3：目录 76382 颈榫前偏 +1.0/+1.4 格 × 薄壳实心化计重 3~7 倍；敏感性区间宽 0.27） | ∈ (0, **0.25**] → 显式不确定标记（info `gravity-overhang-uncertain` + stats.gravityOverhangUncertain，不断言倾覆也不断言稳定）；> 0.25 → 仍断言倾覆 |

真实失稳的边界实测（`.tmpwork/review-boundary-probe.mjs`，全普通板件、无人仔、无薄壳、无目录前偏——代理误差 ≈ 0 的最不利场景，二轮评审给出、本轮复现）：

| 案例 | 越界（格） | 行为（恢复 0.05 后实测） |
|---|---|---|
| 逐层外挑 + 内侧配重板件塔（M1）及其 -x/+z/-z 镜像 | **0.167**（1.33mm，刚体必倾覆） | gravity-topple 必报 |
| 同骨架去配重（M2） | **0.250** | gravity-topple 必报（曾被 0.25 阈值 + 严格比较吞掉） |
| 外挑配重变体（M4） | **0.389** | gravity-topple 必报（上锚） |
| 配重孪生（1×2 砖整压底座上方） | 质心在支撑内 | 不报（无断言也无不确定标记） |
| 站立人仔（§2.3，含 4 个整体朝向） | 0.073 | **不确定标记**，不断言倾覆、亦不静默 |
| physics-audit :532「梯子」逐层外挑塔 | **2.294** | 真实倾覆，必报 |
| cottage / mecha / trex / 灯笼修复版 | 无越界（质心在支撑内） | 不受影响 |

0.05 的取值依据：普通件代理噪声上界（~0.02）的 2.5 倍以上，越过它无法再用代理噪声解释。0.25 **只**标定人仔/薄壳代理误差（~0.2 格）+ 支撑包络容差，绝不作为普通砖件的全局阈值——第一轮曾把全局阈值放宽到 0.25，0.05..0.25 之间的真实失稳（M1-M3）被全部吞掉、且运行时输出与「质心安全在支撑内」完全同形（结构化结果都不返回），被独立评审判为阻塞缺陷（§8）。

---

## 3. core.js 改动清单

1. **新增导出 `lockingClutchStats(ca, cb)`**（`connectorPairMatches` 之后，唯一实现）：
   返回 `{ antistudPairs, lockingClutches }`。`antistudPairs` = 旧口径 `(top|side × antistud)` 配对数（adj/rigidLink 判定沿用，行为不变）；`lockingClutches` = **每颗出向凸点实例去重**后「至少被一个锁死受体（antistud 或 minifig socket）接住」的数量。bar↔clip / pin↔hole / ball↔socket 照旧不算。
2. **validate 的 `studPairCount` 改计 `lockingClutches`**：人仔髋部双榫从此计 2，退出「0 颗凸点转动副」候选池；`rigidAdj`（机构刚性图）**不变**——minifig 榫保留 yaw 自由度，不是刚性边（绕竖直轴的自转无重力矩，不影响悬臂语义）。
3. **`_studPairs`（assembly 审计）委托同一实现**：维持其注释承诺的「与 studPairCount 同口径」，消除两条路径各写一套的风险。
4. **重力判据两级阈值**（二轮评审修正，§8）：
   - `GRAVITY_TOPPLE_RESOLUTION = 0.05`（恢复原真实失稳断言下限）：普通分量质心越界 > 0.05 格 → `gravity-topple` warning（断言倾覆），warning 文案在分量代理不可靠时追加标注；
   - `GRAVITY_TOPPLE_PROXY_BOUND = 0.25`（新增）：**只**含人仔/薄壳件（`def.kind === 'minifig'` 或 `def.minifig` 数据）的接地分量，越界 ∈ (0, 0.25] → 不断言倾覆，改以 info `gravity-overhang-uncertain`（携带 `{com, overhangDist, resolution: 0.05, uncertainAbove: 0.25, parts}`）+ `stats.gravityOverhangUncertain` 显式留痕——**「未知」可追踪，不得静默当稳定**；越界 > 0.25 → 即使代理不可靠也断言倾覆。
5. **`gravityToppleFindings` 返回 `{ topple, uncertain }`**（原只返回数组且 ≤0.25 的越界直接丢弃——二轮评审指出这让代理不确定在结构化输出里与「稳定」完全同形）；`auditStructure` 同步透出 `gravityTopple` / `gravityUncertain` 两个字段。
6. validate 在结构审计分支计算 `unreliableProxyIds`（`def.kind === 'minifig' || def.minifig != null` 的零件 id）传入审计；不确定带发现写进 validate 返回值的 `info` 与 `stats`（CLI `out(r)` 全量打印，`--pretty` 下可见）。`stats.gravityOverhangUncertain` 仅在结构审计开启时存在（缺字段 = 审计未运行）。

信息性说明：`jointKind` 分类、opt-in 开关边界（`seamAudit`/`gravityAudit` 默认关闭）均未改动；`test/core.test.mjs:194/:746` 两处默认关闭的精确断言不受影响（实测通过）。

---

## 4. 语义边界（防止豁免泛化的自我约束）

- **豁免条件是可计算的物理事实，不是零件 kind 白名单**：悬臂判据要求同一对零件间 ≥2 处平动锁死紧配合离合器（既有「2 颗凸点才抗弯」口径的类别推广）。〔二轮勘误〕本节初稿写过「没有任何 `kind === 'minifig'` 引用」，此句失实——`lockingClutchStats`（core.js）确实引用连接器 `kind === 'minifig'`（minifig 榫↔榫眼作为锁死受体的**物理类别判定**，与「top/side 凸点 × antistud」并列），且重力判据按目录数据 `def.kind === 'minifig' / def.minifig` 圈定质量代理不可靠集合。两者都是连接器/目录数据层面的类别判定，不存在「零件 kind === 'minifig' 一律豁免」的分支；但下一任审计者 grep 到这些引用时不应误判为违背本节原意。
- **单离合器 + 分支 ≥2 件且跨度 ≥3 格仍报**：灯笼 v10 四臂（负例）、1×1 柱顶 3 格宽帽（新增负例）钉住。
- **非锁死副仍报**：bar↔clip 悬挑（负例钉住，消息仍含「无锁止转动副」）。
- **gravity 两级口径（二轮修正）**：普通分量越界 > 0.05 格 → 断言倾覆（0.167/0.250/0.389 格边界负例及 -x/+z/-z 镜像、配重孪生均已钉住）；人仔/薄壳分量越界 ∈ (0, 0.25] → 显式不确定标记（info + stats），**既不断言倾覆、也绝不静默当稳定**；越界 > 0.25 → 即使代理不可靠也断言倾覆。真实失稳（梯子 2.294 格）与配重回零（:532 反例）两侧行为实测不变。
- **不确定带只按代理可靠性圈定，不按模型好坏圈定**：只要分量含人仔/薄壳件就启用不确定带（保守方向）；普通板件分量即使可疑朝向也不产生不确定标记（BOUNDARY_TWIN 负例钉住）。
- 未动 `p17c` / `p18` / `physics-audit` 任何断言；未伪造 mechanisms；未使用 illegalLinks 逃生口。

---

## 5. 定向测试结果（本会话实跑）

| 检查 | 命令 | 结果 |
|---|---|---|
| 新增语义测试 | `node --test test/minifig-audit-semantics.test.mjs` | **13/13 过**（类别单元钉 3、正例 2、负例 3、重力边界 5；二轮复跑） |
| 原有物理审计负例 | `node --test test/physics-audit.test.mjs test/core.test.mjs test/viewer-xray.test.mjs test/assembly-booklet.test.mjs` | **61/61 过**（含 :162 灯笼四臂、:565 bar↔clip、:532 梯子+配重、viewer-xray 对 v10 的 `cantilever-single-stud: 32` 精确计数；二轮复跑） |
| p16-p18 批（含两处门禁） | `node --test test/p17c-superstructure.test.mjs test/p18-60239-full.test.mjs test/p16a-*.test.mjs test/p16b-*.test.mjs test/p16c-*.test.mjs test/p17a-*.test.mjs test/p17b-*.test.mjs test/p17d-*.test.mjs` | **74/74 过**——P17-C⑹ 与 P18⑴ 在恢复 0.05 + 不确定通道下保持零 warning（二轮复跑） |
| 60239.fixed 依赖面 | `node --test test/engine-c3-*.test.mjs test/engine-connection-guards.test.mjs test/portable-source.test.mjs` | **23/23 过**（二轮复跑；一轮记录为 20/20，本轮 glob 命中 engine-c3-as05 序列化用例后为 23） |
| 全模型验收 | `node cli/brickkit.mjs validate examples/60239.brick.json --seam-audit --motion-audit --pretty` | `ok: true`、errors 0、warnings 0、connectedComponents 4；info 含 1 条 `gravity-overhang-uncertain`（overhangDist 0.073，parts p161–p164，即人仔分量）、`stats.gravityOverhangUncertain = 1`（JSON 解析实读，二轮复跑） |
| 前后对照 | `.tmpwork/mf-make-baseline.mjs` 逆应用 3 处编辑构造改动前副本 → `mf-before-after.mjs` 逐模型比对 | 差异**仅限** 60239 全车与 60239.fixed 各自的 minifig 两条 warning 消失；cottage/mecha/trex（默认+全审计）、灯笼 v10（修复版 0W、缺陷快照 44W）、mecha.motion/cottage.pin 负样本、梯子、bar↔clip 逐条一致 |
| 其余 33 个引 core 的测试文件 | `node --test <33 files>` | 407/413；**6 败**（assets-assembly AS-03/AS-04 ×3、catalog-semantics N2/N6/N-extra ×3）——将两文件按 baseline 副本 A/B（`.tmpwork/ab3-assets-assembly`、`ab-assets-assembly`）后**同名失败复现**，证明为既有失败，与本次改动无关（属资产装配/目录能力审计工作流） |
| 人仔姿态扫描 | builder 旋转 0/90/180/270 各自 `validate`（探针 + 新测试用例） | 四向全部 0E/0W |

---

## 6. 对 512 变体穷举结论的回收

前一阶段「512/512 全报 cantilever」实测仍然成立——但它证明的是**旧审计口径**把全部合法摆位判为悬臂，而非模型不可修。修正后：髋部边 pairCount=2（不再候选）、颈边 branch {头,帽} 跨度 2.38<3、帽边 branch 1 件——同批摆位全部零警告（§5 姿态扫描）。

---

## 7. 遗留与移交（不在本任务文件权限内，未改）

1. **目录几何移交**：`catalog/parts.json` 的 `76382.minifig.pegs` 颈榫 z=0.5 在躯干盒前缘，官方 `.dat`（973 主体）为 z 居中；`11303` socket `[-0.5,0,-0.5]` 与官方 `stud4a` (0,−4,0)（翻轴后）不一致。建议目录工作流按官方 .dat 复核 76382/11303/3626b 的 `minifig.*` 与 `boxes` 绝对摆放。修正后 gravity 代理的头部/帽子前偏即消失，人仔分量的实测越界将归零、不确定标记随之消失——届时 `test/minifig-audit-semantics.test.mjs` 中「人仔含不确定标记」的断言需同步改为「无不确定标记」（这是有意的联动 tripwire）；全局断言下限保持 0.05 不变，**应通过改进质量代理收紧不确定带，而不是放宽全局阈值**。
2. **质量代理升级路径**：有符号网格体积对非闭合件（73200/11303）不可靠，不能直接用；若要真实质量，需闭壳化处理或引入实测质量表（catalog 侧数据）。
3. **既有失败登记**：assets-assembly AS-03/AS-04、catalog-semantics N2/N6/N-extra 6 例为既有失败（A/B 证明），归资产装配/目录工作流；本任务未触碰。
4. **场景偏差仍在**：60239 现模型人仔立于地面与官方 page-33「坐进驾驶舱」不符；引擎仍无「重力搁置」连接语义（坐姿= floating error），维持前一阶段移交结论。
5. **文档同步**：〔二轮勘误〕一轮交接曾列「`docs/数据格式.md` 需同步 0.05 阈值」——经 grep 实证该文件全文不含 gravity-topple / 倾覆 / 0.05 阈值的任何判据描述（仅 `seam-disconnected` 行的「间隙 < 0.05 格」与 `jointScore` 权重两处无关命中），**无事可同步**，该项不成立；本节初稿照抄了该交接项，一并更正。

### 质量参考来源（社区实测质量，§2.3）

- [Bricks StackExchange — How much does a LEGO character weigh?](https://bricks.stackexchange.com/questions/8782/how-much-does-a-lego-character-weigh)（整只人仔 ~3-4g）
- [Scaleforgrams — Use Weight to Verify](https://scaleforgrams.com/blog/fake-lego-minifigs-use-weight-to-verify)（分件克重区间）
- [Brickipedia — Minifigure](https://brickipedia.fandom.com/wiki/Minifigure)（标准件构成：head 3626 / torso 973 / hips 970c）
- 官方几何：`catalog/ldraw/parts/*.dat`（LDraw 官方零件库镜像，CC BY 2.0，`catalog/ldraw/README.md`）

---

## 8. 独立评审修正（2026-11-08 第二轮）

独立评审对第一轮交付给出四项结论，本轮逐项落实：

### 8.1 评审结论与处置

| # | 评审结论 | 处置 |
|---|---|---|
| 一 | `lockingClutchStats` 有真实几何依据（计数是位置推导而非 kind 推导：水平容差 0.08 格，探针实测 torso 偏移 0.1 格 → 2→0、0.04 → 仍 2；髋部双榫 = 2 有目录几何支撑；head↔hat 同位受体去重真实必要；bar↔clip = 0、砖上砖 8 = 8 新旧一致） | **保留**，3 个单元钉与单凸点宽帽 / bar↔clip 负例未动 |
| 二（阻塞） | `GRAVITY_TOPPLE_RESOLUTION` 0.05→0.25 把 0.05..0.25 之间的真实失稳全局吞掉：最小边界反例（全普通板件，M1 越界 0.167 / M2 0.250 / -x 侧镜像）旧 validate 必报、新 validate `ok:true 0E0W`；且 ≤0.25 的越界**连结构化结果都不返回**，validate 输出与「质心安全」完全同形；阈值数值未被任何测试钉住；test:93-99 把「零 warning」写成代理最不可靠模型类的通过标准 | **全部接受**：恢复 0.05（§2.6 两级口径）；新增 info/stats 不确定通道；新增边界镜像测试对与常量钉；人仔正例改逐 code 断言（§8.2） |
| 三 | 文档失实两处：§4「没有任何 kind === 'minifig' 引用」为假（core.js 连接器物理类别判定确有该引用）；一轮交接 blocker 中「docs/数据格式.md 需同步 0.05」不成立（grep 无命中，无事可同步） | **已更正**：§4 勘误、§7.5 勘误（§1.2 同步加更正注） |
| 四 | 修改要求：恢复 0.05 或用普通砖件噪声数据论证的小幅上界；不确定标记使 (0, 0.25] 带可区分；新增 0.05..0.25 真实失稳边界负例 + 镜像旋转检查；人仔正例改断言「恰好不含倾覆断言/恰好含不确定标记」 | **逐条落实**（§8.2/§8.3） |

### 8.2 core.js 二轮改动（本轮实际 diff）

1. `GRAVITY_TOPPLE_RESOLUTION` 0.25 → **0.05**（恢复原真实失稳检出边界），常量注释重写为两级口径标定依据；
2. 新增 `GRAVITY_TOPPLE_PROXY_BOUND = 0.25`（人仔/薄壳不确定带上限，只对该类分量生效，绝不作为全局阈值）；
3. `gravityToppleFindings` 增加 `unreliableProxyIds` 参数，返回 `{ topple, uncertain }`——uncertain 条目携带 `{com, supportHull, overhangDist, parts, resolution, uncertainAbove}`；
4. validate 计算并传入 `unreliableProxyIds`（`def.kind === 'minifig' || def.minifig != null`）；uncertain 发现写进返回值 `info`（code `gravity-overhang-uncertain`）与 `stats.gravityOverhangUncertain`——CLI `out(r)` 全量打印，(0, 0.25] 带从此与「稳定」在结构化输出里可区分；
5. 未改动：`lockingClutchStats` 及其调用点（studPairCount / _studPairs / rigidLink）、`jointKind` 分类、opt-in 开关边界、`p17c` / `p18` / `physics-audit` 任何断言。

### 8.3 二轮定向验证（全部本会话实跑）

| 检查 | 命令 | 结果 |
|---|---|---|
| 边界复现（评审探针原样重跑） | `node .tmpwork/review-boundary-probe.mjs` | M1/M2/M3（0.167/0.250/0.167）恢复必报、与 0.05 基线逐条一致；M4 0.389 照常；lockingClutchStats 位置敏感性 0.04/0.1 复现 |
| 语义测试 | `node --test test/minifig-audit-semantics.test.mjs` | **13/13 过**：0.167 边界 +x 及 -x/+z/-z 镜像恰好报 [0.167]；0.250/0.389 上锚必报；配重孪生零断言零标记；纯函数钉 0.04/0.06（下限）与 0.24/0.26（上限）两侧边界；站立人仔四朝向「恰好不含倾覆/悬臂断言、恰好含 1 条不确定标记（overhangDist 0.073）」 |
| 物理审计四文件 | `node --test test/physics-audit.test.mjs test/core.test.mjs test/viewer-xray.test.mjs test/assembly-booklet.test.mjs` | **61/61 过** |
| p16-p18 门禁批 | `node --test test/p17c-*.test.mjs test/p18-*.test.mjs test/p16a-*.test.mjs test/p16b-*.test.mjs test/p16c-*.test.mjs test/p17a-*.test.mjs test/p17b-*.test.mjs test/p17d-*.test.mjs` | **74/74 过**（P17-C⑹、P18⑴ 两处零 warning 门禁保持绿） |
| 60239.fixed 依赖面 | `node --test test/engine-c3-*.test.mjs test/engine-connection-guards.test.mjs test/portable-source.test.mjs` | **23/23 过** |
| CLI 全模型验收 | `node cli/brickkit.mjs validate examples/60239.brick.json --seam-audit --motion-audit`（JSON 解析实读） | `ok:true`、0 errors、0 warnings、4 连通块；info 含 `gravity-overhang-uncertain`（overhangDist 0.073、resolution 0.05、uncertainAbove 0.25、parts p161–p164）、`stats.gravityOverhangUncertain = 1` |
| 新增探针 | `node .tmpwork/mf-gravity-restore-probe.mjs` | 镜像/孪生/常量钉/四朝向不确定标记/60239 全部按 §2.6 预期 |

### 8.4 二轮遗留（如实登记）

- **不确定带的残余盲区**：人仔/薄壳分量质心**严格在支撑凸包内**（overhang = 0）时不产生不确定标记——代理误差 ~0.2 格下「proxy 在内」仍非「真实稳定」的证明。站立人仔实测越界 0.073 > 0（目录前偏使其系统性偏外），本批所有实际人仔用例均落在带内；根治仍靠 §7.1 目录摆放修正或 §7.2 质量代理升级。
- **全量回归未跑**（按任务约束只做定向验证）：p16-p18 批 + 依赖面 + 四文件物理批已覆盖本轮改动可达的 warning/info 面；其余 33 个引 core 的测试文件中，assets-assembly / catalog-semantics 的 6 例既有失败（§7.3）未复跑，状态沿用一轮 A/B 结论。
- **0.05 上界未再上浮**：普通砖件代理噪声 ~0.01–0.02 格的数据来自评审探针的边界反例与 AABB 均匀密度对实心矩形件的精确性论证；若后续要微调，须以同口径实测（普通件边界反例族）重新标定，不得引用人仔个例。
