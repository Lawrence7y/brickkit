---
name: brickkit
description: 将乐高实物模型的多角度照片转化为可 360° 交互旋转、分层/分模块爆炸展示、可开合机关演示的单文件 3D 网页 (.viewer.html) 与 A4 横版拼装图纸 (.booklet.pdf)。
---

# BrickKit：多角度乐高实物照片 → 3D 模型、爆炸图与拼装图纸

> **本规范有三份逐字相同的副本：`AGENTS.md`（唯一真源）/ `CLAUDE.md` / `SKILL.md`。**
> 三者会被不同的宿主分别注入，任何一份落后都会让模型同时读到互相矛盾的铁律
> （历史上就是如此：AGENTS 有"四大红线"，CLAUDE/SKILL 还停在"三大红线"，
> 且 CLAUDE 的校验步骤不含 `--seam-audit`）。
> **改规范只改 `AGENTS.md`，然后三处同步**；`test/docs-spec-consistency.test.mjs`
> 会逐字比对三份文件，不一致即测试失败。

当用户提供一组乐高实物照片并希望重建 3D 模型、生成交互式网页或打印级 A4 拼装说明书时，请严格遵循本技能规范。

---

## 一、核心原则（四大红线）

1. **零穿模硬约束（Zero 3D Interpenetration）**
   - 任何两颗零件在三维空间中的实体包围盒（`partBoxes`）绝不允许穿透重叠。
   - **整格占用表不够用的零件必须走精确多盒**：`needsExactBoxCheck(def)` 返回 `true` 的零件不能用整格 `occ` 近似，必须用 `partBoxes` 的多盒几何检测。覆盖范围是——显式 `boxes` 数组、`hollow: true`、`kind` 为 `bracket` / `arch` / `slope` / `islope` / `cslope` / `corner`，以及 `kind: "snot"` 且带 `recessed` 的件。典型漏检是支架竖臂（`99780`/`99781`/`36840` 的 `vH` 片高、外挑 0.2 格）完全不在 `occ` 里、拱门（`3307`/`3659`/`6182`）的拱洞被填死、斜面/倒斜/L 形缺口的斜面下方误报与缺口格漏报。
   - **凸点圆柱也是实体（`stud-intrusion`）**：凸点包络是半径 `0.28 格`、高 `0.45 片` 的圆柱，在零件外形包围盒**之外**。一块横向错半格的板，盒与盒之间只差 0.1 格面接触、`overlap` 判不出来，但它的实心底面会把整颗凸点吞进去（实物上被顶住装不平）。`validate --seam-audit` 会检出「凸点轴线落在 A 的实体内部、沿轴重叠 ≥ 0.02 格、未被 A 的底孔接住、且 A 与 B 整体无任何合法扣合」的组合并报 `stud-intrusion`。
   - **SNOT 层级铁律**：直接扣在侧凸点砖（如 `11211`、`4733`、`87087`）外壁上的**第一层侧装件必须设 `snot: 0`**；叠在第一层侧装板（厚 1 片）凸点上的**第二层侧装件必须设 `snot: 1`**（每向外叠 1 片，`snot` 加 1）。
2. **凸点扣底孔硬约束（Stud-to-AntiStud Lock）**
   - 严禁手算或捏造悬空小数坐标。遇到侧装或转接结构时，优先运行 `node cli/brickkit.mjs studs` 与 `node cli/brickkit.mjs snap` 自动计算精确扣合坐标。
   - 严禁把朝上（`up: "+y"`）的圆柱或斜砖直接插进朝前（`up: "+z"`）的竖板表面；方向转换必须通过 **SNOT 侧凸点砖（`4733`/`11211`/`87087`）**、**倒顺支架（`99780`/`99781`/`36840`）** 或 **外挑水平托板（`3023`）**。
   - **防局部断连与防垂直通缝铁律（Running Bond / No Fake Connection）**：`validate` 报 `ok: true` 只证明「全局连通图里 A 能走到 B」，**不证明接缝处被扣住**。以下三条严格禁止，均以 `validate --seam-audit` 检出：
     1. **严禁假连通悬臂（`seam-disconnected`）**：两块零件侧面紧贴，但在「本层 ±6 片」的局部扣合图里互不可达（只能靠远端立柱绕行才连上）。实物上那是一面墙靠在另一面墙上，一掰就散。
     2. **严禁 ≥6 片共面竖缝（`vertical-through-seam`）**：同一 `x=k` 或 `z=k` 平面上两侧都有零件紧贴、连续 ≥6 片高度内没有任何零件横跨该平面，且缝隙上下 ±1 片内也没有跨接件。相邻层不交替错缝、上下砖缝对齐时必然出现。
     3. **严禁单凸点悬臂（`cantilever-single-stud`）**：非地面子连通块只经 **1 颗**凸点接到主体，且该分支 ≥2 件、其中至少一件水平跨度 ≥3 格。单凸点几乎不能抗弯，实物上会下垂或脱落。
3. **四向+顶底正交视觉对账与单视角一票否决（Orthogonal Reprojection & Structural Gate）**
   - 初稿通过 `validate` 后，**必须**使用 `brickkit render` 渲染 `--az 0`（正）、`--az 180`（背）、`--az 270`（左）、`--az 90`（右）以及 `--el 88`（顶）、`--el -88`（底）正交图，并与用户的实拍照片逐角度比对：
     - 注意相机坐标系：在 `--az 0` 正视图中，世界坐标 **`-x` 在画面左侧**，**`+x` 在画面右侧**；在 `--az 180` 背视图中相反。
   - 肉眼比对之外，用 `brickkit diff` 做数值对账：**双门槛同时达标**才算通过——不仅要求 `overall.score ≥ 0.6`，还必须满足 **`structuralGate.passed === true`**（任何单张非降级照片一旦 `score < 0.48`、`silhouetteIoU < 0.54`、`peripheralIoU < 0.42`（外围悬臂/立柱位置错位）、`chiralMismatch === true`（实拍轴对称而模型呈风车状偏置），或 `structureSim < 0.22 && colorSim < 0.25`，直接一票否决，严禁用侧视图或颜色分掩盖顶/底/端面零件位置偏移）。
4. **换员防锚定铁律（Anti-Anchor Handoff Protocol）**
   - 接手前序会话或已存在 `*.observations.json`、`*.photos.json`、`scripts/gen-*.mjs` 的半成品模型时，**严禁盲信前人写下的零件编号、注释与 `"status": "proven"` 断言**（如把 3 片厚的 Brick 十字端盖误判为 1 片薄 `6×6` 板 `3958`、或把 4 条十字臂偏置挂在 4×4 平台一侧造成风车状歪斜）。
   - 换员接手第一步**必须**运行：
     1. `node cli/brickkit.mjs diff <model.brick.json> --photos <photos.json> --dir <照片目录> --out-dir out/diff`
     2. `node cli/brickkit.mjs check-observations <observations.json> --model <model.brick.json> --diff-report out/diff/report.json`
     3. `node cli/brickkit.mjs validate <model.brick.json> --photos <photos.json> --seam-audit --motion-audit --pretty`（基础 errors 必为 0，且 `seam-disconnected` / `vertical-through-seam` / `cantilever-single-stud` / `stud-intrusion` / `hinge-overconstrained` / `mech-collision` 六个 code 均为 0）
     4. `node cli/brickkit.mjs convert-diagnose <model.brick.json> --photos <photos.json> --dir <照片目录>`
   - 一旦 `check-observations --diff-report` 报出 `obs-poisoned-evidence`（引用的证据照片未通过视觉结构门禁），或 `convert-diagnose` 报出 `【以板代砖告警】`/`【层厚过满告警】`（`thicknessMismatch`）、`【零件位置偏置/不对称告警】`（`hasHorizontalAsymmetry`）或 `【悬臂断连/垂直通缝告警】`（`seamDiagnosis.hasDetachedCantilevers` / `hasVerticalThroughSeams`），**必须立即推翻并重写 `observations.json` 与搭建脚本中被污染的零件位置/结构假设**，严禁为了迁就旧 `observations.json` 而在错误骨架上微调颜色或微移坐标。
   - `convert-diagnose` 已输出 `seamDiagnosis`：`{ hasDetachedCantilevers, hasVerticalThroughSeams, detachedPairs[], throughSeams[], window }`。`detachedPairs[]` 每条含 `{ a, b, seamAxis, seamCoord, yRange, localPathHops }`——`localPathHops = 2` 表示「接缝处有一件砖横跨两侧」（正常），`≥ 3` 表示「只能绕外围立柱兜一圈」，`null` 表示窗口内根本不可达。这一项比任何 `status: "proven"` 注释都可信。

---

## 二、重建工作流 SOP（按复杂度二选一）

- **简单路径**：无 SNOT 侧装、无可开合机关的纯堆叠模型。
- **完整路径**：含 SNOT/转接机构、可开合机关或子组件的复杂模型。

### 简单路径（照片清单 → scaffold 脚手架 → 微调零件 → validate → diff 达标 → 导出）

1. **照片清单**：同完整路径第 1 步，`check-photos` 返回 `complete: true`。
2. **先让 CLI 生成脚手架，不要从零推算三维坐标**（弱模型尤其必须走这一步）：
   ```bash
   # 有初稿模型：用它的高度做基准，反解目标宽/深，并把改模处方内联成 TODO
   node cli/brickkit.mjs scaffold --photos examples/model.photos.json --dir <照片目录> \
     -m examples/model.brick.json -o scripts/gen-model.mjs --pretty
   # 无初稿模型：纯照片模式（绝对尺度由基准格数决定，或直接指定目标尺寸）
   node cli/brickkit.mjs scaffold --photos examples/model.photos.json --dir <照片目录> \
     -o scripts/gen-model.mjs --dims 10x10x30
   node --check scripts/gen-model.mjs && node scripts/gen-model.mjs   # 语法自检 → 直接产出 out/model.brick.json
   ```
   `scaffold` 会把 `convert-diagnose` 的 `solvedDimensions`（三向格数）、`layerProfile`（逐层 Y 片区间 / 实拍目标宽度 / 主色号）、`symmetryDiagnosis`（对称群）与顶/底正交图的**中央孔洞检测**编译成一份可运行脚本：包含 `createBuilder` 初始化与目录加载、逐层铺砖骨架（头部分层色带每条注释标注 `y[yStart..yEnd]` 片区间 + 实拍目标宽度格数 + 推荐 LDraw 主色号与色名 + 候选色 + 候选砖号；`COURSES` 每条砖层注释标注 `y[yStart..yEnd)` 片区间 + 实拍带宽 `WxD` 格 + LDraw 主色号与候选砖号）、按实拍对称特征预填的 `b.diagonalQuad(...)` / `b.orthoQuad(...)` / `b.mirror(..., { centerX })` 顶盖模板，以及末尾自动附上的 `b.assert()` 与 `b.save(...)`（落盘路径可被脚本参数 `--out` / `--model-out` 覆盖；CLI 侧同名 `--model-out` 可改默认产物路径）。
   模板选择规则：正方形 + 偶数中心 + 对角/四向对称 → `diagonalQuad`；X/Z 中心奇偶一致（同为偶数格或同为奇数格）且检出 90°/radial-4 旋转 → `orthoQuad`；**X/Z 中心奇偶不一致（如 7×8，中心 `[3.5, 4]`）时 90° 旋转必然让四臂差 1 格并造成风车状偏置，此时退回 `mirror`**，头注释会写明降级原因。顶盖平台非正方形或 z 向余量不足时同样降级为 `mirror`，并在头注释追加「顶盖降级」一行。
   生成的骨架**天然满足零穿模、逐层支撑与单一刚体连通**（相邻砖层 A/B 交替错缝），可以直接 `validate` 通过，随后只需按注释替换零件编号与颜色。
   **脚本必须留在仓库内执行**：它按 `import.meta.url` 逐级上查 `catalog/parts.json` 定位仓库根，再 `import src/core/builder.js`（因此不依赖 cwd，放在 `scripts/`、`out/` 或仓库内任意子目录都能跑）。脚本被复制到仓库外运行时会先抛出中文「找不到 brickkit 仓库根 / 找不到 src/core/builder.js」提示（可用 `BRICKKIT_ROOT` 指向仓库根兜底），而不是 `ERR_MODULE_NOT_FOUND`。
3. **在脚手架基础上微调零件号**（而不是重写脚本）：按脚本里的 `TODO：改模处方` 注释逐条替换，改完立刻 `validate`；确需手写时用 `src/core/builder.js`（禁止手写 JSON 坐标）：
   ```js
   import fs from 'node:fs';
   import { createBuilder } from '../src/core/builder.js';
   const catalog = JSON.parse(fs.readFileSync('catalog/parts.json', 'utf8'));
   const b = createBuilder({ catalog, meta: { name: '模型名', front: '+z' } });
   const base = b.add('3001', 0, { at: [0, 0, 0], step: 1 });  // 无 on：显式整数格 at
   b.add('3001', 0, { on: base.id, stud: 0, step: 2 });        // 有 on：snapPart 自动算坐标，禁止再传 at
   // 进阶 Harness 方法（签名与 src/core/builder.js 逐字一致）：
   // b.tryAdd('3001', 0, { on: base.id, autoSnap: true })      // 不抛错，失败返回 { ok: false, error, collidingWith, suggestedCandidates }
   // b.mirror(['wing_l'], { centerX: 0, step: 3 })             // 左右双侧镜像：自动翻转X/朝向/替换手性对(如41769<->41770)
   // b.diagonalQuad('3622', 0, { at: [7, 1, 5], center: 5 })   // 四向 45° 对角双轴镜像对称：自动生成 +x/+z/-z/-x 四向精确坐标（防风车偏置与负向起点错位）
   // b.orthoQuad('3024', 15, { at: [7, 1, 5], center: 5 })     // 四向正交 90° 旋转（C4 群）：rot 依次 +90°，四向坐标自动推导
   // b.alternatingCore(4, { x0: 3, z0: 3, w: 4, d: 4, y: 3, h: 3, parity: 1 })   // 逐层错缝实心层：相邻层 parity 交替 0/1，长边方向 90° 换向
   // b.interlockedCross(4, { center: 5, coreSize: 4, armLength: 3, y: 0, h: 3, mode: 'penetrate' })  // 外臂穿芯咬合层
   // b.interlockedCross({ coreColor: 4, armColor: 14 }, { center: 5, coreSize: 4, armLength: 2, y: 3, h: 3, mode: 'cap' })  // 压缝层（color 可用 { coreColor, armColor }）
   // b.attachSnotCladding(core.id, [                             // 侧装甲逐层外挂：layers 自内向外，snot 自动写 0/1/2…
   //   { part: '3023', color: 15, count: 1, step: 2 },           //   第 1 层 → snot 0
   //   { part: '3024', color: 4,  count: 1, step: 3 },           //   第 2 层 → snot 1
   // ], { dir: '+z', module: 'armor' })                          // dir 省略时取核心砖第一个侧凸点方向
   // b.autoStep({ guide: true })                                 // 新还原优先。主体起步，组件分拼后整组装回，默认每步至多取两件
   // b.autoStep({ force: false })                                // 保留已审核的人工分步和回装顺序，只补缺失的元数据
   // 内省查询：b.getFreeStuds(base.id), b.getBounds(), b.findCandidates('3023', { on: base.id })
   b.assert();                                                  // 校验有 errors 即抛错（附前 3 条）
   b.save('examples/model.brick.json');
   ```
   **`interlockedCross` 的臂长换算（最容易算错的一处）**：`armLength` 是「外臂向核**外部**挑出的格数」，与实际零件长度不等——`penetrate` 模式下四条臂各自多 1 格穿进核内、横跨核边，**臂总长 = `armLength + 1`**；`cap` 模式下**臂长 = `armLength`**。
   - `penetrate`：`armLength: 2` → 3 格长件 `3622`(1×3)；`armLength: 3` → 4 格长件 `3010`(1×4)。核内 4×4 扣掉 4 个穿芯格位后剩 12 格，由原语用回溯精确覆盖补满（零空洞零重叠）。
   - `cap`：`armLength: 1` → `3005`(1×1)；`2` → `3004`(1×2)；`3` → `3622`(1×3)。中心用完整大砖/大板整层压住下一层的穿芯臂端头。
   - **两种模式必须在相邻两层交替使用**：`penetrate` 当层让臂穿进核内，`cap` 当上层用中心大砖压在穿芯端头上。只做其中一层，接缝仍然是「面贴面」，`seam-disconnected` 照报。
   每次 `add` 自动检查零件编号/颜色在目录、3D 穿模（报对方 id）、id 重复，违反即抛中文错误；完整用法见 `src/core/builder.js` 文件头注释。
4. **静态校验**：`node cli/brickkit.mjs validate examples/model.brick.json --photos examples/model.photos.json --seam-audit --motion-audit --pretty`，必须 `ok: true`、零 errors，且 6 个结构审计 code（`seam-disconnected` / `vertical-through-seam` / `cantilever-single-stud` / `stud-intrusion` / `hinge-overconstrained` / `mech-collision`）全部为零；其余 warning 也应清到零。
5. **数值对账 → 迭代 → 导出**：
   ```bash
   node cli/brickkit.mjs diff examples/model.brick.json --photos examples/model.photos.json --dir <照片目录> --out-dir out/model-diff --pretty
   # 单张快速调试：node cli/brickkit.mjs diff ... --photo <photoId>，report.json 输出 2D-3D 零件归因 (excessParts, colorMismatchParts, missingAdjacentParts)
   # 退出码 0 = overall.score ≥ 0.6 且 structuralGate.passed === true（双门槛达标）；1 = 未达标或触发单视角结构否决
   ```
   - **0.6 均值门槛 + 单视角零件位置与结构门禁（`structuralGate`）**：`overall.score ≥ 0.6` **且**所有非降级视角均未触发 `structuralGate` 一票否决（`score < 0.48`、`silhouetteIoU < 0.54`、`peripheralIoU < 0.42`、`chiralMismatch === true`，或 `structureSim < 0.22 && colorSim < 0.25`）才算通过。顶/底正交图（`kind: "top"|"bottom"` 或 `|el| ≥ 70°`）自动纳入对账并独立标定平面旋转角；镂空/笼状模型内部的透景孔洞自动抠除，不再被填充为实心块。
   - **分层均值宽度 + 3D 零件位置对称性对账（防“以板代砖”、“风车状偏置”与“负向起点错位”）**：`node cli/brickkit.mjs convert-diagnose examples/model.brick.json --photos examples/model.photos.json --dir <照片目录> --pretty` 同时检查各层带的最大宽度与**均值宽度差（`thicknessMismatch`）**，以及 3D 体素网格的正交与 45° 对角双轴镜像对称度（`symmetryDiagnosis`）：
     - 用 1 片薄板冒充 3 片厚砖十字时触发 `【以板代砖告警】`；
     - 在偶数列中心（如 4×4 平台 `x,z ∈ [3..6]`，中心 `center = 5`）四周布置 1 格宽单臂/立柱时，切勿顺时针偏置成风车状，也无需加倍成 2 格宽双拼臂，直接调用 `b.diagonalQuad(partNo, color, { at: [7, y, 5], center: 5 })` 即可自动生成关于两条 45° 对角轴镜像对称的四向坐标，并自动处理 `-x`/`-z` 负向悬臂缩减长度时的最小角点 `at` 内移（避免 `【负向悬臂起点坐标陷阱】`）。
   - **零件位置占 95% 权重的 diff 指标（默认 `--mode joint` 联合标定）**：**零件位置与几何形状占总分 95%，颜色仅占 5%**（`jointScore = 0.45 * silhouetteIoU + 0.18 * silhouetteIoURaw + 0.22 * structureSim + 0.10 * bboxAspectSim + 0.05 * colorSim`）。其中 `structureSim` 由 75% 纯几何位置对齐度 `positionSim`（外围悬臂/立柱重合度 `peripheralIoU` + 16×16 网格占据率一致度 `cellOccupancySim` + 轴对称性匹配度 `symSim`）与 25% 感知色块网格组成，颜色近似完全不影响结构通过，但任何零件坐标偏置、中央平台鼓包或镂空错位都会直接拉低总分并触发门禁否决。
   - **`overall.meanInternalEdgeSim`（0..1 或 `null`）是纯诊断旁挂字段**：前景交集内部的砖缝/纹理梯度分布相似度（Sobel 边缘密度按 8×8 网格比较），用来看「轮廓对上了但缝的纹理对不上」。它**不参与** `score` / `jointScore` / `structureSim` / `structuralGate`，也不影响退出码；`null` 表示全部视角都未计算（如只有 `fast` 粗扫）。权重仍是上面那五个，几何合计 0.95。
   - **观察清单 + 防锚定联动对账**：`node cli/brickkit.mjs check-observations examples/model.observations.json --model examples/model.brick.json --diff-report out/model-diff/report.json`，不仅核对候选零件数量区间（兼容 `count: [min,max]` 与 `min`/`max` 字段），还会交叉检验每条观察/决策所引用的 `evidence` 照片是否通过了视觉 `diff` 门禁——若引用的照片已崩溃，立即报 `obs-poisoned-evidence` error，强制推翻前人写错的零件锚定。
   - 机位存疑先标定：`node cli/brickkit.mjs calibrate examples/model.brick.json --photos examples/model.photos.json --photo <照片id> --dir <照片目录>`；`best.az` 与清单标注 `azimuth` 相差超过 15° 时，优先怀疑机位标注或模型整体朝向，而不是逐个改零件。
   - 达标后导出：同完整路径第 6 步。

### 完整路径（六步）

### 第 1 步：整理照片清单并检查机位完整性
1. 读取用户照片目录中的全部图片，可用 `photo-init` 自动提取智能主体框（`proposeSubject`）与机位推断初值：
   ```bash
   node cli/brickkit.mjs photo-init <照片目录> -o examples/model.photos.json
   ```
2. 识别/校准每张照片的方位角 `azimuth`（`0°` 正、`90°` 右、`180°` 背、`270°` 左）、俯仰角 `elevation` 以及是否为局部拆解照片（`interior` / `module` / `detail`），并运行检查：
   ```bash
   node cli/brickkit.mjs check-photos examples/model.photos.json --dir <照片目录> --pretty
   ```

### 第 2 步：检索 216 种精选零件（合并后 4,714 种）与颜色表
在动笔写模型前，先用 CLI 查清所需零件编号与真实尺寸（切勿猜测编号）：
```bash
node cli/brickkit.mjs catalog          # 列出 216 种精选零件（--all 含 4,714 种合并零件）
node cli/brickkit.mjs catalog 2x4      # 尺寸检索 (2x4, 4x2, 1x2x5p, h=3)
node cli/brickkit.mjs catalog --has-clips --has-side-studs # 连接器能力检索 (--has-clips/bars/side-studs/pins/holes/balls/sockets)
node cli/brickkit.mjs catalog snot     # 查侧凸点核心砖 (87087, 4733, 11211, 22885, 99206...)
node cli/brickkit.mjs catalog bracket  # 查正/倒转接支架 (99780, 99781, 99207, 36840...)
node cli/brickkit.mjs catalog hinge    # 查把柄与夹板 (48336, 60478, 63868 端头夹板, 60470, 44301...)
node cli/brickkit.mjs catalog wedge    # 查左右楔形机翼 (41769, 41770, 24299, 24307...)
node cli/brickkit.mjs candidates examples/model.brick.json --parent p1 --part 3023 # 枚举当前合法装配候选
node cli/brickkit.mjs colors           # 查 LDraw 颜色代码表
node cli/brickkit.mjs catalog-verify   # 用官方 LDraw 几何核对目录尺寸（硬冲突清单见 catalog/ldraw/README.md）
```
`catalog/ldraw/` 内置 LDraw 官方零件库素材镜像（目录引用零件 .dat 权威几何 + manifest + 核对报告，CC BY 2.0）；
核对零件真实外形与接口时优先查那里的官方几何，`catalog-fetch` 可重建/更新（详见 `catalog/ldraw/README.md`）。
**目录几何口径（2026-11-05 实测更新）**：`11211/3307/61678/47457/4740` 这 5 件**历史上曾是目录硬冲突**
（旧 `parts.json` 的尺寸与 LDraw 官方 .dat 不符，`catalog-verify` 报 hardError）。现已修复并通过核对：
`node cli/brickkit.mjs catalog-verify` 返回 `hardErrors: []`、`hardErrorsHandWritten: []`、`missingParts: []`（当前 4,714 件全部 verified；原 4,609 件基线未丢失，见 docs/phase33-catalog.md），
`catalog/ldraw/verification.json` 中 5 件均为 `ok: true`，但**偏差类型不同，建模时仍需注意**：

| 零件 | verification 状态 | 目录尺寸 | LDraw 实测 | 剩余风险 |
|---|---|---|---|---|
| `11211` | `protrudes` | 40×24×20 | 40×28×24 | 侧凸点**外伸**超出标称高度/进深，侧装件扣合后比目录尺寸更凸出 |
| `3307` | `stud-offset` | 120×48×20 | 120×52×20 | 凸点**高出** 4 LDU，叠放净高比标称多 |
| `61678` | `match` | 20×24×80 | 20×24×80 | 无偏差 |
| `47457` | `stud-offset` | 40×16×40 | 40×20×40 | 凸点高出 4 LDU |
| `4740` | `stud-offset` | 40×8×40 | 40×12×40 | 碗状件凸点高出 4 LDU |

即：**不再是硬冲突，可以正常引用**；但 `11211` 的凸点外伸、以及 `3307/47457/4740` 的 +4 LDU 凸点高度
在算净高与侧向包络时仍要按实测值留量，不要仅凭 `size`/`h` 字段断言零穿模。

### 第 3 步：自底向上、由内向外搭建无穿模骨架
1. 先搭建底座与中央核心骨架（Step 1 ~ Step 6），每写完一个模块就运行一次：
   ```bash
   node cli/brickkit.mjs validate examples/model.brick.json --seam-audit --motion-audit --pretty
   ```
2. 需要将侧甲、机翼或装饰件扣到核心砖上时，使用 `studs` 和 `snap` 获取精确无穿模坐标：
   ```bash
   # 1) 查看核心砖 p13 的所有可用凸点编号与世界坐标
   node cli/brickkit.mjs studs examples/model.brick.json p13 --pretty
   # 2) 计算将 2×6 板 (3795) 的第 4 号底孔扣到 p13 的第 2 号侧凸点上的精确坐标
   node cli/brickkit.mjs snap examples/model.brick.json --parent p13 --stud 2 --part 3795 --receptor 4 --pretty
   ```

### 第 4 步：物理与结构静态校验（零错误、零穿模、零假连通）
```bash
node cli/brickkit.mjs validate examples/model.brick.json --photos examples/model.photos.json --seam-audit --motion-audit --pretty
```
必须确保返回 `"ok": true`、`"errors": []`（零 3D 穿模、零悬空、步骤支撑顺序完全合法），
且结构审计的 6 个 code 全部为零：

| code | 级别 | 含义 |
|---|---|---|
| `seam-disconnected` | warning | 局部层带断连：侧面紧贴的两件在 ±6 片窗口内无跨缝件、只能靠远端绕行 |
| `vertical-through-seam` | warning | 共面垂直通缝：同一 `x=k` / `z=k` 平面连续 ≥6 片无跨接件 |
| `cantilever-single-stud` | warning | 单凸点悬臂：非地面子连通块只经 1 颗凸点连接 |
| `stud-intrusion` | warning | 凸点圆柱穿模：实心底面/侧面穿过未扣合的凸点包络（真径 0.28 格 / 高 0.45 片） |
| `hinge-overconstrained` | error | 同一 group 内 ≥2 处铰链非共线（容差 0.15 格） |
| `mech-collision` | error | `removable` 拔出路径 / 多 `groups` 同步运动的互撞 |

**两个审计旗标默认关闭是刻意的**：`test/core.test.mjs` 对基准模型（`deepEqual(warnings, [])`）与 cottage（`warnings` 恰好一条）有精确断言，默认开启会因新增 warning code 打破这两处回归门禁。因此 CLI 用 `--seam-audit` / `--motion-audit` 显式启用——**重建与验收场合必须显式打开**，不能因为默认不报就当结构没问题。
开关边界（逐条实测，不要记混）：
- `--seam-audit` 控制 4 个 warning：`seam-disconnected` / `vertical-through-seam` / `cantilever-single-stud` / `stud-intrusion`。
- `hinge-overconstrained` 是 **error 且不受任何旗标控制**：模型一写 `mechanisms[]` 就会判定（默认与开启 `--motion-audit` 结果一致）。
- `mech-collision` 是 **error 且必须 `--motion-audit`**：它只在「`removable` 拔出路径」与「多 `groups` 同步互撞」两处产生。
- `mech-clearance`（`hinge`/`slide` 的行程扫掠）是 error 且**默认开启**，属历史行为，不需要旗标。

### 第 5 步：无头渲染四向正交图并与实拍照片逐一比对
```bash
node cli/brickkit.mjs render examples/model.brick.json -o out/front.png --az 0 --el 5 --w 900 --h 1000
node cli/brickkit.mjs render examples/model.brick.json -o out/back.png  --az 180 --el 5 --w 900 --h 1000
node cli/brickkit.mjs render examples/model.brick.json -o out/left.png  --az 270 --el 5 --w 900 --h 1000
node cli/brickkit.mjs render examples/model.brick.json -o out/right.png --az 90 --el 5 --w 900 --h 1000
```
用视觉工具同时打开渲染图与对应角度的实拍图，逐项核对：
- 零件横竖朝向是否一致（例如机翼是水平外掠还是竖立、圆砖是竖立还是横伸）；
- 左右颜色是否镜像反了（记住 `--az 0` 正面图中 `-x` 在左、`+x` 在右）；
- 是否有任何零件边缘发生穿模或重影。

肉眼比对后追加数值闭环：`node cli/brickkit.mjs diff examples/model.brick.json --photos examples/model.photos.json --dir <照片目录> --out-dir out/model-diff --pretty`，**双门槛**——`overall.score ≥ 0.6` **且** `structuralGate.passed === true`；不达标按 `report.json` 逐张分数迭代模型后重跑（详见简单路径第 5 步）。

### 第 6 步：导出单文件 3D 查看器、A4 拼装图纸 PDF 与 LDraw 文件

新还原优先生成一份共用的装配计划。主体从有真实扣位的骨架起步，侧翼、支脚、屋顶等可分离部分在独立工位拼好后回装。普通步骤默认取 1–2 件，整组回装不重复取件。可在生成脚本里用 `b.autoStep({ guide: true })`，或在导出前用 `node cli/brickkit.mjs auto-step examples/model.brick.json --guide -o out/model.planned.brick.json`，后续校验和导出使用同一份计划。已有逐步审核的手工顺序可保留。

检查 `guideFallback`、`step-order`、`insertion-blocked` 和 `step-cantilever`。回退到支撑分步时，逐项核对模块、装入方向和封口顺序。打开 `--assembly-audit` 复核。`validate --motion-audit` 的 `stats.motionCoverage.unchecked` 列出未被转动声明覆盖的候选接口。按拆解照和视频确认是否能动、转轴、行程和联动时序。只声明拆卸无法验证合拢。对照首尾和中间姿态，试播待机、打断与复位。照片分数只反映已评分视角，隐蔽件和缺失细节需另核对。
```bash
node build.mjs
node cli/brickkit.mjs viewer examples/model.brick.json -o out/model.viewer.html
node cli/brickkit.mjs booklet examples/model.brick.json -o out/model.booklet.pdf
node cli/brickkit.mjs export-ldraw examples/model.brick.json -o out/model.mpd
```

---

## 三、参考文档
- [docs/乐高拼插与防穿模规范.md](docs/乐高拼插与防穿模规范.md)：5:2 几何定律、四大拼插铁律（含真实错缝咬合 Running Bond 与防假连通）、三大复杂机构范式、165 种零件分类表，以及错缝/通缝/机关扫掠的判据与自查清单
- [docs/数据格式.md](docs/数据格式.md)：`.brick.json` 与 `.photos.json` 字段定义；校验代码（含 `seam-disconnected` 等 6 个 opt-in 审计码）、`seamDiagnosis` 与 `meanInternalEdgeSim` 字段
- [docs/拍摄规范.md](docs/拍摄规范.md)：用户拍摄引导规范
