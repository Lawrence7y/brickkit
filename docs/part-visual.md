# 零件级照片视觉诊断（T6）

`src/core/photos/part-visual.js` 把一张实拍照片、该照片清单里的相机角度和模型并排核对，输出逐件诊断证据。它是**只读诊断**，不接入、不改写 `diff` 的评分或结构门禁，也不做像素级零件分割（那是 T5 的职责）。

## 运行

```powershell
node tools/part-visual.mjs <model.brick.json> <photos.json> `
  --dir <照片目录> --out out/orca-general/t6/report.json `
  --resolution 256
```

- `--photo <photoId>` 只跑一张；输出已存在时必须显式 `--force`。
- `--resolution` 为工作网格高度，默认 `256`，允许范围 `16..256`（T4 光栅上限）。
- 原照片、模型、清单和掩膜字节都只读；报告是唯一写出的文件。
- 照片路径必须留在 `--dir` 之下；缺失照片在报告里标为 `unknown`。

## 证据来源与门禁

### 外部掩膜（强制证据，失效不回退）

清单里声明了 `photos[].foregroundMask` 时，CLI 走 `extractPhotoMask` 的外部掩膜分支，由 `src/core/external-photo-mask.js` 做**双 SHA-256 校验**：

- 当前原始照片字节的 sha256 必须等于 `foregroundMask.photoSha256`；
- 掩膜文件实际字节的 sha256 必须等于 `foregroundMask.sha256`；
- 掩膜必须是纯黑/纯白二值 PNG、不透明、纵横比与照片一致；
- 任何一项不成立都抛带 `code` 的错误（如 `mask-hash-mismatch`、`photo-hash-mismatch`、`mask-read-failed`、`mask-not-binary`）。

**失败绝不静默回退到自动分割**：该照片直接记为 `status: "unknown"`、`errorCode` 保留错误码，`maskEvidence.verification: "rejected"`、`valid: false`。如果外部掩膜声明存在但读取结果没有走外部掩膜分支，CLI 还会补一层 `external-mask-not-honored` 兜底拒绝。

报告同时明示来源与审查状态：

| 字段 | 含义 |
|---|---|
| `maskEvidence.source` | `external-mask-png` / `automatic-foreground` |
| `maskEvidence.verification` | `dual-sha256-verified` / `rejected` / `no-external-mask-declaration` |
| `maskEvidence.valid` | 外部掩膜是否通过校验；自动分割为 `null` |
| `maskEvidence.reviewed` | 调用方声明；**声明不等于独立语义真值证明** |
| `maskEvidence.degraded` | 未审查/被拒绝的外部掩膜一律降级，逐件结论变为 `unknown` |
| `maskEvidence.declared` / `actual` | 声明值与实际哈希，可直接对照 |

报告顶层还有 `maskPolicy` 与 `summary.maskSources` / `summary.verification` / `summary.reviewedMasks` / `summary.degradedMasks`，避免把自动掩膜或被拒掩膜当成与外部掩膜等价的证据。

### 逐像素归属（T4）

逐件归因**只使用** `src/core/repair/visibility.js` 的 `projectVisibleOwners(model, catalog, { az, el, w, h, pad })`：

- `owners` 每个像素是 `ids` 的零基下标；`-1` 背景；`-2` 最近深度并列；
- 只有 `owners[i] >= 0` 的**唯一归属像素**参与该件的颜色、覆盖和像素计数；
- `-2` 并列像素一律不猜测，相关件保留 `unknown`（原因 `ambiguous-depth-ties`）；
- 模型里没有几何/姿态解不出来的件不会出现在 `ids` 中，自然也不会被归因。

### 唯一全局姿态

- 姿态 `{az, el, w, h, pad}` 对 owner 光栅、T4 并列统计和照片工作网格**完全同一份**；不复制第二套分割或栅格。
- 对齐只有一次：对整幅模型轮廓做一次「声明的 roll → 一次尺度 + 一次平移」拟合（`alignment.method: "one-global-scale-translation-with-declared-roll"`）。
- `roll` 由照片清单声明，只对整幅轮廓生效；不允许逐件重搜相机、逐件平移或按件号写特例。
- 全局轮廓 IoU 低于 `minGlobalSilhouetteIoU`（默认 `0.55`）时，整视角 fail-closed 为 `unknown`，原因 `camera-or-global-alignment-mismatch`。**阈值不下调。**

## 判定口径

每个零件分别输出 `color` 与 `geometry`（`consistent` / `mismatch` / `unknown`），以及总 `status`：

- `geometry`：该件唯一归属像素落在照片前景内的比例（`coverage`）。比例过低说明模型认为它在这里，但照片这里不是前景——可提示缺件/位置偏移；需要全局姿态可信且归属像素足够。
- `color`：归属像素在照片前景内的平均 RGB 与目录颜色的欧氏距离，超过 `colorDistanceThreshold`（默认 `72`）判 `mismatch`。
- `status`：`mismatch`（颜色或形状至少一项有证据）、`consistent`（颜色与形状都一致）、`unknown`（证据不足或姿态不可信）。

`unknown[]` 是该行的**证据缺口**，常见值：

| reason | 含义 |
|---|---|
| `insufficient-unique-owner-pixels` | 该件没有任何唯一归属像素（被遮挡/并列/亚像素） |
| `ambiguous-depth-ties` | 存在同深并列像素，无法判定归属 |
| `camera-or-global-alignment-mismatch` | 整幅轮廓单次全局对齐未过门槛 |
| `foreground-mask-unreviewed-or-degraded` | 外部掩膜未审查或已降级 |
| `foreground-mask-invalid` | 外部掩膜被拒绝 |
| `foreground-mask-verification-failed` | 声明了外部掩膜但校验未通过 |
| `insufficient-photo-owner-pixels` | 归属区域里照片前景像素不足，颜色不可判 |
| `catalog-color-unavailable` | 目录没有该颜色值 |

**`status: "unknown"` 不是「一致」**。报告用 `coverage.judgeableRatio`（单照片）和 `summary.judgeableCoverage`（整套）明确给出「本次愿意下结论的行数 / 总行数」；`unknown` 行不计入可判覆盖率，也不计入一致。

### 误报风险标注（不改判定）

`confidence` 与 `riskFlags` 只做诊断标注：

- `color-near-threshold`：颜色距离在 `[阈值, 1.25×阈值]`，最容易受阴影/白平衡影响；
- `partial-coverage-geometry`：几何 `mismatch` 但仍有部分覆盖，可能是粗掩膜边缘或外部遮挡，不一定是位置错误；
- `low-owner-pixel-support`：归属像素过少，结论支撑薄。

CLI 的 `summary.lowConfidenceJudgments` 与 `summary.riskFlags` 汇总这些计数。

## 定向验证

```powershell
node --test test/general-part-visual.test.mjs        # 10 个受控几何/颜色/掩膜门禁用例
node --test test/general-part-visual-cli.test.mjs    # 7 个真实文件 CLI 掩膜校验用例
```

单元用例覆盖：未扰动对照、受控换色、位置平移（保留单次全局拟合并归因到移动件）、顶视非对称旋转与对称件对照、照片缺件 fail-closed、模型内部遮挡、并列深度、错误机位、声明 roll 正确/错误、掩膜审查/拒绝原因。

CLI 用例用 `sharp` 生成真实 PNG 照片与二值掩膜，实际调用 `tools/part-visual.mjs` 的 `runPartVisual`：

1. 正确双 SHA 绑定 → `dual-sha256-verified`、`valid: true`，逐件可判；
2. 掩膜字节改动 → `mask-hash-mismatch`、`rejected`，且输出中不出现 `automatic-foreground`；
3. 照片字节与 `photoSha256` 不符 → `photo-hash-mismatch`；
4. 掩膜文件缺失 → `mask-read-failed`；
5. `reviewed: false` → `degraded: true`，逐件全部 `unknown`；
6. 未声明外部掩膜 → `automatic-foreground` / `no-external-mask-declaration`，`valid: null`；
7. 灰阶掩膜 → `mask-not-binary`。

## 实拍试跑（C3 六视角，2026-12-14）

模型 `out/astra-ab/c3/model.brick.json`（98 件），清单 `out/astra-ab/raw/six.photos.json`，照片目录 `out/astra-ab/photos`：

```powershell
node tools/part-visual.mjs out/astra-ab/c3/model.brick.json out/astra-ab/raw/six.photos.json `
  --dir out/astra-ab/photos --out out/orca-general/t6/c3-six-round2.json --resolution 256 --force
```

六张照片全部声明了外部掩膜，全部通过双 SHA-256 校验（`reviewed: true`，`degraded: 0`），没有任何一张退回自动分割。

| 照片 | 视角 | 状态 | 全局 IoU | 可判/总 | 颜色/形状/两者 mismatch |
|---|---|---|---|---|---|
| `1792833393279` | 外景 az90 el5 | evaluated | 0.8041 | 40/98 | 22 / 2 / 0 |
| `1792833393249` | 外景 az180 el5 | evaluated | 0.7161 | 50/98 | 23 / 2 / 4 |
| `1792833393211` | 外景 az270 el5 | evaluated | 0.7579 | 40/98 | 24 / 2 / 1 |
| `1792833393309` | 外景 az0 el5 | evaluated | 0.7701 | 50/98 | 22 / 2 / 4 |
| `1792833393176` | 顶视 el88 | evaluated | 0.5517 | 41/98 | 29 / 2 / 1 |
| `1792833393126` | 底视 el-88 | **unknown** | 0.5086 | 0/98 | 0 / 0 / 0 |

汇总：

- 588 行逐件证据：`consistent` 81、`mismatch` 140、`unknown` 367；
- **可判覆盖率 `judgeableCoverage = 221/588 = 0.3759`**；
- 风险标注：`lowConfidenceJudgments 45`（`color-near-threshold 25`、`partial-coverage-geometry 18`、`low-owner-pixel-support 4`）；
- 无法判断原因分布：`insufficient-unique-owner-pixels 267`、`insufficient-photo-owner-pixels 283`、`ambiguous-depth-ties 60`、`camera-or-global-alignment-mismatch 98`。

### 误报风险评估

- 130 条颜色 `mismatch` 的距离分位：p10 `81.77`、p50 `127.23`、p90 `235.19`；81 条 `consistent` 的距离最大 `70.01`。阈值两侧仍有薄边重叠，25 条落在 `72–90` 区间，光照/阴影/白平衡可能把它们推成误报。
- 颜色 `mismatch` 行的「观测 − 期望」均值约为 `(-23.8, -8.2, +4.5)` RGB，整体偏暗，说明实拍光照与目录 sRGB 有系统偏差；颜色只能当线索，不能当零件身份识别。
- 18 条几何 `mismatch` 仍有部分覆盖，4 条归属像素过少：主要出现在轮缘/小凸点和粗多边形掩膜边缘，可能是掩膜把细小零件切掉，而不是真实位置错误。

### 仍无法判断的原因

1. **底视整视角 fail-closed**：底视全局轮廓 IoU `0.5086 < 0.55`。按 az 45° 扫描后最好也只有 `0.5086`，因此不是单纯的机位标注错 45°；更像是 C3 模型底面轮廓与实拍底面在尺度/局部形状上确实不一致，或实拍不是严格正交。按规则不放宽阈值、不逐件调相机，所以 98 件全部 `unknown`。
2. **顶视处于门槛边缘**：IoU `0.5517` 刚过 `0.55`，41 行可判，任何轻微模型或掩膜差异都可能让整视角翻成 `unknown`。
3. **内部件无唯一归属**：267 行 `insufficient-unique-owner-pixels` 是模型内部被前层挡住的件；没有照片分层信息就无法归因。
4. **并列深度**：60 行受 `ambiguous-depth-ties` 影响，T4 判定为同深并列，本工具不猜。
5. **颜色受污染**：照片前景中若有未建模的外部遮挡物，被遮挡件的覆盖不会下降，但平均颜色会被污染；这类情况目前只能靠 `confidence: "low"` 提示，无法自动区分。
6. **几何证据只对「投影落到照片背景」敏感**：件在另一件同色表面上平移/旋转时，覆盖仍为 1，只能靠颜色混合间接暴露；同色同形的大平面上小位移可能完全不可判。

要提升可判覆盖率，需要更精确的整机相机/轮廓标定（尤其是顶/底视角）、更细的掩膜边缘，以及可用的逐像素零件分割（T5）作为第二证据源；不能靠放宽 `0.55` / `72` 门槛或逐件优化相机来制造「通过」。
