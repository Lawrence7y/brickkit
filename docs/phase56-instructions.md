# Phase 56C — 官方说明书图纸真值核对（第一组可重复参考测试：31099）

> 目标：用「真实 LEGO 官方说明书」逐步骤转录出的参考真值（ground truth）核对 BrickKit
> 模型在对应步骤的新增件（件数/颜色/外形/厚度/零件号/朝向），输出可解释的
> 命中/缺失/冲突/多余/未评，并严格区分「全模型」与「部分步骤」两种证据范围——
> **部分步骤真值绝不输出整机准确率**。这是第一组可重复、可离线、不分发原始资料的
> 说明书维度参考测试；第二套说明书按本文件 §3 的 fixture 格式接入即可。

## 1. 来源核验（不信任文件名）

| 项 | 值 | 核验方式 |
|---|---|---|
| 套装号 | **31099**（Creator 3-in-1） | pdfjs-dist 读第 1 页封面文本，含「31099 3 in 1」 |
| 分册内容 | **无桨替代飞机（Alternative Plane without Propeller；本册造型）** | 逐页目视：机翼/双垂尾/起落架结构，**封面与最后一步均无螺旋桨**；第 24 页起有整机图 |
| 变体标识 | `set.variant = 31099-alt-plane-noprop-6308553` | 与模型侧变体（meta.instructionsVariant 或 CLI --variant）纯字符串对照，跨变体不可比 |
| 版本区分 | 官方 31099 页另列：**6308554**（48 页带桨主模型）、**6308555**（36 页无桨替代飞机，封面造型与本册一致但文件摘要不同，非同一文件）、**6309240**（直升机） | 本地实测：6308555 为 6031762 字节，本册 5937243 字节，摘要不同；保留本册原文号 6308553 与原摘要，不宣称同一文件 |
| 册序号 | **未标注，不臆断** | 封面与页脚均无册序号，fixture `booklet: null` 并注明 |
| 文档号 | 6308553 | 第 36 页版权页文本「©2020 The LEGO Group. 6308553」 |
| 总页数 | 36（第 1 页封面、第 2–34 页为步骤 1–33、第 36 页版权） | pdfjs `doc.numPages` + 逐页文本层 |
| 文件摘要 | `sha256 = 9a6c01ef365083393497a79fc5d60d7d886e4c4cc5f5ed5e599442b5ab0df952`（5,937,243 字节） | `crypto.createHash('sha256')` 实测 |
| 官方出处 | lego.com/en-us/service/building-instructions/31099（官方公开说明书下载页） | — |

工作副本缓存于 `.tmp/p56-instructions/`（本机 `.tmp`，不入库、不分发 PDF 或渲染图）。
基线副本 `out/flight1215-v5/baseline/31099.pdf` 经上述摘要比对确认为同一文件。

## 2. 交付物

| 文件 | 说明 |
|---|---|
| `tools/bench-instructions.mjs` | 图纸核对工具（CLI + 纯函数导出，供测试注入） |
| `bench/fixtures/instructions/31099-steps-01-09.json` | 31099 第 1–9 步真值（连续 9 步、8 页，人工逐页转录） |
| `test/phase56-instructions.test.mjs` | 18 项测试：全命中/错色/错件/件号冲突/多余件/朝向/范围/缺页/来源不符/离线/CLI |
| `out/phase56/instructions/31099-example-report.json` | 对现有简化示例的实跑报告（输出限此目录） |

## 3. 真值 fixture 格式（`brickkit-instructions-gt/1`，第二套接入样本格式）

fixture 是纯 JSON，**绝不内嵌 PDF/图片字节**；只绑定摘要、页码、步骤与证据范围。

```jsonc
{
  "format": "brickkit-instructions-gt/1",
  "set": {
    "number": "31099",            // 必填，套装号（会与 PDF 封面文本交叉核验）
    "name": "…", "buildTitle": "…",
    "variant": "31099-alt-plane-noprop-6308553", // 强烈建议：造型变体唯一 id（跨拼法防误用对照）
    "variantLabel": "…",                          // 中文说明
    "relatedDocs": [{ "docNumber": "…", "pages": 48, "note": "同套装其它拼法/版本，非同一文件" }],
    "booklet": null,              // PDF 未标册序号时必须为 null，不得臆断
    "docNumber": "6308553"        // 可选，版权页文号（软核验）
  },
  "source": {
    "kind": "lego-official-pdf",
    "originUrl": "https://www.lego.com/…",   // 官方公开下载页
    "filename": "31099.pdf",
    "sha256": "<64 位十六进制>",   // 必填；给 --pdf 时实测比对，不符即致命错
    "pageCount": 36,              // 必填；离线时也用于静态页码越界检查
    "distributionNote": "PDF 不入库不分发，只存摘要"
  },
  "evidence": {
    "scope": "partial-steps",     // partial-steps | full-model（全册逐步转录才能填 full-model）
    "steps": [1,2,3,4,5,6,7,8,9],
    "pages": [2,3,4,5,6,7,8,9],
    "pageMap": [{ "step": 1, "page": 2 }, "…"],
    "transcriber": "…", "method": "…", "date": "实际转录日期",
    "confidenceNotes": "转录不确定性说明"
  },
  "steps": [{
    "step": 1, "page": 2,
    "calloutComplete": true,      // 本页零件清单是否完整转录；false 时模型多余件不计 unexpected
    "note": "…",
    "expects": [{
      "ref": "s1-plate210",       // 必填，全 fixture 唯一
      "count": 1,                 // 必填，≥1 整数
      "color": 272,               // 可省=不评色；LDraw 色号，须在 catalog/colors.json
      "footprint": [[10, 2]],     // 可省=不评外形；[w,d] 或多选取值（升序比对，rot 互换已考虑）
      "heightPlates": [1],        // 可省=不评厚度；板厚（1 板=1/3 砖高）
      "part": "3832",             // 可选，断言零件号（与 partAlternatives 互斥）
      "partAlternatives": ["24299", "24307"],  // 任一命中即可（手性对/别名链）
      "partCertainty": "shape-match",  // 不确定件号必须标 'assumed'；省略时默认 'shape-match'
      "orientation": "horizontal",// 可选 horizontal|vertical；vertical=侧装/横插（up≠'+y'）
      "orientConfidence": "high", // 声明 orientation 必填；high=硬校验，medium/low=仅 advisory
      "placements": [             // 可选，逐槽位置校验；长度必须严格等于 count
        { "at": [0, 0, 0], "rot": 0 },   // at=[x,z 格；y 片] 世界坐标；rot 可省（省略则不校验朝向角）
        { "at": [4, 0, 0], "rot": 90 }
      ],
      "placementBasis": "原点说明", // 可选 expect 级坐标基准；也可用夹具级 evidence.placementBasis；
                                    // 有 placements 时至少声明其一，否则报 placement-basis-missing
      "desc": "中文描述（页面证据摘要）",
      "connection": "连接/位置备注" // 纯转录备注，永不参与自动比对、永不计通过
    }]
  }]
}
```

要点（第二套转录必读）：
- **LEGO 步骤页不印零件设计号**。一切 `part` 断言都是「按目录外形最接近件」的推断：
  外形唯一吻合标 `partCertainty: "shape-match"`；近似/别名假设必须标 `"assumed"`
  （如 31099 垂尾：官方号 6253365 实为 35265/44661 别名链）。完全认不准就
  `part: null` 只给 `footprint`/`heightPlates`。
- 单件摆法看不准时（如同一清单混排平放/立放），`footprint`/`heightPlates` 给多选取值，
  不逐件硬断言；不确定性写进 `desc`/`confidenceNotes`。
- `evidence.date` 填实际转录日期（31099 fixture 为 2026-12-21，本组转录当日）。

## 4. 工具用法

```bash
node tools/bench-instructions.mjs <model.brick.json> --fixture <fixture.json> \
     [--pdf <说明书.pdf>] [--steps 1-9 | 1,4,5] [--out <report.json>] [--pretty] [--quiet]
```

- `--pdf` 缺省即**离线模式**：只用 fixture + 模型 + 目录核对（日常测试无需下载）。
- 给 `--pdf` 时用 pdfjs-dist（legacy）实测：sha256 摘要、页数、封面套装号、
  文号、每页步骤号文本。**摘要不符 / 页数不符 / 引用页越界 / 封面无套装号 → 致命错（退出码 2）**；
  文本层缺失类（文号/步骤号没检出）只降为 warning。
- 退出码：`0` 参评步骤全过；`1` 存在 miss/conflict/unexpected；`2` 用法或来源致命错。
- 报告缺省写入 `out/phase56/instructions/`。目录加载用仓库标准
  `mergeCatalogParts`（`test/catalog-merge.test.mjs` 门槛）。

## 5. 报告（`brickkit-instructions-bench/1`）与判定语义

每条 expect 按三轮贪心匹配：全字段命中 → `hit`；除颜色外命中 → `color-mismatch` 冲突；
除零件号外命中 → `part-mismatch` 冲突；仍不足 → `miss`（带 deficit 与最接近候选）。
`calloutComplete: true` 的步骤里未被任何 expect 消化的模型零件 → `unexpected`；
`calloutComplete: false` 时归入 `extrasNotEvaluated`（证据不全，不参与判定）。

- `verifiedFields`：该条 expect 实际被硬校验的字段清单。**`connection` 永不出现——
  连接说明只是转录备注，未核验项一律不计通过**。
- `partCertainty` 随报告快照透出（31099 fixture 实测 10 条 `assumed`），消费方可按确定性过滤。
- **颜色依据透出与颜色证据统计（向后兼容的增量字段，不改匹配语义）**：
  - 当 fixture 的 expect 带有颜色依据字段（`colorMatch` / `legoColorId` / `legoColorName` /
    `ldrawColorName` / `officialColor` / `colorBasis`）时，这些字段会**原样出现在该条 expect 的
    `expected` 快照里**（hits/misses/conflicts 一致），便于直接看出「落位色是不是官方色、是不是代色」。
  - 每步新增 `colourEvidence`、报告 `totals.colourEvidence`：
    `{ exact, proxy, unconfirmed, 'no-colour', matchedPieces }`。
    - `exact`：**落位色就是已记录的官方色**（夹具显式 `colorMatch:"exact"`，或带官方数字映射依据
      （`legoColorId` + `ldrawColorName`）且落位色与之相符）；
    - `proxy`：**建模代色**（`colorMatch:"proxy"`，或记录了 `officialColor.ldrawCode` 而落位色与之不同）；
    - `unconfirmed`：有颜色值但**没有可引用的官方依据**（含 `colorMatch:"third-party-cross"` 的第三方交叉认定）——
      **没有证据的颜色绝不算「原色」**；
    - `no-colour`：该期望本就没有颜色断言。
  - 统计**只计已精确匹配的件**：缺失（miss）与冲突（conflict）件既不计匹配，也不进任何颜色桶。
  - 该统计**独立于**逐件匹配、`overall`、跨步诊断与退出码：不改变任何既有判定，仅附加可解释信息。
  - 分级逻辑只看期望自身携带的依据字段，**不硬编码任何型号或套装**。
- 朝向：`orientConfidence: "high"` 进硬校验；medium/low 只产生 `orientation-advisory`，
  不影响 pass/fail。
- 范围：`scope: "partial-steps"` → `overall = null`（**部分真值不出整机准确率**），
  模型落在证据范围外的步骤进 `totals.modelStepsOutsideEvidence` / `unevaluatedModelSteps`；
  `scope: "full-model"` 且无未评件/额外步时才计算
  `overall = matchedPieces / (expectedPieces + unexpectedParts)`（按件计）。
- CLI `--steps` 过滤后证据范围收窄：任何图纸步骤被滤掉即降级为 `partial-steps`
  （报告 `fixture.scope` 与 `evidence.scope` 同步，`evidence.demotedByStepFilter=true`、
  `demotedFrom` 记录原口径），`evidencePages`/`pageMap` 随子集收窄，`overall=null`——
  全模型口径不允许被子集冒名。全模型未过滤但存在未评模型零件/额外步时，
  报告 `fullModelBlocked=true` 且退出码为 1（不得以 0 假装成功）。

### 5.1 确定性最大一对一匹配（精确优先，冲突在后）

逐步核对的匹配分两阶段，避免贪心错位（例：同件 3001 的红/蓝两条期望，模型只剩蓝件，
若红在前会把蓝件抢作「颜色冲突」，蓝反而 miss）：

1. **精确匹配阶段（全局）**：每条 expect 按 count 展开成槽位，与模型本步零件做
   全字段（件号/候选别名+颜色+脚印+厚度+高置信朝向）二分图**最大一对一匹配**
   （Kuhn 增广路）。增广顺序按候选广度升序（part=1、partAlternatives=n、同数按槽位序），
   结果确定；同基数平局优先满足受约束的需求。
2. **冲突归因阶段**：精确匹配最大化后，剩余件按 fixture 顺序归因：除颜色外全符 →
   `color-mismatch`；除件号外全符 → `part-mismatch`；仍不足 → `miss`（带 deficit 与最接近候选）。

统计严格分成 **ref 级**与**件级**两套、不得混用：

- ref 级（每条期望恰好一个结论，partial 的明细保留在 hits/misses/conflicts）：
  `expectedItems`、`hitItems`（凑满且全精确）、`partialItems`（有命中仍缺）、
  `conflictItems`（凑满但含冲突归因件）、`missItems`（零命中），
  恒等式 `hitItems+partialItems+conflictItems+missItems = expectedItems`；
- 件级：`expectedPieces`（Σcount）、`matchedPieces`（精确命中件）、`conflictPieces`（冲突归因件）、
  `unfoundPieces`（deficit 之和），
  恒等式 `matchedPieces+conflictPieces+unfoundPieces = expectedPieces`。

### 5.2 跨步缺件诊断（仅参考，不影响逐步 verdict）

部分图纸真值最常见的误差是「件对了、步骤放错」。报告附 `crossStepDiagnosis`：
把真值需求（仅限断言了件号/候选的 expect）× **整个模型**按「件号/候选 + 颜色」做
确定性最大一对一匹配，逐 ref 报告 `matchedPieces[{modelId, part, color, modelStep}]`、
`deficit`、`found: full|partial|unfound`。铁律：

- 本诊断**不影响任何逐步 verdict**，也**不输出整机还原率**（`purpose: "diagnostic-only"`）；
- 诊断内一对一，同一模型件不得被两条 ref 重复占用；
- 未断言件号的需求（如 31099 的 s4/s5 弧面件）列入 `unevaluatedRefs`，不参与；
- 31099 × 现有示例实测：26 件需求中可评 24 件，跨步找回 3 件
  （4073#wr1 找回 s1-roundplate 之一、24299/24307 双楔板找回 s9 两条），未找到 21 件。

### 5.3 变体标识与防误用（同套装不同拼法不可互打分）

同一套装常有多种拼法（31099 实测：6308554 带桨主模型 48 页 / 6308555 无桨替代飞机 36 页 /
6309240 直升机），还原质量**绝不可跨拼法报告**。机制：

- 真值侧：`set.variant` 声明造型变体唯一 id（缺失时 validateFixture 出 `variant-missing` warning）；
- 模型侧：模型独立元数据 `meta.instructionsVariant` **或** 显式 CLI `--variant <id>`（前者优先级低于后者）；
- 对照为纯字符串等值：不解析标题、不硬编码套装号；
- 结果三分：`comparable=true` 同变体可评分；`false` 跨变体不可比——`overall=null`、
  退出码 1、报告附原因，逐步/跨步诊断明细保留但**绝不算同造型得分**；
  `null` 无法判定（任一侧未声明）——全模型口径拒绝给 overall（`fullModelBlocked`），
  部分步骤口径保持逐条诊断但 overall 本就为 null。

### 5.3bis placements 逐槽位置校验（可选）

`expect.placements` 为可选数组，**长度严格等于 count**，每项 `{at:[x,y,z], rot?:0|90|180|270}`
（世界坐标：x,z 为格、y 为片，按夹具声明的固定坐标基准——expect 级 `placementBasis`
或夹具级 `evidence.placementBasis` 至少声明其一，否则 `placement-basis-missing` 非法）。语义：

- 匹配仍为**多件最大一对一精确匹配**，槽位 k 与 `placements[k]` 对齐，位置条件参与精确匹配；
- 未获精确匹配的槽位先逐槽归因 `placement-mismatch`（基础字段全符但 at/rot 不符的件，
  报告附槽号与双侧 at/rot 明细）——位置错误不被颜色错误掩浊；
- 之后剩余 deficit 仍走颜色/件号冲突回退：**完全同位同号的纯错色/纯错件依旧正确归因**；
- 命中带 `slotIndexes`（与 placements 下标对齐）；`verifiedFields` 记 `placements`
  仅当实际校验；`connection` 文字永不参与自动检查（模型侧支撑另测）；
- 跨步缺件诊断保持只按件号/候选+颜色，独立于 placements；
- 未设置 placements 时旧口径完全不变。

### 5.4 full-model 口径防虚报

`scope: "full-model"` 的 fixture 静态校验强制：步骤从 1 连续无漏（`full-model-gap`）、
无重复（`full-model-duplicate-step`）、逐步 `calloutComplete`（`full-model-callout-incomplete`）、
声明覆盖与实际一致（`declared-coverage-mismatch`），违者即 fixture 非法（退出码 2）。
即使 fixture 合法，模型存在真值范围外的额外步骤、或存在非整数/范围外 step 的模型件
（`totals.unevaluatedModelParts`）时，`overall` 强制为 `null` 并在 `overallNote` 说明——
**不得虚报整机通过**。合法全模型口径下
`overall = matchedPieces / (expectedPieces + unexpectedParts)`（按件计）。

## 6. 对现有简化示例的实跑（解读）

```bash
node tools/bench-instructions.mjs examples/31099-propeller-plane.brick.json \
  --fixture bench/fixtures/instructions/31099-steps-01-09.json \
  --pdf out/flight1215-v5/baseline/31099.pdf \
  --variant propeller \
  --out out/phase56/instructions/31099-example-report.json
```

示例模型为带桨主模型拼法（`--variant propeller`），与本册无桨替代飞机真值
**跨造型不可比**：报告 `variant.comparable=false`、`crossVariant=true`、`overall=null`、
退出码 1 并给出原因；逐步命中/缺失/冲突/未评诊断明细完整保留，但绝不算同造型得分。

当前结果（示例模型是他人维护的活动样本，步骤会继续调整，数字以最新报告为准）：
来源核验 4 项 fatal 全过；`scope=partial-steps`、`overall=null`；**变体对照=跨造型不可比**
（示例为带桨主模型拼法，与本册无桨替代飞机真值不可互打分，退出码 1）。参评 9 步均有差异
（典型：step1 期望 1×深蓝 2×10 板 + 2×深灰 1×1 圆板，示例为 1×浅灰 2×10 板 →
color-mismatch + miss；step4 期望橙色把手板+深天蓝弧面件，示例为轴孔砖+轴 → miss+unexpected）。
这正是预期结论：**该示例是「结构等价」实现而非逐步复刻，其 `step` 编号不能当官方步骤号用**；
示例模型本身不作为本组真值来源（另一代理仅在调整其拼装顺序）。

## 7. 测试

```bash
node --test test/phase56-instructions.test.mjs   # 23 项全过（含 skip 语义：无 PDF 时显式 t.skip）
node --test test/catalog-merge.test.mjs          # 目录合并门槛（本工具改用标准加载器后 13 项全过）
```

测试不读取、不分发任何 PDF/图片；真实 PDF 仅在本地存在时做可选 smoke（`t.skip`），
报告写入测试自建的 tmp 独立新文件，不覆盖交付物；来源核验逻辑用注入的 `pdfInfo` 单测覆盖。

## 8. 已知限制

- 零件号为外形推断（已在 `partCertainty` 标注），非官方清单逐件确认；
- 单件位置/连接方向除少数高置信朝向外不断言（步骤页等轴测图分辨率所限）；
- 部分步骤范围（步骤 1–9）之外的官方步骤尚未转录，整机官方 BOM 对账不在本组范围。
