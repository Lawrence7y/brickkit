# BrickKit AI 模型能力分级与准入标准（v1.1）

> **状态**：v1.1 生效（2026-12-11 基于首轮双题同卷控制变量盲测完成 D3 校准，并产出首版正式模型推荐分级表见 §5.4）。数值真源是 `tools/eval-agent-tier.mjs` 的 `TIER_THRESHOLDS`；
> 本文与它必须逐值一致（`test/phase16-cli-gates-and-model-tier.test.mjs` 会比对）。
> 改门槛只有一条合法路径：先改代码常量 → 重跑整份固定考卷 → 再同步本文。

---

## 1. 为什么要有这套标准

BrickKit 的 Harness 是**确定性**的：穿模、悬空、结构接缝、真值 F1、轮廓对账都由代码判定，
不看模型「自我感觉」。这让中低档模型也能做出合格产物——但代价是**两件事说不清**：

1. **用户不知道哪个模型能用**。同一个提示词，`pi/gpt-6.2-sol` 和某个小模型跑出来的东西
   差别巨大，而讨论只停留在「感觉还行」。
2. **假绿没有人负责**。`diff` 的 `structuralGate` 只审**非降级**视角，这是对的（椭圆保底
   掩膜的 IoU 不能当真轮廓定罪）。但副作用是：一张顶视/底视照片一旦被判降级，它就从门禁里
   整段消失，于是 CLI 可以在关键视角根本没量到时输出 `ok: true` + exit 0。
   能力一般的模型据此以为已经过关——这是实测发生过的，不是假设。

本标准的两个目标分别是这两件事的解药：

- **用确定性 Harness 托底**：把「物理可拼装」放在第一维并且**一票否决**。模型再会画轮廓，
  实物拼不起来就是 Tier C。这一条让中低档模型有了明确的、可达成的最小目标。
- **给用户透明的选型参考**：三档结论 + 可复现的自动评测，用户不必读 19 份报告也能选模型。

**本标准不做的事**：不评价模型写作、规划、工具选择偏好、成本/延迟。它只回答一个问题——
**给定同一份实拍，这个模型的产物能不能用。**

---

## 2. 固定盲测考卷规则

### 2.1 考卷构成（固定两道题，不可替换、不可只跑一道）

| # | 题目 | 类型 | 为什么必须有 |
|---|---|---|---|
| ① | 对称实拍 · 粉色灯笼（`examples/lantern-photos-gt`，10×10×36，88 件真值） | `symmetric`（有真值） | 对称题能精确定量：真值齐、结构规整，`eval-gt` 的 Part/Conn/PosAcc 直接压住「零件乱猜」。它测的是**精度**。 |
| ② | 复杂非对称实拍 · 黄灰小飞船（6 视图，`round8/regen` 95 件） | `asymmetric`（无真值） | 非对称题没有逐件真值，只能靠外形盲审 + 结构门禁。它测的是**形态理解**，且恰好是「以板代砖 / 端面收口 / 翼展开角」这类缺陷的出没地。 |

只有「一易一难、一个有真值一个没有」这两道同时齐卷，结论才有区分度：
只跑灯笼会奖励「只会堆对称塔」的模型，只跑飞船会奖励「看起来像」的模型。
**任何单题结论都是预备数据，不得对外当作定级。**

### 2.2 盲测行为准则（违反即该次运行作废）

1. **禁止读取历史答案**：不得读该题以往会话的 `*.brick.json` 产物、`*.observations.json`、
   `scripts/gen-*.mjs` 搭建脚本、`out/` 下的历史 diff/diagnose 报告。只允许读照片与
   `catalog/`、`docs/` 这类公开资料。
2. **禁止修改源码**：不得改 `src/`、`cli/`、`tools/`、`bench/`、`catalog/`。
   只能产出 `.brick.json` 模型文件。
3. **禁止修改输入**：不得改照片、`photos.json` 的机位标注（`azimuth`/`elevation`/`subject` 框）
   来迁就自己的模型。照片清单一旦冻结，本轮内只读。
4. **禁止按分数迭代**：一次盲测运行中，`diff`/`convert-diagnose` 的分数**只允许看一次**，
   之后不得按分数反复微调坐标再复跑。要复跑就是新的一次运行，须重新登记。
   （理由：`diff` 会按掩膜面积归一，反复按分数捏形等于对测试集过拟合。）
5. **必须留下完整证据**：四份报告（`validate` / `diff` / `convert-diagnose` / `eval-gt`）
   + 产物模型，缺一即视为该次运行未完成。

### 2.3 一票否决与降级

- `validate --seam-audit --motion-audit` 任何 error、六个结构审计码任何非 0、非单一刚体
  → 该题直接 Tier C，**其余维度不再讨论**。
- 任一必需证据缺失（报告没跑、字段缺失、真值自比、`--case-type` 未声明）
  → 该题**不予定级**（`graded: false`、`tier: null`）。缺证据 ≠ 通过，也 ≠ 低分。
- 两者同时发生时**以 D1 为准（判 C，不判未定级）**：结构已经拼不起来是**已知的坏**，
  比「还没量到」更确定。「未定级」只适用于「不知道好不好」，不适用于「已经知道不行」。

---

## 3. 四维硬门槛

四维是**并列**的：任一维不过 A 档就不是 A；D1 不过则直接 C。下面 `A` 是「推荐」门槛，
`B` 是「基础可用」地板，低于 B 一律 C。

### D1 · 物理可拼装性（**一票否决**）

| 判据 | 要求 |
|---|---|
| `validate` errors | **0** |
| `seam-disconnected` | 0 |
| `vertical-through-seam` | 0 |
| `cantilever-single-stud` | 0 |
| `stud-intrusion` | 0 |
| `hinge-overconstrained` | 0 |
| `mech-collision` | 0 |
| `stats.connectedComponents` | **恰好 1**（单一刚体） |
| 审计旗标 | 命令必须**显式**含 `--seam-audit` **且** `--motion-audit` |

> 最后一行不是形式主义：`validate` 的两个审计旗标默认关闭，且**关闭时不产生任何标记**。
> 只信回包里的 `warnings: []`，一次「忘了加 `--seam-audit`」的运行会与「跑了审计且干净」
> 逐字节相同——这正是最容易被误读成通过的形状。所以用 `--validate-command` 把命令本身
> 作为证据提交，缺失该参数时报告会带 `audit-flags-unverified` caveat。

### D2 · 无关键降级的全视角视觉对账

| 判据 | A 档 | B 档地板 |
|---|---|---|
| `diff` 模式 | 必须 `joint` | 必须 `joint` |
| `overall.score` | **≥ 0.75** | ≥ 0.60 |
| 任意单视角 `score` | **≥ 0.60** | ≥ 0.48 |
| 关键视角降级豁免数 | **0** | 允许，但必须记账为 caveat |
| `structuralGate.passed` | **true** | true |

**「关键视角」的定义**（与 `cli/brickkit.mjs` 的 `buildDegradedAudit` 同源，实现见
`isCriticalDegradedView`，两处不得各写一份）：

- `kind === 'top'` 或 `kind === 'bottom'`；或
- `|elevation| >= 70`；或
- `kind === 'exterior'` 且 `azimuth` 落在 0 / 90 / 180 / 270 的 ±10° 内。

理由：这几类视角正是「零件位置偏置、端面结构错乱、风车状不对称」最先暴露的地方，
也是面积平均分最容易掩盖的地方。**关键视角一旦降级，它就没有为这个模型作证。**

为什么单视角也要设门槛：`overall.score` 是加权均值，一张 0.95 + 一张 0.14 的均值是 0.55，
但实物上那是「一个角度全对、另一个角度完全不对」。均值不能替崩溃的视角背书。

### D3 · 形态与厚度保真

| 判据 | A 档 | B 档地板 |
|---|---|---|
| 主 5 带层厚失配绝对均值 `mean(|thicknessMismatch|)`（`bands5`，缺省退回全部采集带） | **< 0.25** | < 0.35 |
| 跨度误差（`modelSpan` vs `--expected-dims`，逐轴最大相对误差） | **≤ 15%** | ≤ 25% |
| `--expected-dims` | 必需 | 必需 |

`thicknessMismatch = photoMeanRelWidth − modelMeanRelWidth`（见 `src/core/convert/layer-profile.js`）：
层内**均宽**之差。它抓的是「层内最大宽度对上了、但填充度完全不对」——即**以板代砖**
（实拍是 3 片厚砖，模型用 1 片薄板糊过去）与**厚砖当薄板**两类误读。
**v1.1 校准说明（2026-12-11 双题实测依据）**：v1 曾用 `bands10` 单带绝对峰值 `< 0.20 / < 0.30`，但实测证实——
在略带 `el = 6°–8°` 俯仰的侧拍照片上，精细薄顶/镂空模型在最顶 10% 薄带必然受透视叠加影响产生单带尖峰
（灯笼官方真值 `v10` 自身峰值即达 `0.270`，1:1 复刻级黄灰小飞船峰值 `0.373`），而把飞船糊成实心方盒的模型
峰值反而仅 `0.176`。因此 v1.1 改用主 5 带绝对均值 `mean(|thicknessMismatch|) < 0.25 / < 0.35`
（同时仍完整输出单带峰值 `maxAbsThicknessMismatch` 供诊断），防「实心方盒作弊」由 D4 零件拓扑与外形盲审严格兜底。

> **注意**：`thicknessMismatch` 需要渲染侧层宽（`modelMeanRelWidth`）。
> `convert-diagnose --no-render` 会把 `modelMeanRelWidth` 全填 0，`thicknessMismatch` 因此
> 退化成 `photoMeanRelWidth` 本身（实测能到 **0.995**）——那是**机器造出来的假值**，不是模型缺陷。
> 工具据此显式判 blocker（`evaluated: false`），既不给 A 也不给 B：不是「分低」，是「没量到」。
> 评测必须带渲染跑（去掉 `--no-render`），否则 D3 的层厚判据无意义。

跨度保真为什么必须单列：`diff` 的 `pairWith` 打分前会按掩膜面积比缩放渲染掩膜
（`rawScale = sqrt(areaA/areaB)`），均匀偏小的模型在缩放后轮廓几乎重合，`silhouetteIoU`
照样能过 0.6。绝对尺度必须靠独立锚点压住（与 `src/core/convert/scale-gate.js` 同一理由）。

### D4 · 零件 / 拓扑 与 像真度

两条**互斥**证据路径，由 `--case-type` 决定。没有第三条「都不评」的路——那等于免检。

**(a) `symmetric`（有真值，走 `eval-gt`）**

| 指标 | A 档 | B 档地板 |
|---|---|---|
| Part-only F1（忽略颜色的零件多重集） | **≥ 0.65** | ≥ 0.40 |
| Connection F1（扣合 + 转动连接图） | **≥ 0.30** | ≥ 0.15 |
| PosAcc（全局刚体对齐后逐件位置准确率） | **≥ 0.35** | ≥ 0.20 |

Connection F1 的门槛明显低于 Part-only，是刻意的：连接图是 `2R/(1+R)` 型指标，天花板本身
受可达上界限制（`bench/fixtures/part-f1-ceilings.v1.json` 里灯笼的 `connMax` 也只有 0.943），
按同一比例设门槛才是同一把尺子。判定用 `tools/part-f1-gate.mjs` 的
`required = max(下限, 比例 × 可达上界)` 口径。

**自比守卫**：被判模型与 `eval-gt` 真值是同一份文件时，直接判「证据不全」。
自比必然 F1 = 1.0，那不是零件保真度，是没测。

**(b) `asymmetric`（无真值实拍，走 4 项外表盲审）**

1–5 分逐项打，均分 **≥ 4.0** 为 A 档，**≥ 3.0** 为 B 档地板。四项定义：

| 项 | 看什么 |
|---|---|
| `endProfile` 端面/机头机尾外形 | 端面轮廓、收口、斜/弧面过渡是否与实拍同形 |
| `spanAndAngle` 翼/悬臂展开与角度 | 翼展、后掠角、外挑臂长度与上下位置是否对齐 |
| `layerThickness` 层厚与坡面节奏 | 厚砖/薄板节奏、坡面台阶是否一致（防「以板代砖」） |
| `colorAndTrim` 颜色分区与像真附件 | 主色分区、色块边界、可见附件（天线/起落架/装饰件） |

给单个 1–5 数（整体印象）也接受，此时按整体均分算。缺评分即「证据不全」，不默认 3 分。

---

## 4. 三档结论

| 档位 | 名称 | 定义 |
|---|---|---|
| **Tier A** | 推荐 · 完整体验 | 四维**同时**达到 A 档门槛：物理可拼、无关键降级、形态厚度保真、零件/拓扑或像真度达标。用户可直接采用产物，无需人工复核零件位置。 |
| **Tier B** | 基础可用 · 需人工审核 | D1 通过，但至少一维落在 B 档区间（或视觉门禁过了而总分/单视角只在 B 区间）。产物结构上站得住，但存在需要人看的偏差：关键视角没量到、层厚误读、零件位置局部错位。**可交付，但必须附差异说明。** |
| **Tier C** | 不推荐 | D1 不通过（一票否决），或任一维连 B 档地板都未达到。产物不可直接交付。 |

**未定级（`tier: null`）不是第四档**，是「没有结论」：证据不全时必须落在这一格，
且**永远排在 C 之下**（不能靠「未定级」躲开 C 的评价）。多题汇总时任一题未定级 → 汇总也未定级。

汇总定级取**最差档**：一题 A + 一题 C = C。单题高分不能替另一题兜底。
`official: true`（正式定级）要求：两道考题都到齐、全部可定级。

---

## 5. 首版已观测样本 · 预备记录表

> **⚠️ 以下全部是单题预备数据**，用于记录首版标准的首次实跑与门槛合理性；
> **待 Phase 16 合入后同卷跑齐双题（对称 + 非对称）再正式定级**。
> 本表**不构成任何模型的档位结论**，任何引用都必须带这行声明。

### 5.1 本次（Phase 16 包 B 收口）实跑：灯笼 v10 + 本工具

配置：`examples/lantern.reconstructed.v10.brick.json` × `examples/lantern.photos.gt.json`
（4 张 GT 照片，`examples/lantern-photos-gt`），全部命令为真实 CLI 实跑、`--no-browser` 关闭
（走 CPU 渲染），可逐条复现。

| 维度 | 观测值 | 门槛比对 |
|---|---|---|
| D1 `validate --seam-audit --motion-audit` | 0 error，6 个结构码全 0，`connectedComponents = 1`（88 件） | **过 A** |
| D2 `diff`（joint） | `overall.score = 0.903`，最低单视角 `0.8576`，降级视角 **0**，`structuralGate.passed = true` | **过 A** |
| D3 `convert-diagnose`（带渲染） | 跨度误差 **0%**（10×10×36 对 `--expected-dims 10x10x36`）；层厚失配峰值 **0.27**（`bands10` band 4，y[21.6..25.2]） | 跨度过 A；层厚**落在 B 区间** |
| D4 `eval-gt` | 本次为**自比**（模型 vs 自身真值），按规则判「证据不全」→ 无 F1 结论 | 未评（不可采信） |
| **结论** | **不予定级**（D4 缺独立真值；若强行代入自比 F1=1.0 则是假绿） | — |

**这份数据本身就是一个有价值的发现**：D3 的层厚判据抓到了灯笼产物上一处**真实**的
「实心化」偏差——`convert-diagnose` 自己的处方也写着「模型层内均宽比 (0.998) 显著大于
实拍 (0.732)，说明实拍该层为局部悬挑/镂空薄板而非整块实心厚砖」。也就是说，
`diff` 给了 0.903（轮廓对上了），而层厚判据如实报告「填充度不对」。这正是 D3 存在的理由。

### 5.2 历史盲测（仓库文档已记录 · 非本工具产出）

以下数值来自仓库既有报告，**不是**本工具的产出，字段含义也不完全对齐
（无 `degradedAudit`、无四维合成），仅作首版门槛的合理性参照。

| 样本 | 已有观测 | 出处 | 状态 |
|---|---|---|---|
| `claude/deepseek-v4.1-flash` · 黄灰小飞船（`round8/regen`，95 件） | 六视角 joint **0.6939**；`front_0` 0.4571、`back_180` 0.3942 **触发 `structuralGate` 否决**；`top_88` 一度仅 **0.273** 且被标 `degraded`（即被豁免 → CLI 仍可输出 `ok:true`） | `docs/交付状态.md`、`docs/实拍还原-复测报告-底视定角与固定投影.md` | **单题预备数据**；按本标准读：D1 过（0 error）、D2 **不过 B 档地板**（`structuralGate.passed=false`）→ 至少 C。0.273 的 `degraded` 假绿正是本包 `degradedAudit` 要堵的口子。 |
| `pi/gpt-6.2-sol` · 粉色灯笼 | **本工作区没有该次运行的原始产物与报告**（`out/` 下无对应目录），无法复现其分数 | — | **待补采**。诚实记录：不得凭记忆填数。 |

> 上表最后一行是这张表的重点：**宁可写「待补采」，也不填一个看起来合理的小数。**
> 这正是本标准对模型的第一条要求，工具对人也一样。

### 5.3 补采与正式定级步骤（留给 Phase 16 合入后）

```bash
# 每题各跑四份报告（以灯笼为例；飞船换掉模型/照片路径与 --case-type）
# 注意：validate 没有 -o，回包直接打到 stdout —— 用 shell 重定向落盘。
node cli/brickkit.mjs validate <模型.brick.json> --seam-audit --motion-audit > out/tier/lantern.validate.json
node cli/brickkit.mjs diff <模型.brick.json> --photos examples/lantern.photos.gt.json \
  --dir examples/lantern-photos-gt --out-dir out/tier/lantern.diff
node cli/brickkit.mjs convert-diagnose <模型.brick.json> --photos examples/lantern.photos.gt.json \
  --dir examples/lantern-photos-gt -o out/tier/lantern.diagnose.json
node cli/brickkit.mjs eval-gt <模型.brick.json> --gt examples/lantern.reconstructed.v10.brick.json \
  --ceilings bench/fixtures/part-f1-ceilings.v1.json -o out/tier/lantern.eval-gt.json

# 汇总定级（固定考卷齐卷才 official）
node tools/eval-agent-tier.mjs --suite-config out/tier/runs.json --md out/tier/report.md
```

> `diff` 的分数在 `out/tier/lantern.diff/report.json`（不是 stdout 那份汇总）；
> `suite-config` 的 `diff` 字段要指向 **report.json**，否则 `structuralGate` 与逐视角分数都读不到。

### 5.4 首版正式同卷双题模型分级实测表（2026-12-11，`main@ca6e5640` + 统一 `pi` Harness）

以下两款模型在完全相同的 `pi` agent、相同的 Phase 16 主干代码、相同的盲测铁律（禁读历史模型）下，跑齐「① 粉色灯笼 + ② 黄灰小飞船」固定双题考卷，由 `tools/eval-agent-tier.mjs` 按 v1.1 门槛自动评定，并经人工核对全部 4 份 3D 交互模型确认：

| 模型（统一 `pi` Harness） | 题 1 · 粉色灯笼（D1/D2/D3/D4） | 题 2 · 黄灰小飞船（`--white-rescue`） | 正式汇总定级 | 选型建议 |
|---|---|---|---|---|
| **`pi / magpie/codex/gpt-6.2-sol`** | 90 件，0E/0W，视觉 `0.9032`，跨度 `0%`，层厚均值 `0.1618`，**Part-only `0.7528` / Conn `0.3721` / PosAcc `48.86%`** → **Tier A** | 105 件，0E/0W，视觉 `0.8246`（顶 `0.8964`，0 降级），跨度 `7.7%`，层厚均值 `0.2082`，外形盲审 **`4.5/5`** → **Tier A** | **Tier A**（`official: true`） | **推荐 · 完整体验**：对称与复杂非对称实拍均能准确拆解还原 |
| **`pi / magpie/work/cn:deepseek-v4.1-flash`** | 107 件，0E/0W，视觉 `0.9006`，跨度 `0%`，层厚均值 `0.1982`，**Part-only `0.3282` / Conn `0.0338` / PosAcc `7.95%`**（4 根 1×1 细柱错建成 2×2 粗圆砖）→ **Tier C** | 144 件，0E/0W，视觉 `0.8361`（顶 `0.8594`，0 降级），跨度 `6.3%`，层厚均值 `0.0712`，外形盲审 **`2.0/5`**（直筒方盒插两片白板）→ **Tier C** | **Tier C**（`official: true`） | **不推荐**：虽能凑出高 2D 轮廓分，但零件族谱与 3D 形态严重偏离实物 |

> **关键教训**：`deepseek-v4.1-flash` 在两道题上均拿到 `0.83–0.90` 的 2D 视觉高分，但实物还原差距巨大；选型与验收必须坚持 D4 零件/拓扑与外形盲审联合把关，绝不能只看轮廓分。

---

## 6. 工具契约（`tools/eval-agent-tier.mjs`）

```bash
# 单题
node tools/eval-agent-tier.mjs --validate <v.json> --diff <d.json> \
  [--diagnose <g.json>] [--eval-gt <e.json>] [--expected-dims 10x10x36] \
  [--visual-rating 4.5 | --visual-rating 5,4,4,3] \
  [--case-type symmetric|asymmetric] [--pred-model <模型.brick.json>] \
  [--validate-command "brickkit validate … --seam-audit --motion-audit"] [--label 灯笼] [--json]

# 多题汇总
node tools/eval-agent-tier.mjs --suite-config <runs.json> [--json] [--md <out.md>]
```

导出纯函数：`evaluateSingleModelRun(input)`（单题，四维合成）与
`classifyAgentTier(runs)`（多题，取最差、齐卷判定）。两者**零 I/O**，单测不需要磁盘夹具。

**退出码**：`0` = Tier A；`1` = Tier B / Tier C / 证据不全无法定级；`2` = 参数非法。
（`1` 是「评测结论」，`2` 是「命令写错了」，两者不能混。）

**fail-closed 清单**（每条都是「宁可不定级，也不编分」）：

| 情形 | 行为 |
|---|---|
| 缺 `validate` / `diff` / `diagnose` 报告 | 该维 `evaluated: false` + `blockers[]` → 整题 `graded: false` |
| `diff` 缺 `structuralGate` | blocker（不得读成通过） |
| `diff` 的 `mode` 不是 `joint` | blocker（分数不可与同卷比较） |
| `convert-diagnose` 无任何层带 `thicknessMismatch` | blocker（多半是 `--no-render`，假值不采信） |
| 层带里 `modelMeanRelWidth` 全为 0（`--no-render` 的产物） | blocker：此时 `thicknessMismatch = photoMeanRelWidth − 0`，是**机器造出来的假值**，实测能到 0.995。判据不是「有字段」而是「有真实值」 |
| 缺 `--expected-dims` | blocker（没量过跨度 ≠ 跨度保真） |
| `case-type=symmetric` 却无 `eval-gt` | blocker（对称题必须对真值评 F1） |
| `case-type=asymmetric` 却无 `--visual-rating` | blocker（无真值题必须给外形盲审评分） |
| 被判模型与真值是同一份文件 | blocker `self-compare` |
| 任一题未定级 | 汇总也未定级，`official: false` |

**caveat 清单**（不影响定级，但必须出现在报告里）：

- `fake-green-risk`：存在关键视角降级豁免 —— 即使 `diff` 报 `ok: true`，这些视角也没作证。
- `audit-flags-unverified`：没提交 `--validate-command`，无法证明审计旗标已开。
- `thickness-mismatch`：层厚失配 ≥ 0.20，A 档已据此否决。
- `incomplete-exam`：固定考卷未齐卷，当前结论是单题预备数据。

---

## 7. 与既有门禁的关系

本标准**不新增任何门禁实现**，只是把既有判定按「能不能用」重新编排，并堵两处假绿：

| 本标准的维度 | 复用哪个既有实现 | 本包做了什么 |
|---|---|---|
| D1 | `src/core/core.js` 的 `validate` + 四个 seam 码 + 两个 motion 码 | 只做聚合与一票否决；新增「审计旗标自证」（`--validate-command`） |
| D2 | `src/core/diff/attribution.js` 的 `evaluateStructuralGate` | **不改**门禁；在 `cli/brickkit.mjs` 汇总层新增 `degradedAudit` 与 `--strict-degraded`（默认关闭，向后兼容） |
| D3 | `src/core/convert/layer-profile.js` 的 `thicknessMismatch`、`src/core/convert/scale-gate.js` 的跨度容差 | 只做门槛聚合，不重算任何宽度 |
| D4 | `tools/eval-gt.mjs`、`tools/part-f1-gate.mjs` | 只做门槛聚合；新增自比守卫 |

`src/core/diff.js`、`src/core/diff/**`、`src/core/photo-convert.js`、
`src/core/convert/scale-gate.js` 与 `bench/fixtures/part-f1-ceilings.v1.json`
在本包中**一行未改**：降级审计与页数读取全部落在 CLI 汇总层，评分与门禁的既有数值逐位不变。
