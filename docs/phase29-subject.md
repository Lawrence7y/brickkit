# Phase 29 第二轮：自动主体定位与「背景泄漏 / 触边误判」的可选策略

> 状态：**显式可选、离线**。默认 `v1`、`p29`、`--proposed-subject` 的行为与产物**都没有变**；
> 只有显式加 `--auto-subject`（或库调用 `extractAutoForegroundAutoSubject`）才走本策略。
> 产物仍然一律 `reviewed:false`，`sha256`/`photoSha256` 双绑定、`loadExternalPhotoMask` 回读、
> `af-photo-changed` 换图拒绝、`fail-closed` 全部沿用；本功能**不读参考掩膜**，也不改评分/门禁。

本轮只做照片分割侧的主体定位，不接手任何 3D 模型，不碰 `bench/`、`dist/`、照片与清单。

---

## 1. 为什么做（三个实测失败形态）

用本机 `out/astra-ab/raw/six.photos.json` + `out/astra-ab/photos`（六面机甲，原图与人工
**粗多边形**参考掩膜都只读）逐张量出来的三种形态：

| 形态 | 实测证据（改前） | 本策略的态度 |
|---|---|---|
| **框把模型切掉** | `1792833393279`：`proposeSubject()` 给 `[0,0.04,1,0.60]`，而粗参考掩膜的范围是 `y 0.115..0.975` → **26.0% 的参考前景落在框外**；框内还有 41.5% 漏检 | **修**：加一个只会变大的候选框 |
| **框为空 / 没有提议框** | 六张里 **3 张** `proposeSubject()` 返回 `null`（`…3211`/`…3176`/`…3126`）→ 位置先验失效，只能整幅处理 | **修**：用「permissive 大碎片并集框」当候选；同时**如实保留** `subject-full-frame`/`subject-missing` 之类的降级 |
| **模型真的出画** | 粗参考掩膜本身就压到画面边（`…3279` 左 8.0%/右 7.6%，`…3211` 左 10.1%/右 7.7%） | **不修**：候选框只允许变大/贴边，**不许为了消掉告警把出画的那条边往里收**；`foreground-touches-border` + `crop.suspect` 必须照旧报出 |

四张侧视角的粗 IoU（`--proposed-subject` + `p29`）改前是 **0.306 / 0.547 / 0.138 / 0.349**；
其中 `1792833393279` 的损失里 **26.0% 是“框切掉”**、41.5% 是框内漏检，另外三张主要是框内漏检
（深色大块机身，见 §5 的局限）。

---

## 2. 策略怎么工作（两步，全部由本图自己的像素决定）

### 2.1 候选框（`src/core/photos/subject-candidates.js`）

| 候选 | 来源 | 说明 |
|---|---|---|
| `base` | `proposeSubject()` 的紧致框；没有框时就是“整幅（无位置先验）” | 与既有 `--proposed-subject` 完全一致 |
| `permissive` | 旧 permissive 分割（`extractPhotoMask`，单/多基准洪泛）里**所有面积 ≥ 0.3% 的大碎片**的并集包围盒，外扩 3% | 只用本图像素；**只会比模型略大**，不会为避开画面边缘而缩小 |
| `permissive-anchored` | 在 `permissive` 框上，把 `base` **贴着画面边**的那几侧只向外恢复到 `base` 的边（`anchoredSidesOfBox` + `anchorSubjectBox`） | 第三轮加入：让“更大覆盖”与“不裁出画侧”可以同时成立；只扩不缩 |

> 候选 `note` 里的“已覆盖 base 框”方向是**permissive 覆盖 base**（并集等于 permissive）；
> 若 base 覆盖 permissive（即 permissive 全在 base 内），note 会写“与 base 框方向不同”。
> 这条方向在第三轮修过一次（此前写反），回归 `[P29S-U5]` 钉住。

三条硬规矩：

1. **退化兜底不当作框来源**：`extractPhotoMask` 返回 `ellipse-fallback`（退化几何，不是像素证据）时，
   `permissiveUnionBox()` 直接返回 `box:null` 并标 `reason:'fallback-mask'`——**不许拿一个椭圆猜出来的框当证据**。
   合成夹具 `white-light`/`thin-wing`/`see-through` 正是这种情况，所以它们在本策略下只保留 `base`。
2. **候选不许裁掉前景**：基线框如果贴着画面某条边（≤1% 的边距），或基线掩膜本身报出 `crop.sides`，
   候选框就**不许把那侧往里收**；否则判为“用缩框掩盖真裁切”并拒绝。
   这条用的是**独立参数 `borderEdgeTol`（默认 0.01，与旧版实际保护强度相同）**，
   与 ringLeak 容差**完全无关**（此前误用 `ringLeakTol`，`borderEdgeTol` 被忽略——第三轮修复，回归 `[P29S-U4]`）。
   整幅框（等价没有位置先验）不构成出画证据，不触发这条锚。
3. **指标不可测就保守拒绝**：候选的 `ringLeak` 或覆盖量（`boxCoverage`/`fgRatio`）不是有限数时，
   一律拒绝并写明原因——**不拿未知指标做决定**（回归 `[P29S-U6]`）。

### 2.2 可靠性选择（`selectSubjectCandidate`）

每个候选都用**同一套分割**跑一遍（`base` 用调用方给的策略参数；`permissive` 额外启用颜色闸门，
见 §2.3），然后只看三件**不依赖真值**的事：

- `ringLeak`：框外背景环带被误判成前景的比例——框选小了/选歪了，环带里就会混进模型；
- 覆盖量：有框用它自己的 `boxCoverage`（框内前景覆盖率），整幅候选没有框时用 `fgRatio`；
- 安全底线：候选不能自带 `foreground-collapsed`/`subject-box-empty`/`foreground-overflow`，
  前景占比不得 > 90%（淹没）。

规则一句话：**只有当候选“不把掩膜更多地漏到框外”（`ringLeak ≤ 基线 + ringLeakTol`）、
“覆盖量不低于基线”、并且“不裁掉贴边/已报裁切的侧（`borderEdgeTol` 独立判定）”时，
才换成覆盖量更大的那个**；否则保留基线，并把拒绝原因逐条写进 `subjectSelection.rejected` / `reason`。
两个容差互不影响：放宽 `ringLeakTol` 不会让“缩框裁边”的候选通过（反之亦然）。无法判断时一律保留降级。

### 2.3 颜色闸门（`p29.colorGate`，默认 **0 = 关闭**）

`bgPrior` 的证据是“沿平滑区可以便宜地走到背景”，但这条证据只在**像素颜色与背景相容**时成立。
实测侧视角漏检的像素中位 `L≈28~40`、`devPx≈15~33 ΔE`（颜色明显不像背景），而它们的边界梯度只有
2.6~3.7 ΔE → 屏障偏低 → 被 `bgPrior` 压成背景。`colorGate>0` 时按

```
w = 1 / (1 + (devPx / ref)²),  ref = colorGate × max(devDominant, 最大簇分离度)
bgPrior_eff = bgPrior × w
```

衰减：背景色像素（devPx≈0）几乎不衰减，明显不像背景的像素只保留部分空间惩罚。
**默认关闭**（显式传 `p29:{colorGate:…}` 才生效）；只有 `--auto-subject` 的非 `base` 候选默认用它（0.35）。

报告里写的是**实际生效**的闸门：`subjectSelection.candidates[].gate` 取自
`res.stats.colorGate.enabled ? scale : 0`，`gateRef` 记录实际衰减尺度 `ref`。
因此 `--policy v1 --auto-subject` 时所有候选都是 `gate:0`（v1 不应用闸门），
不会出现“报告 0.35 但其实没生效”的假象（回归 `[P29S-E6]`）。

---

## 3. 六图实测（本机，参考掩膜是人工**粗多边形**，只作同口径对照）

命令（可复现）：

```bash
node tools/phase29-compare.mjs out/astra-ab/raw/six.photos.json --dir out/astra-ab/photos \
  --auto-subject --deterministic > out/orca-round2/subject/compare-auto.json
node tools/auto-foreground.mjs out/astra-ab/raw/six.photos.json --dir out/astra-ab/photos \
  --out-dir out/orca-round2/subject/cli/masks --out-manifest out/orca-round2/subject/cli/auto.photos.json \
  --report out/orca-round2/subject/cli/report.json --policy p29 --auto-subject --height 512 --no-overlay --quiet
```

| 照片 | 视角 | proposed+p29（改前） | auto+p29（上一版 2 候选） | auto+p29（本版 3 候选） | 差 vs 改前 | 采用框 | 框来源 | gate | p29 降级原因 | 耗时（本版） |
|---|---|---|---|---|---|---|---|---|---|---|
| 1792833393279 | az0/el7 | 0.306 | 0.526 | 0.526 | **+0.220** | `[0,0.1399,1,0.5834]` | permissive | 0.35 | `foreground-touches-border` | 3.09 s |
| 1792833393249 | az270/el10 | 0.547 | 0.547 | **0.742** | **+0.195** | `[0,0.0657,1,0.7963]` | permissive-anchored | 0.35 | `foreground-touches-border` | 4.43 s |
| 1792833393211 | az180/el10 | 0.138 | 0.495 | 0.495 | **+0.357** | `[0,0.0677,0.9727,0.9323]` | permissive | 0.35 | `foreground-touches-border` | 2.99 s |
| 1792833393309 | az90/el7 | 0.349 | 0.349 | **0.624** | **+0.275** | `[0,0.2454,1,0.5913]` | permissive-anchored | 0.35 | `foreground-touches-border` | 3.94 s |
| 1792833393176 | 顶视 | 0.614 | 0.614 | 0.614 | 0 | 整幅（无框） | base | 0 | `subject-missing`,`foreground-touches-border`,`ring-leak` | 1.62 s |
| 1792833393126 | 底视 | 0.697 | 0.697 | 0.697 | 0 | 整幅（无框） | base | 0 | `subject-missing`,`foreground-touches-border`,`ring-leak` | 1.65 s |
| **均值** | | **0.4418** | **0.5379** | **0.6162** | **+0.174** | | | | **6/6 仍降级** | 17.7 s / 6 张 |

- **本版相对上一版只多两处收益**：`…3249` 0.547→**0.742**、`…3309` 0.349→**0.624**，
  两者都来自新增的 `permissive-anchored` 候选（把 `base` 贴边的 `right` 侧只向外恢复到 1.0，
  覆盖更大但不裁掉可能出画的那一侧）。其余四张与上一版**逐位相同**。
- **掩膜一致性**（`out/orca-round2/subject/eval-identity.json`）：`…3279`/`…3211` 与上一版掩膜相同；
  `…3249`/`…3309` 掩膜改变（换了锚定框）；顶/底视与 `proposed+p29` 的掩膜 **sha256 完全相同**。
- **拒绝理由逐条可查**（`subjectSelection.reason`）：只剩顶/底视两条，**首个拒因是防裁切**而不是环带：
  - 底视：`把已出画的 bottom 边往里收（0.880 vs 基线 1.000，容差 0.01）：疑似用缩框掩盖真裁切`，
    其后才是 `ringLeak 0.505 > 基线 0.169 + 容差`；
  - 顶视：同类（`0.831 vs 1.000`），其后是 `ringLeak 0.393 > 0.139 + 容差`。
  （`…3249`/`…3309` 的同类拒因已被锚定候选解决，原 `permissive` 候选仍保留在 `candidates[]` 里作对照。）
- **6/6 仍然 `degraded: true`**：没有把任何一张“修成无风险”。四张侧视角的 `foreground-touches-border`
  与顶/底视的 `subject-missing`+`ring-leak` 都照旧；`reviewed:false` 与 `fail-closed` 也没变。
- **耗时**：6 张合计 17.7 s（每张 2~3 个候选各跑一次分割）；`--proposed-subject` p29 约 6.4 s。

### 3.1 两种对比口径（不要混着说）

| 对比 | 含义 | 数字 |
|---|---|---|
| **同策略、不同框** | 都跑 `p29`，`--proposed-subject` → `--auto-subject` | 0.4418 → **0.6162**（+0.174） |
| **同框、不同策略** | 都用 auto 选出的那个框，`v1` vs `p29` | 0.3278 → **0.6162**（+0.288） |

基线（同命令同参数）没有漂移：

| 口径 | v1 均值 | p29 均值 |
|---|---|---|
| `--dir …`（沿用清单 subject） | 0.2694 | 0.3410 |
| `--proposed-subject` | 0.3701 | 0.4418 |
| `--auto-subject`（本版） | 0.3278 | 0.6162 |

前两行与本轮改动前**逐位相同**（`compare-manifest.json` / `compare-proposed.json`）。

### 3.2 确定性输出的正确验证方式（更正上一版结论）

上一版说“`--deterministic` 两次运行逐字节一致”是**错的**：那条断言只在 `--proposed-subject` 口径跑过；
`--auto-subject` 的 JSON 里还带着 `subjectSelection.elapsedMs`（如 4284）与
`candidates[].metrics.elapsedMs`（如 1750/1322），两次运行必然不同（复现口径：
`--photo-ids 1792833393279 --height 160` 两次得到 1526/1527）。

本版把 `includeTiming:false` 传进搜索（`--deterministic` 时自动生效），**连嵌套耗时一起删掉**；
验证方式改为**用 Node 直接比较完整原始 stdout**（不是 `cmp` 两个文件、也不是只看 summary）：

```bash
node tools/phase29-compare.mjs out/astra-ab/raw/six.photos.json --dir out/astra-ab/photos \
  --auto-subject --deterministic > out/orca-round2/subject/det-a.json   # exit 0
node tools/phase29-compare.mjs out/astra-ab/raw/six.photos.json --dir out/astra-ab/photos \
  --auto-subject --deterministic > out/orca-round2/subject/det-b.json   # exit 0
# 断言：非空、逐字节相同、且递归扫全 JSON 无 /elapsed|TotalMs/ 之类的键
```

实测结果：两次均 exit 0、各 **15249 字节**、**逐字节相同**、递归扫描 **0 个耗时键**；
非确定性模式仍保留 `summary.v1TotalMs/p29TotalMs`、`subjectSelection.elapsedMs` 与逐候选
`metrics.elapsedMs`（"保留非确定性报告耗时"这条没有丢）。回归 `[P29S-C4]` 用 CLI 真实连跑两次并递归断言。

### 3.3 CLI 生产路径 vs 库/对照路径一致

`out/orca-round2/subject/verify-cli-consistency.mjs` 逐张比对：CLI 写出的掩膜 PNG 解码后与
`extractAutoForegroundAutoSubject()` 的内存掩膜**逐像素相同（6/6 diff=0）**；新清单的 `subjectAuto.box`
与库所选一致；`reviewed:false`、`sha256`/`photoSha256`、外部读取器降权全部通过。

---

## 4. 合成正反例（`test/phase29-subject.test.mjs`，16 个用例）

| 用例 | 覆盖 |
|---|---|
| `[P29S-U1]` | 框的并集/外扩只变大、贴边裁剪到 `[0,1]`、非法框不伪造结果 |
| `[P29S-U2]` | `base` 恒在；没有提议框时 `base=null` + permissive 当位置先验；permissive 不可用时只留 base |
| `[P29S-U3]` | 选择规则：只在不更多越界 + 覆盖更多时换框；越界/覆盖不变/自带严重降级/淹没 → 一律保留基线 |
| `[P29S-U4]` | `borderEdgeTol` 与 `ringLeakTol` **互相独立**：放大 ringLeakTol 不能让“缩框裁边”通过；`borderEdgeTol:0` 必须有效；默认不松于旧版（0.01） |
| `[P29S-U5]` | `coversBase` 方向（permissive 覆盖 base）；锚定候选只向外恢复贴边侧；整幅框不产生锚 |
| `[P29S-U6]` | 缺失 `ringLeak` / 覆盖量时**保守拒绝**，不拿未知指标做决定 |
| `[P29S-E1]` | permissive 框覆盖模型（与真值范围相交）；**纯背景 + `ellipse-fallback` 不得伪造框** |
| `[P29S-E2]` | 框切掉模型 → 换到 permissive 候选且 IoU 提升；不裁贴边前景 |
| `[P29S-E3]` | 没有提议框：可用 permissive 框；不可用时**必须保留 `subject-missing`** |
| `[P29S-E4]` | **真出画不得隐藏**：`foreground-touches-border` + `crop.suspect` + `sides=['right']` 必须保留 |
| `[P29S-E5]` | 确定性；颜色闸门默认关闭（`gate=0` 与不传一致） |
| `[P29S-E6]` | 报告的是**实际生效**的 gate：v1 下全部为 0；p29 非 base 候选才有 0.35 + gateRef |
| `[P29S-C1]` | CLI `--auto-subject`：新清单 `subjectAuto`、`reviewed:false`、双 SHA；**不带 flag 时无任何 auto 字段** |
| `[P29S-C2]` | 对照工具 `--auto-subject`：`subjectMode=auto`、逐图 `subjectSelection`、只读；与 `--proposed-subject` 互斥（exit 2） |
| `[P29S-C3]` | 生产路径一致性：`generateAutoForegroundMasks(autoSubject)` 与库直接调用掩膜逐像素一致 |
| `[P29S-C4]` | `--auto-subject --deterministic` 连跑两次：exit 0、stdout 非空、逐字节相同、**递归无耗时字段**；非确定性模式保留耗时 |

夹具用的是仓库内的程序化精标图（多色背景 `t5-multi-bg`、偏心/细杆 `shadow-dark`/`thin-wing`、
真出画 `neg-border-crop`、缺失主体 `neg-no-subject`），**不依赖任何私有实拍照片**。

---

## 5. 证据局限、失败样本与剩余风险

1. **参考掩膜是人工粗多边形，贴边只是弱证据**：所有 IoU 都是“与粗轮廓的一致度”，不是分割正确率。
   更关键的是：**粗参考掩膜自己压到画面边，并不能单独证明“模型真的出画”**——它也可能是人工粗描画过头。
   本策略因此采取**保守**做法（候选不许把贴边/已报裁切的侧往里收），代价是主动放弃两处可见收益（见第 4 条）；
   真值层面的“是否真出画”仍需人工核对，本文不做超出证据的断言。
2. **只修框，不修框内召回**：`…3211` 从 0.138 提到 0.495 仍远低于可用；`…3249`/`…3309` 的框内漏检
   （深色大块机身，中位 `L≈28~40`、`devPx≈16~33`、边界梯度仅 2.6~3.7 ΔE）本策略没有解决。
   颜色闸门能改善它，但默认不开、且只在非 base 候选上开——因为它在“整幅框/环带被污染”的图上会把
   背景也拉进前景（顶视实测 −0.14）。
3. **退化兜底的图无法受益**：permissive 分割落到 `ellipse-fallback` 时本策略只保留 base
   （合成夹具 `white-light`/`thin-wing`/`see-through` 即如此）。这是刻意的：**不用猜出来的几何当证据**。
4. **剩下的拒绝是主动取舍**（“若采用会是多少”用 `out/orca-round2/subject/eval-rejected.mjs` 量）：
   - 顶视：`permissive` 会 **0.460**（现在 0.614）、底视 **0.579**（现在 0.697）；两者**首个拒因都是防裁切**
     （底视把 `bottom` 边收 0.880 vs 1.000；顶视 0.831 vs 1.000），其后才是 `ringLeak` 明显上升；
   - 本版新增的 `permissive-anchored` 只修好了 `…3249`/`…3309`（它们被拒的原因仅是 `right` 侧收缩），
     顶/底视不能照搬锚定：它们的 base 是**整幅框**，没有可锚的“出画侧几何”，而候选本身会把环带污染得更重。
   - 如果人工确认模型确实没有越过那条边，可以手工给框后再跑；算法不会自己越权裁边。
5. **耗时**：每张多跑 1~2 次分割（本版 6 张 17.7 s，`--proposed-subject` p29 约 6.4 s，≈2.8×）。
   17 张实拍的批处理会比之前慢一截，适合离线生成而不是交互。
6. **`--auto-subject` 不改任何门槛**：`reviewed:false`、`fail-closed`、`degraded` 判据、评分公式都没动；
   6/6 仍降级就是证据。
7. **本次修复的两处缺陷（回归已钉住）**：
   - `--deterministic` 曾把 `subjectSelection.elapsedMs` / 逐候选 `metrics.elapsedMs` 写进 JSON（`[P29S-C4]`）；
   - `selectSubjectCandidate` 的防裁切曾误用 `ringLeakTol`、`borderEdgeTol` 被忽略（`[P29S-U4]`），
     且 `coversBase` 方向写反（`[P29S-U5]`）。

## 6. 复现命令（完整）

```bash
# 四条测试
node --test test/general-foreground.test.mjs test/general-foreground-cli.test.mjs \
  test/phase29-foreground.test.mjs test/phase29-subject.test.mjs

# 六图三口径对照（只读，JSON 到 stdout）
node tools/phase29-compare.mjs out/astra-ab/raw/six.photos.json --dir out/astra-ab/photos --deterministic \
  > out/orca-round2/subject/compare-manifest.json
node tools/phase29-compare.mjs out/astra-ab/raw/six.photos.json --dir out/astra-ab/photos --proposed-subject --deterministic \
  > out/orca-round2/subject/compare-proposed.json
node tools/phase29-compare.mjs out/astra-ab/raw/six.photos.json --dir out/astra-ab/photos --auto-subject --deterministic \
  > out/orca-round2/subject/compare-auto.json

# CLI 生产（写新掩膜 + 新清单，源只读）
node tools/auto-foreground.mjs out/astra-ab/raw/six.photos.json --dir out/astra-ab/photos \
  --out-dir out/orca-round2/subject/cli/masks --out-manifest out/orca-round2/subject/cli/auto.photos.json \
  --report out/orca-round2/subject/cli/report.json --policy p29 --auto-subject --height 512 --no-overlay --quiet

# 生产路径一致性 + 逐图评分（本机留证脚本）
node out/orca-round2/subject/eval-auto.mjs
node out/orca-round2/subject/verify-cli-consistency.mjs
```

`out/orca-round2/subject/` 是**本地额外留证**（被 `.gitignore` 忽略），不是复现前提；
`docs/phase29-foreground.md` §6 的两条主复现路径（测试 + `tools/phase29-compare.mjs`）仍然独立可用。
