# Phase 29 第三轮：重估门控（reestimateGate）——框内漏检与背景泄漏的可选改进

> 状态：**显式可选、默认关闭**。`v1`、`p29`、`--proposed-subject`、`--auto-subject` 的既有
> 行为不变（默认参数为 `reestimateGate: 0`）；默认分支的**掩膜与评分实测一致**（见 §5：
> 六图 `maskSha256` 与 `iouVsReference` 全部相同）。但**报告并非逐字节相同**：`phase29-compare`
> 的 `params` 新增 `reestimateGate: 0`、p29 行新增 `reestimateGate` 诊断字段（默认 null），
> 所以 `baseline-auto.json` 与 `after-default3.json` 的文件内容哈希不同，报告字节**不**宣称相等。
> 只有显式给 `p29: { reestimateGate: k }`（库）或 `--reestimate-gate <k>`（`tools/auto-foreground.mjs` /
> `tools/phase29-compare.mjs`）才启用。产物仍一律 `reviewed:false`、双 SHA 绑定、
> `loadExternalPhotoMask` 回读、`af-photo-changed`、`fail-closed` 与降级语义全部沿用；
> 本功能**不读参考掩膜**，也不改任何评分或门禁。
>
> 参数解析：`--reestimate-gate` 缺值（结尾或紧随其它 `--flag`）、空白、非十进制数字（`abc`/`1e2`/`0x10`/`+1`/`.5`/`1.`）、
> 负数、非有限（`Infinity`/`NaN`）一律在**分割/写盘之前**拒绝、退出 2；合法 `0`、`0.5` 与不传（=0）行为保留。

本轮只做照片分割侧的一个通用选项；不碰模型、照片、清单、`bench/`、`dist/`。

---

## 1. 复现基线（同口径，开发对照）

```bash
node tools/phase29-compare.mjs out/astra-ab/raw/six.photos.json --dir out/astra-ab/photos \
  --auto-subject --deterministic > out/orca-round3/foreground/baseline-auto.json
```

| 照片 | az/el | auto+p29 IoU | 框来源 | 采用框 | p29 降级原因 |
|---|---|---|---|---|---|
| 1792833393279 | 90/5 | 0.5258 | permissive | `[0,0.1399,1,0.5834]` | foreground-touches-border |
| 1792833393249 | 180/5 | 0.7415 | permissive-anchored | `[0,0.0657,1,0.7963]` | foreground-touches-border |
| 1792833393211 | 270/5 | 0.4953 | permissive | `[0,0.0677,0.9727,0.9323]` | foreground-touches-border |
| 1792833393309 | 0/5 | 0.6238 | permissive-anchored | `[0,0.2454,1,0.5913]` | foreground-touches-border |
| 1792833393176 | 270/88 | 0.6136 | base（整幅） | `null` | subject-missing,foreground-touches-border,ring-leak |
| 1792833393126 | 90/-88 | 0.6970 | base（整幅） | `null` | subject-missing,foreground-touches-border,ring-leak |
| **均值** | | **0.6162** | | | **6/6 降级** |

参考掩膜是人工**粗多边形**（`coarse-polygon`），只作同口径对照，不是逐像素真值。

## 2. 诊断：框内漏检与背景泄漏的实际成因

只读诊断脚本在 `out/orca-round3/foreground/`（`analyze*.mjs`、`diag*.mjs`、`proto*.mjs`），
结论：

1. **背景泄漏来自迭代重估（GrabCut 式）阶段**：重估用当前标签重新学背景/前景，一旦前一轮
   把一小块背景（投影/桌面/键盘边）标成前景，重估后的前景模型就学进背景色，下一轮 ICM 会把
   大片平滑背景翻成前景。**最干净的两个反例**是两张整幅（base=null）的顶/底视：
   - `…3176`：第 2 轮重估一次新增 35199 px，其中 34140（97%）是背景（参考非前景）；
     这些坏翻转的屏障 `barrier` 中位数只有 **1.2**，而好像素中位数 **4.4~5.9**；
   - `…3126`：第 1 轮新增 27692 px，其中 20826（75%）是背景；坏翻转 barrier 中位数 1.1。
   - 相比之下，真正的前景（`tp`）barrier 中位数 3~8。
2. **框内深色漏检（FN）主要是低梯度弱边**：侧视四图的框内 FN 中位 gradient 1.4~1.9 ΔE、
   devPx 10~21、barrier 2.5~5.4 —— 颜色明显不像背景、但被 `bgPrior` 压成背景。
   **但任何基于颜色的全局放宽都会把阴影/桌面一起吸进来**（实测见 §4“被否的候选”）：
   阴影与深色件在 Lab 上重叠，`devPx`/`chroma` 的分布分不开两者。
3. **顶/底视的“误检”混有参考噪声**：`…3126` 的 `fpIn` 中位 devPx≈3.97、barrier≈1.22（纯背景色），
   说明粗掩膜把大片纯投影也描成了前景。因此这两张的 IoU 上限被压低，且“降级原因消失”不等于骗分。

## 3. 方案：重估门控（`reestimateGate`）

新增 `src/core/photos/foreground-refine.js`（`AF_REFINE_VERSION = 'af-refine/1'`），在
`src/core/photos/auto-foreground.js` 的**迭代重估循环**内调用（`src/core/photos/auto-foreground.js:516-575`）：

```
阈值 cut = k × priorCut
每轮重估之后：对本轮 `before=0 → after=1`（背景改判前景）的像素，
若独立屏障 `barrier[i] < cut`，撤销这次翻转（改回 0）。
`1 → 0`（前景改判背景）从不受限。
```

- **证据独立**：只用 `barrier`（`minimaxBarrier`，从背景环带出发的最小最大 Lab 梯度），
  **不看颜色模型、不看参考掩膜、不看文件名/尺寸/机位**。
- **阈值自适应**：`priorCut` 本身就是前几轮按本图颜色证据强度标定过的（弱色证据时很小），
  因此 `k` 是唯一无量纲倍率，不需要按图调；弱颜色证据时 `cut` 很小 → 门自动几乎不挡（安全回退）。
- **只挡 `0→1`**：`1→0` 可能是在纠前一阶段的错，且删前景不会造成背景泄漏。
- **只动重估**：初始 ICM 的一元项 `bgPrior` 已经直接使用屏障，不重复门控。
- **报告**：`stats.reestimateGate = { enabled, k, cut, rounds: [{ round, considered, blocked }] }`；
  `report.refineVersion = AF_REFINE_VERSION`。默认（k=0）时 `stats.reestimateGate = null`。
- **不改任何降级判据/置信度公式/`reviewed:false`/双 SHA/fail-closed**。

## 4. 有限候选与实测（同口径六图对照）

### 4.1 被否的候选（都能测到，但不可靠，不进默认）

| 候选 | 均值 | 结论 |
|---|---|---|
| 基线 auto+p29 | 0.6162 | — |
| 放宽颜色闸门 `colorGate 0.7 / 1.0` | 0.5525 / 0.4967 | 会把背景吸进前景 |
| `softPenalty 1 / 4` | 0.6046 / 0.6037 | 无收益或变差 |
| `outPrior 4` | 0.6162 | 无变化（被 loCut 钳住） |
| `refineRounds 0 / 1` | 0.6148 / 0.6327 | 有升有降（3176/3126 升、3309 掉） |
| 测地生长（颜色证据 + 背景包络 + 与前景区连通） | 多张下降 −0.07~−0.29 | 阴影被一起吸进 |
| 颜色证据门控（`margin`/`devPx`/`chroma` 组合） | ≤ 基线 | 阴影与深色件在 Lab 上不可分 |

### 4.2 采用的候选：重估门控 `reestimateGate`

```bash
node tools/phase29-compare.mjs out/astra-ab/raw/six.photos.json --dir out/astra-ab/photos \
  --auto-subject --deterministic --reestimate-gate 0.5 > out/orca-round3/foreground/compare-auto-gate05.json
```

| 照片 | 基线 | k=0.5 | 差 | 框来源（k=.5） | 门控挡掉（r1/r2） | 原因码（k=.5） |
|---|---|---|---|---|---|---|
| 1792833393279 | 0.5258 | 0.5281 | +0.002 | permissive | 973 / 842 | foreground-touches-border |
| 1792833393249 | 0.7415 | 0.7434 | +0.002 | permissive-anchored | 0 / 220 | foreground-touches-border |
| 1792833393211 | 0.4953 | 0.4959 | +0.001 | permissive | 1403 / 1878 | foreground-touches-border |
| 1792833393309 | 0.6238 | 0.6030 | **−0.021** | permissive-anchored | 535 / 873 | foreground-touches-border |
| 1792833393176 | 0.6136 | 0.6764 | **+0.063** | permissive | 12319 / 32372 | foreground-touches-border |
| 1792833393126 | 0.6970 | 0.8817 | **+0.185** | permissive | 9721 / 37838 | （无） |
| **均值** | **0.6162** | **0.6548** | **+0.039** | | | |

- **5 涨 1 跌**：3 张侧视微升（`…3279` +0.002、`…3249` +0.002、`…3211` +0.001）、1 张下降
  （`…3309` −0.021），2 张顶/底视上升（`…3176` +0.063、`…3126` +0.185，同时换了框，见下）。
  3309 的解释：门控两轮报告 `blocked` 为 **535 + 873 = 1408**（`stats.reestimateGate.rounds`，
  逐像素撤销计数）；而“启用后最终掩膜比不启用少掉的参考前景像素”是另一个口径：
  最终掩膜对比里有 **1880** 个参考前景像素被丢、另有 **7** 个被多检回，净 `tp` 差 **−1873**
  （`diag14`/`diag13`）；两个数字不可相加减——被撤销会改变后续轮次标签及去噪/细脊救援结果。
- 默认参数（不传 `--reestimate-gate`）：默认分支的掩膜 `maskSha256` 与 `iouVsReference` 实测与基线全同
  （6/6），但报告字节不同（`params` 多 `reestimateGate:0`、p29 行多 `reestimateGate:null`），
  故旧 `baseline-auto.json` / `after-default3.json` 内容哈希不同（详见 §5）；6/6 仍降级。
- `k` 的有限扫描（`0.4/0.5/0.6/0.75/1.0`）在六图上分别为 **0.6494 / 0.6547 / 0.6563 / 0.6554 / 0.6405**，
  `k∈[0.5,0.6]` 平台宽、不是尖峰；取 `0.5`（最保守、且是 `barrierLoScale` 的同量级）。
  该扫描只做过**一次**，不反复调参；`k` 是用户可调参数，不写死进默认。

### 4.3 合成精标夹具（程序化几何真值，`auto-foreground-fixtures.js`，非实拍）

- 现有 11 个夹具（四类目标 + 五反例 + 两 T5 副本）：`reestimateGate: 0.5` 与 `0` 在这些合成例上
  IoU 相同（相对 `subject` 口径、以及 `--auto-subject` 口径都是），说明默认算法本来在这些合成例上
  已无泄漏，门控不会伤害它们（`out/orca-round3/foreground/fixtures-gate-*.jsonl`）。
- 额外自造合成场景（`synth*.mjs`，只读诊断，不入库）：深色弱边、渐变背景、投影、空背景、
  真出画、换位置/尺度 —— 门控 `k=0.5` 与 `k=0` 在这些合成例上都不产生负效应（多数 blocked=0）。

### 4.4 耗时

`--reestimate-gate 0.5` 与默认同一条链（多一次逐像素比较），6 图 CLI 批处理：
默认 19.47 s、带 gate 19.93 s（+2.4%）。

## 5. 一致性、确定性与契约验证

- **CLI 与库像素一致**：`tools/auto-foreground.mjs … --auto-subject --reestimate-gate 0.5`
  写出的 6 张掩膜与 `extractAutoForegroundAutoSubject(…, { p29: { reestimateGate: 0.5 } })`
  逐像素 diff=0（384×512，6/6）。
- **`--deterministic` 连跑两次（本版重复执行）**：同一输入两次运行的完整 stdout 逐字节相同
  （15457 bytes ×2），递归扫描无耗时键；非确定性模式仍保留 `summary.v1TotalMs/p29TotalMs` 与嵌套 `elapsedMs`。
- **与历史基线的关系**：默认分支（`reestimateGate: 0`）的六张 `maskSha256` 与 `iouVsReference`
  实测与改动前 `baseline-auto.json` 全部相同（6/6，`summary` 也相同）；但报告 JSON **不是逐字节相同**——
  新增了 `params.reestimateGate:0` 与 p29 行 `reestimateGate`（默认 null）等诊断字段，
  因此两份文件的内容哈希不同（`baseline-auto.json` d1d0086… vs `after-default3.json` 97143fa…）。
  正确说法是“默认掩膜/评分实测一致、报告新增字段”，不是“历史产物逐字节相同”。
- **CLI 报告**：`params.reestimateGate` 记录实际生效值；`counts.reviewedTrue` 恒为 0；
  新清单 `foregroundMask.reviewed=false`、`sha256`/`photoSha256` 双绑定不变。
- **回归**：原有四套测试（`general-foreground`、`general-foreground-cli`、`phase29-foreground`、
  `phase29-subject`）+ `test/phase29-refine.test.mjs` 共 **77 项全过**（含新增的缺值/非法参数反例）。
- **默认语义保留**：`reviewed:false`、双 SHA、`fail-closed`、真出画时 `foreground-touches-border` 与
  `crop.suspect` 全部保留；`v1`/`p29`/`--proposed-subject`/`--auto-subject` 的掩膜/评分与改前实测一致。

## 6. 局限与风险（如实说明）

1. **六图参考是人工粗多边形（`coarse-polygon`），不是逐像素真值**：所有 IoU 只是“与粗轮廓的一致度”，
   不是分割正确率；`3176/3126` 的“误检”混有粗参考自身的标注噪声（3126 的 `fpIn` 中位 devPx≈3.97、
   barrier≈1.22，纯背景色）。不能把粗参考当像素真值来读这些数字。
2. **`k=0.5` 不是无风险的普适最优**：`…3309` 掉了 0.021（两轮报告 `blocked` 合计 1408；
   最终掩膜对比少检 1880 个参考前景像素、多检回 7 个，净 −1873，是另一口径，含后续迭代与
   去噪/细脊救援的下游影响；深色件落在阴影低梯度区，部分被门控误挡），若某张图的主要前景
   恰好是“屏障天然很低的大块深色件”，门控可能有害。
   因此**默认关闭**，只作为显式选项提供；不声称对所有图都更好。
3. **只治“泄漏”，不治“框内深色漏检”**：侧视四图 `3211`（0.4959）等的框内漏检，本轮没有可靠的
   通用解法——颜色证据会把阴影一起吸进来（§4.1 已测），空间连通也分不开“深色件 vs 投影”；
   门控只让 `3176/3126` 的整幅泄漏被挡住，侧视三张仅 +0.001~+0.002，`…3309` −0.021。
4. **顶/底视的换框与门控是联合效果，不能单独归因于门控**：`…3176`/`…3126` 在 k=0.5 下
   `--auto-subject` 从 `base(整幅)` 改选 `permissive` 框（门控把该候选的 `ringLeak` 从 0.39/0.50 降到
   0.0007，使其通过 `selectSubjectCandidate`，选框规则本身未改）；因此这两张 +0.063/+0.185 的增益
   是“门控 + 换框”共同结果，单跑 `extractAutoForeground`（固定框）时增益小于此（见
   `out/orca-round3/foreground/gate-argfix/probe-box-vs-gate-current.txt`）。
5. **门控只作用于重估阶段**：初始 ICM 阶段、`rescueThinRidges`、去噪、审计都不受它影响。
6. **`3126` 启用门控后 `degraded=false`，但这不能证明实物没有出画**：它只说明本图没有触发
   `foreground-touches-border`/`crop.suspect`（参考粗掩膜在画面四边 0 像素、采用 `permissive` 框）；
   未触发触边告警 ≠ 实物没有出画，是否真出画仍需人工核对。产物仍 `reviewed:false`，人工签字仍必需。
7. **耗时**：每张图多遍历一次 `n` 像素比较（约 +2.4%）。
8. **参数解析缺陷（本轮修复）**：曾因 `flag()` 对缺值返回 `true` 而 `Number(true)=1`，导致
   `--reestimate-gate` 结尾缺值等同于传 `1`。两入口现已在分割/写盘前严格拒绝（退出 2），
   见 `test/phase29-refine.test.mjs` 的 `[P29R-C2]`/`[P29R-C2b]`。

## 7. 复现命令

```bash
# 原有四套测试 + 新增测试
node --test test/general-foreground.test.mjs test/general-foreground-cli.test.mjs \
  test/phase29-foreground.test.mjs test/phase29-subject.test.mjs \
  test/phase29-refine.test.mjs

# 六图对照（只读；默认不变 vs 显式启用）
node tools/phase29-compare.mjs out/astra-ab/raw/six.photos.json --dir out/astra-ab/photos \
  --auto-subject --deterministic > out/orca-round3/foreground/after-default3.json
node tools/phase29-compare.mjs out/astra-ab/raw/six.photos.json --dir out/astra-ab/photos \
  --auto-subject --deterministic --reestimate-gate 0.5 > out/orca-round3/foreground/compare-auto-gate05.json

# CLI 生产（源只读；新掩膜/新清单写到 out/orca-round3/foreground/cli-gate/）
node tools/auto-foreground.mjs out/astra-ab/raw/six.photos.json --dir out/astra-ab/photos \
  --out-dir out/orca-round3/foreground/cli-gate/masks \
  --out-manifest out/orca-round3/foreground/cli-gate/auto.photos.json \
  --report out/orca-round3/foreground/cli-gate/report.json \
  --policy p29 --auto-subject --reestimate-gate 0.5 --height 512 --no-overlay --quiet
```

改动清单：
- `src/core/photos/foreground-refine.js`（新建）
- `src/core/photos/auto-foreground.js`（接入重估门控 + `reestimateGate` 默认项 + `report.refineVersion` + `p29` 透传）
- `tools/auto-foreground.mjs`（`--reestimate-gate` 严格参数解析）
- `tools/phase29-compare.mjs`（`--reestimate-gate` 严格参数解析；`params.reestimateGate`；p29 行附带 `reestimateGate` 报告）
- `test/phase29-refine.test.mjs`（12 项：含两入口缺值/非法反例）
- `docs/phase29-refine.md`（本文）
- `out/orca-round3/foreground/`（留证输出，被 `.gitignore` 忽略）
