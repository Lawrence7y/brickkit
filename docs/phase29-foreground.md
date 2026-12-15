# Phase 29：实拍前景分割的策略化改进（`policy: p29`）

> 状态：**可选、离线、显式开启**。默认 `v1` 的**算法与掩膜字节**、`method`/`maskPath`、降级判据没有变；
> 但 `stats`/`report` 是**加法字段**（新增 `policy`，以及 p29 专属、v1 下恒为 `null` 的诊断字段），
> 所以**报告的字节与历史版本不同**（报告 schema 字符串仍是 `auto-foreground-cli-report/1`，
> 读取方需按“忽略未知字段”处理）。只有显式传 `policy: 'p29'`（或 CLI `--policy p29`）时才走新策略。
> 产物掩膜仍然一律 `reviewed: false`——**本功能不替人签字**，评分公式与验收门禁也一行未改。

本轮只解决**照片分割**问题，不接手、不改建任何 3D 模型、不碰 `bench/`、`dist/`、原图、原清单。

> **修订记录**：本文在 Phase 29 交付后做过一次**证据复核**，更正了五处与实测矛盾的说法——
> (1) `proposeSubject()` 返回 `null` 的是 **3 张**而非 4 张；
> (2) `degraded` 由**分割自身 `reasons`** 决定，与 `reviewed:false` 是两层独立限制，并逐图列出原因码；
> (3) 顶视 +0.019 **不能**归因为“弱颜色证据”（它 `strongEvidence=true`，差异只来自细脊救援），
> 现已列出逐图 `evidence`/`thinRescue` 与救援像素的实测色差；
> (4) 默认 `v1` 的**报告字节已变**（加法字段），只有掩膜字节与 `method` 没变，显式/隐式 v1 掩膜一致 ≠ 与历史版本一致；
> (5) `see-through` 的 `frame` 探针是**包围矩形覆盖率**（真值在该矩形里只覆盖 0.396，注意这不是数学上限，预测可以超过），不是“框体保留率”。
> 同时把实拍对照逻辑从被忽略的 `out/` 脚本提升为 `tools/phase29-compare.mjs`（只读、参数化、JSON stdout），
> 新增 4 个通用测试（`[P29-TOOL1..4]`）覆盖它。

---

## 1. 结论（先给数字）

四类失败各自有一张**逐像素精标**的自造夹具（真值由几何图形直接给出）：

| 夹具 | 目标失败类型 | v1 IoU | p29 IoU | 差值 |
|---|---|---|---|---|
| `white-light` | 白底浅色件（ΔE≈4~8）+ 软底影 + 2px 浅色细翼 | 0.061 | **0.950** | **+0.889** |
| `shadow-dark` | 灰桌面 + 强投影（×0.60）+ 投影内深色件与中灰主体 | 0.500 | **0.837** | **+0.336** |
| `thin-wing` | 白纸底 + 强色主体 + 2px/1px 细翼 + 2px 竖向透景缝 | 0.955 | **0.999** | +0.044 |
| `see-through` | 浅色镂空框（粗框中心正好落在孔里）+ 三个大透景孔 | 0.510 | **0.924** | **+0.414** |
| **均值** | | **0.5067** | **0.9273** | **+0.421** |

最关键的一条不是均值，而是**改前那两行是坏在同一个机制上**：`dropBackgroundLikeClusters` 用
**绝对色差阈值 `minSep = 7`** 整簇丢弃「颜色接近背景」的前景簇，而白底浅色件的零件簇与背景簇只差
2.9~4 ΔE，于是**零件自己的主导颜色簇被整簇丢掉**，只剩深色小配件当“前景”——
`white-light` 的前景只剩 0.7%、两条细翼保留率 0/0，**却报 `degraded: false`、`confidence: 1.0`**。
这就是本轮要修的两个东西：**证据被绝对阈值抹掉**，以及**抹掉之后还报高置信**。

`see-through` 是同一根因的另一面：粗框中心落在**孔里**，框中心采样学到的全是背景色，五簇全被丢弃
（`foreground-model-degenerate`），实测前景 0.2%。

---

## 2. 改了什么（六个机制，全部由本图自己的分布驱动）

| 机制 | 在哪 | 解决什么 | 关键判据 |
|---|---|---|---|
| **证据强度分诊** | `buildP29ForegroundStage()` | 强色场景沿用原颜色模型（不倒退）；弱色场景才启软证据 | `devDominant = 主导前景簇到最近背景簇的 Lab 距离`；`≥ strongSep(12)` → 走原 `dropBackgroundLikeClusters` + 原 Otsu 屏障 |
| **软证据前景模型** | `softForegroundModel()`（model 层） | 替代“绝对色差整簇丢弃”：颜色接近背景的簇不再被丢掉，而是按 `penalty_c = penScale·exp(−(dev_c/devScale)²)` 加逐簇偏置，交给空间证据裁决 | `penScale=2.0`、`devScale = max(2, 0.6 × median(dev))`、丢弃仅剩“占比 < 1.5% 的噪声簇” |
| **屏障阈值按证据标定** | 同上 | 全局 Otsu 在重尾分布上会被几条极强边抬高（white-light 实测 **10.0**，而零件边界只有 **3.22** ΔE），零件内部被背景先验压死 | `cut = min(otsu, max(shadingFloor, 0.5 × devDominant))`，`shadingFloor = max(2, 全图非零梯度中位数)` |
| **框中心扩样** | 同上 | 镂空/笼状结构的粗框中心是孔，只取框中心会把背景学成前景色 | 框中心所有簇的分离度最大值 `< 3` 时，把框内 `barrier ≥ shadingFloor` 的像素也并入前景取样 |
| **细脊救援** | `rescueThinRidges()`（region 层） | 1~2px 浅色细翼/细杆被成对项平滑掉（实测保留率 0/0） | 只在框内、`barrier ≥ shadingFloor`、与**局部背景中位色**差 ≥ 3 ΔE、翻转后连通组厚度 `2·面积/周长 ≤ 4` 才保留；总量超 15% 时整组不执行并报 `capped` |
| **诚实性闸门** | `extractAutoForeground()` | 改前那种“几乎全丢还报 conf=1.0” | `subject-box-empty`（粗框内前景覆盖率 < 5% → 降级）、`color-separation-weak`（主导簇 < 6 ΔE → 降级且 conf ≤ 0.45） |

三处“看似更聪明”的做法**没有采纳**，因为实测变差（记录在此以免后来者重犯）：

1. **把框内 `bgCost` 高分位像素并入前景取样**（v1 注释里已有记录）：会让阴影进入前景模型；
2. **对称边缘图（四邻取最大梯度）代替 `labGradient`**：实测 `white-light` 从 0.95 掉到 0.70，且并不能修复
   `t5-light-on-light`，因此不改公共梯度口径；
3. **`devPx`（到最近背景簇中心距离）当救援的色差判据**：白底浅色件的细翼 `devPx` 只有 ~0.8（背景簇覆盖了整段
   明暗范围），会把细翼全部挡掉——所以救援改用**局部窗口背景中位色**，才不会被“背景的明暗跨度”骗到。

---

## 3. 没改什么（边界逐条列出）

- **默认策略（同一版本内）**：不传 `policy` → `v1`；显式 `policy:'v1'` 与不传的**掩膜逐字节一致**
  （新增测试 `[P29-C1]` 钉住 sha256 相等；`maskPath`/`method` 仍是 `auto-foreground/lab-gmm-icm`）。
  这条**不是**“与历史版本逐字节相同”的断言：历史报告里没有 `policy` 等加法字段，报告字节必然不同；
  掩膜字节一致的前提也是同图、同参数、同工作高度。
- **掩膜契约**：`reviewed: false`、`sha256` + `photoSha256` 双绑定、落盘后 `loadExternalPhotoMask()` 回读自检、
  `af-photo-changed` 换图拒绝、`--force` 才放行——全部沿用，`generateAutoForegroundMasks()` 只是多接一个 `policy`。
- **降级策略**：`degraded` / `undecidable` / `crop` 的既有判据与门槛一个都没调；p29 只**新增**两条更严的闸门。
- **报告 schema 字符串**：仍是 `auto-foreground-cli-report/1`；但**字段集合变了**（纯加法：
  `policy`、`params.policy`、逐图 `policy`，以及 `stats.priorCut`/`stats.evidence`/`stats.thinRescue`/
  `stats.boxCoverage` 这些 p29 专属、v1 下为 `null` 的字段）。因此**报告字节与历史版本不同**，
  任何“报告逐字节未变”的说法都是错的；掩膜字节才是没变的那一层。
- **评分/阈值/bench/dist/原图/原清单**：一行未改。

---

## 4. 精标夹具与反例（可重复、确定性）

文件：`src/core/photos/auto-foreground-fixtures.js`（**仅供测试/评估，算法从不引用**）。
生成完全确定性（xorshift 固定种子 + 整数步长），光照/投影施加在**全部像素**上（零件与背景同乘），
否则会人为制造/掩盖边界对比度。

| 夹具 | 尺寸 | 真值/探针 | 断言方向 |
|---|---|---|---|
| `white-light` | 320×240 | body / leftWing / rightWing / darkAnchor / **shadowOnly** | keep ×4，shadowOnly = leak |
| `shadow-dark` | 320×240 | darkPart / body / lightRail / **shadowOnly** | keep ×3，shadowOnly = leak |
| `thin-wing` | 320×240 | body / wing2(2px) / wing1(1px) / **slit(2px 透景缝)** | keep ×3，slit = leak |
| `see-through` | 320×240 | `frame`（框的**包围矩形**，含三个孔）/ **hole1..3** | frame = 矩形内覆盖率（真值覆盖率 0.396，非上限），孔洞 = leak |
| `neg-no-subject` | 320×240 | body | 必须 `subject-missing` + 降级 |
| `neg-full-frame` | 320×240 | body | 必须 `subject-full-frame` + 降级 |
| `neg-all-background` | 320×240 | boxOnly | 必须降级；p29 新闸门必须报 `subject-box-empty` |
| `neg-border-crop` | 320×240 | body | 必须报 `foreground-touches-border` 且 `crop.suspect`、`sides=[right]` |
| `neg-cluttered-ring` | 320×240 | body | **不得**假警报（环带杂物但主体可用 → 不许报降级） |
| `t5-multi-bg` | 240×180（副本） | body / wings / hole / legs | 强色场景：p29 不得比 v1 差 |
| `t5-light-on-light` | 240×180（副本） | body / wings / hole | 弱色场景：p29 必须救回细翼且不填孔 |

`t5-*` 两张是 `test/general-foreground.test.mjs` / `docs/auto-foreground.md` §5.2 场景的**同几何副本**
（240×180、无光照、无噪点），因此它们的数字可以直接与文档既有数字并排比较：在 height=160 下
v1 复现 **0.843 / 0.603**，与 §5.2 表格逐位一致——这证明副本没有走样。

---

## 5. 前后对照（一致口径）

### 5.1 四类目标（1:1，掩膜与真值同分辨率）

| 夹具 | 指标 | v1 | p29 |
|---|---|---|---|
| `white-light` | IoU | 0.061 | **0.950** |
| | body 保留 | 0.068 | **0.949** |
| | 左/右细翼保留 | 0 / 0 | **1.000 / 1.000** |
| | 投影泄漏 | 0 | 0 |
| | 细脊救援像素 | — | 278 |
| | 降级原因 | 无（conf=1.0，**错**） | `color-separation-weak`（conf=0.45） |
| `shadow-dark` | IoU | 0.500 | **0.837** |
| | body 保留 | 0.215 | **0.868** |
| | darkPart / lightRail | 1.000 / 0.000 | 1.000 / **0.974** |
| | 投影泄漏 | 0 | 0.019 |
| | 降级原因 | 无（conf=1.0） | `color-separation-weak`（conf=0.45） |
| `thin-wing` | IoU | 0.955 | **0.999** |
| | wing2 / wing1 保留 | 0.000 / 0.000 | **1.000 / 1.000** |
| | 透景缝泄漏 | 0 | 0 |
| | 降级原因 | 无 | 无 |
| `see-through` | IoU | 0.510 | **0.924** |
| | `frame` 探针＝框**包围矩形**内前景覆盖率（矩形含三个孔；真值在该矩形里只覆盖 0.396——这是**真值覆盖率，不是上限**） | 0.202 | **0.401** |
| | hole1/2/3 泄漏 | 0 / 0 / 0 | 0 / 0 / 0.064 |
| | 降级原因 | `foreground-model-degenerate`（conf=0.5） | `color-separation-weak`（conf=0.45） |

> **`frame` 这个探针名容易误读**：它的矩形 `[96,58,236,176]` 把中间三个透景孔也算进去了，而真值在矩形内
> 只覆盖 **0.396**（6544/16520 px）。所以 0.401 不是“框体保留率”，而是“框的包围矩形里被判为前景的比例”。
> **0.396 是真值覆盖率，不是数学上限**：预测完全可以把孔像素也算成前景而超过它——p29 的 0.401 就是这样，
> 超出的部分正是被误判成前景的孔像素（见 hole3 泄漏 0.064）。反过来，覆盖率低于 0.396 也不必然意味着
> 框体缺失（可能是框体被判细了）。判“框有没有检出来”要看 IoU 与孔洞泄漏，不要单看这个覆盖率。

**注意 `white-light` 的 `degraded` 变红不是退步**：p29 把这张掩膜判成“颜色证据不足、靠几何先验得出”，
confidence 从 **1.0 压到 0.45**。改前那份掩膜只覆盖 0.7% 前景却自称 conf=1.0，才是真正的欺骗。

### 5.2 T5 两张副本（height=160，与 `docs/auto-foreground.md` §5.2 同口径）

| 场景 | 指标 | v1 | p29 |
|---|---|---|---|
| `t5-multi-bg` | IoU | 0.843 | 0.843（**本张零变动**：强色证据 → 沿用原颜色模型，且救援 0 命中） |
| | 细翼 | 0.500 / 0.513 | 0.500 / 0.513 |
| | 孔洞泄漏 | 0.141 | 0.141 |
| `t5-light-on-light` | IoU | 0.603 | **0.717** |
| | 左/右细翼 | 0.000 / 0.040 | **0.987 / 0.996** |
| | 孔洞泄漏 | 0.269 | **0.000** |
| **均值** | | **0.7228** | **0.7797** |

`t5-multi-bg` 的“零变动”是**掩膜 sha256 完全相同**（`strongEvidence=true`、`thinRescue.added=0`，与 v1 同路径）；
`t5-light-on-light` 的掩膜不同（`strongEvidence=false`，救援加入 321 px），因此它确实走了新策略。

### 5.3 反例（必须保持降级）

| 夹具 | v1 降级 | p29 降级 | p29 原因码 |
|---|---|---|---|
| `neg-no-subject` | ✅ | ✅ | `subject-missing`, `color-separation-weak` |
| `neg-full-frame` | ✅ | ✅ | `subject-full-frame`, `color-separation-weak` |
| `neg-all-background` | ✅ | ✅ | `foreground-collapsed`, `boundary-unverifiable`, **`subject-box-empty`**, `color-separation-weak` |
| `neg-border-crop` | ✅ | ✅ | `foreground-touches-border`（`crop.sides=[right]`） |
| `neg-cluttered-ring` | ❌（= 不报坏） | ❌（= 不报坏） | — |

5 张里 4 张必须降级、1 张不得假警报——**两种策略完全一致**，说明改进不是靠放宽门禁换来的。

### 5.4 实拍同图对照（本机现成六面机甲，**参考掩膜是人工粗多边形**）

**怎么跑**：`node tools/phase29-compare.mjs <photos.json> --dir <照片目录> [--proposed-subject] --deterministic`
（只读、输出 JSON 到 stdout）。本节数字就是该命令在
`out/astra-ab/raw/six.photos.json` + `out/astra-ab/photos/` 上的输出；参考掩膜是该清单里
`reviewed:true / coarse-polygon` 的六张，文件也在同一目录，故不需要 `--ref-dir`。
**这不是“准确率”**：参考掩膜是人工粗描多边形，IoU 只用于两条链路的**同口径对照**。
工具会在 `warnings[]` 里对每张 `method: "coarse-polygon"` 的参考掩膜写一条 `ref-coarse`，
并在顶层 `note` 里说明同一件事——避免下游把 `iouVsReference` 当成分割正确率。

| 照片 | 视角 | coarse-IoU v1 | coarse-IoU p29 | 差 | `evidence.strongEvidence` | `thinRescue.added` | p29 掩膜与 v1 相同？ |
|---|---|---|---|---|---|---|---|
| 1792833393279 | az0/el7 | 0.306 | 0.306 | 0 | true（domDev 27.9） | 0 | 是（mask sha 相同） |
| 1792833393249 | az270/el10 | 0.547 | 0.547 | 0 | true（domDev 40.0） | 0 | 是 |
| 1792833393211 | az180/el10 | 0.138 | 0.138 | 0 | true（domDev 20.3） | 0 | 是 |
| 1792833393309 | az90/el7 | 0.349 | 0.349 | 0 | true（domDev 17.7） | 0 | 是 |
| 1792833393176 | 顶视 | 0.595 | **0.614** | +0.019 | **true**（domDev 14.7） | **2630** | 否 |
| 1792833393126 | 底视 | 0.286 | **0.697** | **+0.411** | **false**（domDev 9.8；priorCut 4.883 vs barrierCut 10.63） | **3943** | 否 |
| **均值** | | 0.370 | **0.442** | **+0.072** | | | |

（上表是 `--proposed-subject` 口径。本批 `proposeSubject()` 对 **3 张**返回 `null`
——`1792833393211`/`1792833393176`/`1792833393126`，即 `subjectSource: "proposed-null"`；
这 3 张沿用清单里的 `[0,0,1,1]` 整幅框，另 3 张用提议框。若全部沿用整幅框，均值是 0.269 → 0.341，
同样 **2 胜 0 负 / 4 平**。两种口径的 JSON 都在 `out/orca-phase29/compare-*.json`，
可用 `tools/phase29-compare.mjs` 重新生成。）

**四张“零变动”是路径相同，不是“被修好了”**：它们 `strongEvidence = true`、`thinRescue.added = 0`，
p29 与 v1 走的是同一条颜色模型路径，掩膜 **sha256 完全相同**（不是“差不多”）。

**改进分别来自哪个机制（按实测，不按推断）**：

- **顶视 `1792833393176`（+0.019）**：`strongEvidence = true`，屏障阈值与颜色模型都与 v1 相同，
  差异**只来自细脊救援**（`thinRescue.added = 2630`，`maskSha256` 不同）。所以**不能**把它归因为“弱颜色证据”。
- **底视 `1792833393126`（+0.411）**：`strongEvidence = false`，`priorCut 4.883 < barrierCut 10.63`（阈值被按证据压低），
  且 `thinRescue.added = 3943`——两个机制同时在场。

**救援救回的像素有没有对应的颜色证据**（`out/orca-phase29/rescue-color.json`，用“救援开/关”的掩膜差集近似）：

| 照片 | 差集像素 | 与局部背景中位色的 Lab 距离 中位/p10/p90 | ≥3 ΔE 占比 | ≥6 ΔE 占比 | 与最近背景簇距离 中位 | ≥1 ΔE 占比 |
|---|---|---|---|---|---|---|
| 1792833393176 | 3896 | 4.14 / 1.08 / 8.80 | 0.762 | 0.253 | 12.33 | 1.000 |
| 1792833393126 | 2225 | 5.23 / 3.28 / 11.64 | 0.973 | 0.388 | 12.49 | 0.996 |

即：被救援加入的像素**不是与背景同色**（中位 4~5 ΔE，绝大多数 ≥3 ΔE，与背景簇距离中位 12 ΔE）。
但**色差只能说明“这些像素不像背景”，不能说明“它们属于前景零件”**：救援本身的判据就是
“被真实边界包围 + 与局部背景中位色不同”，所以这里测到色差是**判据的必然结果**，不是独立的前景证据；
它也不能用来证明救回的像素位置正确。

按实测说话，这两张**都没有触发 `color-separation-weak`**：顶视与底视的 `confidence` 实测均为 **0.5**，
来源是既有规则 `degraded → conf ≤ 0.5`（两张都因 `subject-full-frame` 等降级），而不是本策略的 0.45 封顶。
本策略的 0.45 封顶只出现在夹具 `white-light`/`shadow-dark`/`see-through` 那种“主导簇 < 6 ΔE”的情形（见 §5.1）。

**`degraded` 与 `reviewed` 是两件事，不能混说**：

- `degraded` 由**分割自身**的 `reasons` 决定，逐图不同（上表口径）：

  | 照片 | p29 `reasons` | 说明 |
  |---|---|---|
  | 1792833393279 / 1792833393249 / 1792833393309 | `foreground-touches-border` | 提议框下模型仍压到画面边缘，掩膜在出画侧被截断 |
  | 1792833393211 | `subject-full-frame` | 整幅框：框外没有背景环带，位置先验失效（该视角前景没有压到边框） |
  | 1792833393176（顶视）/ 1792833393126（底视） | `subject-full-frame`, `foreground-touches-border`, `ring-leak` | 整幅框让环带退化成画面四周 2% 的边框带（`buildSeedRegions` 的 ring 兜底），而这两张的模型压到边框 → 边框带被判成前景，于是同时报 `foreground-touches-border` 与 `ring-leak` |

- `reviewed: false` 是**另一层**限制：`auto-foreground` 产出的每张掩膜都恒为 `reviewed:false`，
  `loadExternalPhotoMask()` 因此对它降权，`part-visual` 这类读取方会把整视角 fail-closed 成 `unknown`。
  即使某张掩膜的 `degraded` 是 `false`，**`reviewed:false` 仍然会挡住它进入正式验收**——
  这两条闸门独立生效，不能互相代替。

### 5.5 性能（本机，串行）

| 批次 | v1 | p29 | 来源 |
|---|---|---|---|
| 六面实拍（384×512，整幅框） | 3.72 s | 7.06 s（≈1.9×） | `tools/phase29-compare.mjs`（`summary.v1TotalMs` / `p29TotalMs`） |
| 六面实拍（384×512，`--proposed-subject`） | 3.70 s | 6.50 s（≈1.8×） | 同上 |
| 11 张精标夹具（320×240 与 240×180，逐张分割合计） | 2.43 s | 3.74 s（≈1.5×） | `out/orca-phase29/phase29-eval.mjs` → `eval.json` 逐图 `elapsedMs` 求和 |

增量主要来自细脊救援的窗口扫描（只在框内、且只扫 `barrier ≥ shadingFloor` 的像素）。
`v1` 的性能结论（docs/auto-foreground.md §5.4）不受影响。
（耗时是本机单次实测，受负载影响；`--deterministic` 会把所有耗时从输出里去掉，便于逐字节比对。）

---

## 6. 复现命令

### 6.1 合成精标复现（只靠仓库内文件，不依赖 `out/`）

```bash
# 全部回归：默认策略 v1、p29 策略、CLI 契约、夹具对照、新工具
node --test test/general-foreground.test.mjs test/general-foreground-cli.test.mjs test/phase29-foreground.test.mjs
```

`test/phase29-foreground.test.mjs` 会在临时目录里**现造** 11 张精标夹具并逐项断言 §1/§5.1–5.3 的数字，
不读取 `out/` 下的任何产物；上表的“11 张夹具”耗时也从这里可复现（各用例自带断言）。

### 6.2 实拍同图对照（通用工具，接受任意清单与照片目录）

```bash
# 两策略同图对照，JSON 打到 stdout；参考掩膜取清单里 photos[].foregroundMask（缺失则 iouVsReference=null）
node tools/phase29-compare.mjs <photos.json> --dir <照片目录> [--ref-dir <参考掩膜目录>] \
  [--height 512] [--photo-ids a,b] [--proposed-subject] [--deterministic] [--pretty]

# 本机六图（参考掩膜是人工粗多边形，不是真值）
node tools/phase29-compare.mjs out/astra-ab/raw/six.photos.json --dir out/astra-ab/photos \
  --proposed-subject --deterministic > out/orca-phase29/compare-proposed.json
node tools/phase29-compare.mjs out/astra-ab/raw/six.photos.json --dir out/astra-ab/photos \
  --deterministic > out/orca-phase29/compare-manifest.json

# 重复性：同一输入两次运行，`--deterministic` 下 stdout 应逐字节相同
node tools/phase29-compare.mjs <photos.json> --dir <照片目录> --deterministic > a.json
node tools/phase29-compare.mjs <photos.json> --dir <照片目录> --deterministic > b.json
cmp -s a.json b.json && echo repeatable
```

工具是**只读**的：不写掩膜、不写清单、不复制照片；输出不含图像数据。

输出与失败语义（`tools/phase29-compare.mjs` 的契约）：

- **只给 basename**：`sourceManifest` / `photoDir` / `refDir` / `photos[].file` 都是 basename，
  不输出本机绝对路径（`--pretty` 也一样）；错误信息里的路径同样只用 basename。
- **参考掩膜缺失** → 该图 `referenceMask:null`、`iouVsReference:null`，只记**一条** `ref-missing` 警告（不算失败）。
- **参考掩膜损坏**（不是可解码图片）→ 记 `failed[] = {code:"ref-corrupt"}`，该图 `iouVsReference` 置空，
  **其余图片继续跑**，进程 exit 1；分割指标（`maskSha256`/`fgRatio`/…）仍然照常给出。
- **照片文件缺失/读不到** → 一条 `failed[] = {code:"photo-unreadable"}`，该图两策略都不跑；
  **照片字节解不了**（不是图片）→ 两策略各一条 `failed[] = {code:"extract-failed"}`。两种都 exit 1；
  汇总的耗时只累加**成功项**，不会出现 `NaN`。
- **汇总只统计配对**：`summary` 的均值/胜负只取“两策略 `iouVsReference` 都是有限数”的图，
  因此坏参考、缺参考、分割失败的图都不会污染均值或胜负计数。

照片本身不在仓库里，本节只引用文件名与指标，**不收录任何私有照片**。

### 6.3 CLI 显式跑新策略（产物 `reviewed:false`，路径门禁与 v1 完全相同）

```bash
node tools/auto-foreground.mjs <photos.json> --dir <照片目录> --out-dir out/p29-masks \
  --out-manifest out/p29.photos.json --report out/p29-report.json --policy p29 --quiet
```

### 6.4 `out/orca-phase29/` 是**本地额外产物**，不是复现前提

该目录被 `.gitignore`（`out/`）忽略，里面的 `phase29-eval.mjs`、`real-compare.mjs`、`analyze-rescue.mjs`、
`eval.json`、`compare-*.json`、`rescue-color.json`、`fixtures/` 都是我在这台机器上做本轮对照时留下的
**额外留证**（含旧版 `real-compare.mjs` 的历史输出）。它们可以重跑，但 §6.1/§6.2 的任何结论**不依赖**它们；
尤其 `real-compare.mjs` 已被 `tools/phase29-compare.mjs` 取代，只剩历史对照价值。

---

## 7. 已知限制（不靠平均值掩盖）

1. **探针口径**：`see-through` 的 `frame` 探针是**包围矩形覆盖率**（真值覆盖率 0.396，预测可超过它），不是“框体保留率”；
   `t5-*` 的 `hole`、`see-through` 的 `hole1..3` 才是孔洞泄漏率。引用数字时别把两者混成“保留率”。
2. **没有任何颜色偏离、也没有边界信号的近色件仍然救不回来**：如果零件与背景同色且二者之间没有可见台阶
   （哪怕在阴影里），软证据模型与细脊救援都只能给出 `color-separation-weak` + 低置信，而不是假装成功。
3. **救援有条数/总量上限**：单组 < 24 px 的细脊、或翻转总量超过当前前景 15% 时**整组不执行**并写 `capped:true`。
   这是刻意的：宁可少救，也不允许一次性灌进一大片。
4. **强色场景只“沿用原颜色路径”，不保证结果不变**：分诊判为“证据充分”时，颜色模型与屏障阈值都与 v1 相同；
   若细脊救援 0 命中，掩膜与 v1 **逐字节相同**（本批四张即如此）；**但救援一旦命中，结果就会变**——
   顶视 `1792833393176` 就是 `strongEvidence=true`、救援加入 2630 px，把 IoU 从 0.595 提到 0.614。
   所以只能写“颜色路径不变”，不能写“强色必然无提升”。
5. **实拍证据只有六张粗掩膜**：没有逐像素精标的实拍真值，所以实拍只能给“同口径对照”，不能给“分割正确率”；
   夹具是合成的精标，两者不可互相冒充。
6. **仍然不签字**：所有产物 `reviewed:false`，要进正式验收必须人工核对后手动置 `true`。

---

## 8. 文件与 API

| 文件 | 本轮改动 |
|---|---|
| `src/core/photos/auto-foreground.js` | 策略常量/默认参数；`buildP29ForegroundStage()`；p29 分支（软模型、阈值标定、扩样、救援、两个诚实闸门）；`generateAutoForegroundMasks()` 接 `policy` |
| `src/core/photos/auto-foreground-model.js` | `AF_POLICY_VERSION`；`gmmCostMapWithBias()`、`medianOf()`、`quantileOf()`、`bgDeviationMap()`、`clusterBackgroundDevs()`、`dominantClusterIndex()`、`softForegroundModel()` |
| `src/core/photos/auto-foreground-region.js` | `boxCoverage()`、`rescueThinRidges()`（含 `medianScratch`） |
| `src/core/photos/auto-foreground-fixtures.js` | 新增：11 张精标夹具 + 反例 + `measureFixture()`（仅供测试/评估） |
| `tools/auto-foreground.mjs` | `--policy <v1|p29>`；报告加 `policy`/`params.policy`/逐图 `policy`；非法值退出码 2 |
| `test/phase29-foreground.test.mjs` | 新增：精标精度 / 反例 / T5 不倒退 / 契约 / 救援与覆盖率单元 / CLI / 对照工具 |
| `tools/phase29-compare.mjs` | 新增：只读实拍同图对照（清单 + 照片目录 → JSON stdout，可选 `--proposed-subject`） |
| `docs/phase29-foreground.md` | 本文件 |

### 新增导出（向后兼容，纯加法）

```js
// auto-foreground.js
AUTO_FOREGROUND_POLICY_V1 = 'v1'
AUTO_FOREGROUND_POLICY_P29 = 'p29'
AUTO_FOREGROUND_POLICIES = ['v1', 'p29']
AUTO_FOREGROUND_P29_DEFAULTS = { strongSep, widenSep, softPenalty, devScaleK, minClusterWeight,
  barrierCutK, barrierCutFloor, shadingK, weakSigma, corePriorGate,
  rescueWindow, rescueMargin, rescueMinFill, rescueMaxThickness, rescueMaxShare,
  boxCoverageMin, weakColorSep }
AUTO_FOREGROUND_METHOD_P29 / AUTO_FOREGROUND_MASK_PATH_P29 = 'auto-foreground/lab-gmm-icm+p29'

// 调用方式（默认不变）
await extractAutoForeground(photoBuf, { subject, policy: 'p29', p29: { strongSep: 12 } })
```

新增诊断字段（纯加法）：`stats.policy` / `report.policy` 恒为 `'v1'` 或 `'p29'`；
p29 专属字段在 `v1` 下为 `null`（`priorCut`、`boxCoverage`、`thinRescue`、`evidence`），
因此默认策略的既有字段语义没有变化：
`priorCut`、`boxCoverage`、`thinRescue{added,candidates,keptComponents,capped,reverted}`、
`evidence{dominantDev,maxClusterDev,strongEvidence,shadingFloor,widen{applied,pixels}}`。
