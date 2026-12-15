# 四翼机甲 · Astra —— A/B/C 对照与 C2/C3 修复阶段记录（含可复现评测与额度台账工具）

> 三组实验同一批照片、同一份六面 diff：A = 独立裸还原原稿（转码进 BrickKit）、B = BrickKit 生成、
> C = 在 A 上做「人工指定替换」的修复实验；同一模型后续还有 C2（96 / 113 件）与**最终阶段 C3（98 件，0 error / 0 warning）**，
> 单列在 §6。数字全部取自 `out/astra-ab/` 的真实产物；该目录被 `.gitignore` 的 `out/` 忽略，**不在 Git 里**，
> 所以本文把结论、逐照片分数、校验错误、口径指纹都抄全了，只把路径当本地复现线索。
> 本文不含原图，也不含可再分发的产物。

- 实验日期：2026-12-14（+08:00）
- 产物根目录（本地）：`out/astra-ab/`
- 工具：`tools/astra-compare.mjs` + `test/astra-compare.test.mjs`（26 个用例，含三组真实数据回归）

---

## 1. 结论速览

| | A 原稿转码 | B BrickKit 生成 | C 人工替换实验 | C3 最终（§6.2） |
|---|---|---|---|---|
| 模型 | `raw/model.brick.json` | `kit/model.brick.json` | `c/model.brick.json` | `c3/model.brick.json` |
| 件数 / 步数 | 96 / 19 | 89 / 15 | 96 / 19 | 98 / 19 |
| 件号 / 颜色 | 24 / 14 | 24 / 11 | 24 / 14 | 24 / 14 |
| 正面对轴 | `+x` | `+z` | `+x`（继承 A） | `+x`（继承 A） |
| **视觉** 六面总分 | 0.8696 | 0.8475 | 0.8704 | **0.8718** |
| 轮廓 `meanIoU` | 0.9120 | 0.8959 | 0.9122 | 0.9140 |
| 结构 `meanStructureSim` | 0.7842 | 0.7535 | 0.7849 | 0.7846 |
| 颜色 `meanColorSim`（权重 0.05） | **0.5124** | 0.4428 | 0.5056 | 0.4923 |
| 最低单视角 `minPhotoScore` | 0.8472 | 0.8037 | 0.8435 | **0.8514** |
| 结构门禁 | PASS | PASS | PASS | PASS |
| **物理** `validate` | **不通过**：5 error / 9 warning | **通过**：0 / 0 | 0 error，但 8 warning | **0 error / 0 warning** |
| 连通块 / 最大块 | 5 / 91.67% | 1 / 100% | 1 / 100% | 1 / 100% |
| 机关数 | 0 | 4 | 4 | 4 |

> ⚠ **表内 C 列是 pre-T2 口径的历史实测**（通用 T2 于 2026-12-14 15:27 收紧连接器家族口径之前）。
> 当时只按「clip/bar 抽象同轴」认连接器，所以 C 是 0 error / 8 warning / 1 连通块。
> 现口径下 C 变成 **预期失败的负样本：5 error / 9 warning / 5 连通块**（`floating` + 4×`mech-axis`），
> 详见 §6.3。**A / B / C3 三列不受影响**；C 的历史数字保留原位，不作废、不覆盖。

> **修复阶段（同一模型，见 §6）**：C2 基准 96 件 → C2 拆芯 113 件 → **C3 最终 98 件**。通缝 **8 / 4 / 0**，
> 可见件保留 **93.90% / 91.46% / 89.02%**（都没达到 95%），六面总分 **0.8676 / 0.8676 / 0.8718**。
> C3 是**修复链里**唯一 **0 error / 0 warning** 的稿（B 也是 0/0，但 B 是独立生成），但只比 A（0.8696）高 **0.0022**，
> 且同样**未实拼**。

四条硬结论：

1. **A 视觉分不低，但物理上不能拼**：4 处三维穿模、8 件四翼悬空、8 段通缝、5 个刚体块。
   这个分数是在 5 个互不相连的刚体上算出来的，不能读作「更像实拍」。
2. **C 修掉了 A 的 error，但通缝要到 C3 才清零**：C 是 0 error / 8 warning；C2 拆芯把通缝 8→4；
   **C3 才做到 0 error / 0 warning**（§6）。
3. **C 的 0.0008 分差不构成优势**：6 张里 C 胜 3 负 3，均值优势全部来自 `…3279` 一张
   （单张 +0.0104，是均值差的 **12.95 倍**），且 C 的最低分 0.8435 还低于 A 的 0.8472、配色也略低
   （0.5056 < 0.5124）。掩膜是手绘粗多边形，其边界误差**未量化**，因此无法排除它对排名的影响。
4. **C3 的「干净」有代价，也不是实物结论**：98 件、4 机关、0.8718 只比 A 高 0.0022，且这 0.0022 主要来自
   顶视一张（+0.0170，均值差的 7.6 倍）；可见件保留 **89.02%（73/82）** 没到 95%；为跨外缝，底板/顶盖
   留下 **4 个 1 格小台阶**、下段躯干是**中空 + 斜撑**；C3 也是**手工指定的补丁序列**，且**未实拼**。

---

## 2. 实验设计

### 2.1 照片：17 张里只用 6 张

实拍 17 张在 `out/astra-ab/photos/`（3060×4080 JPEG），清单 `ab.photos.json` 标注类型：
9 `exterior` + 6 `detail` + 1 `top` + 1 `bottom`。对照只取 6 张（4 侧 + 顶 + 底），其余 11 张
（含 6 张拆解照）**没有进分数**。

| 掩膜 | photo id | 视角 | 六面清单 azimuth / elevation |
|---|---|---|---|
| `photos/0.png` | `1792833393279` | exterior | 0° / 5° |
| `photos/1.png` | `1792833393249` | exterior | 90° / 5° |
| `photos/2.png` | `1792833393211` | exterior | 180° / 5° |
| `photos/3.png` | `1792833393309` | exterior | 270° / 5° |
| `photos/4.png` | `1792833393176` | top | 180° / 88° |
| `photos/5.png` | `1792833393126` | bottom | 0° / −88° |

### 2.2 掩膜：拼图上手绘的粗多边形（`coarse-polygon`，各稿共用）

`out/astra-ab/masks.py`：把 6 张照片拼成 2×3 的 `six.jpg`（每格 300×400），在拼图上手工描 6 条
外轮廓（39~47 顶点/条，共约 266 个顶点），按 `x' = (x − (j mod 3)·300)·w/300`、
`y' = (y − ⌊j/3⌋·400)·h/400` 缩放回原图，写 `photos/0.png … 5.png`；清单里记
`method: coarse-polygon`、`reviewed: true`、`sha256` 与绑死到照片字节的 `photoSha256`。

六份掩膜 sha256（前 16 位，工具校全长）：

| photo id | mask sha256 | photo sha256 |
|---|---|---|
| `1792833393279` | `815a64339c3e97ec…` | `f9f5a26a47b4286c…` |
| `1792833393249` | `6448f52deb38dbbc…` | `d3ec8b5027308cc6…` |
| `1792833393211` | `6d8d8f6f2514bcdd…` | `c38f429e58644c7c…` |
| `1792833393309` | `07f583fd1cfc2a6b…` | `7dc2740bf7fc34cf…` |
| `1792833393176` | `c269744034a42317…` | `72b389bc3f202242…` |
| `1792833393126` | `d23dfc3586c7220e…` | `fb59418aaf0fd67b…` |

要点：**只有外轮廓、没有内部孔洞**，边界是折线；所有稿用的是**同一份文件**（不是多次独立测量），
所以「掩膜一致」只能证明文件没被换过，不能证明掩膜对。

### 2.3 diff 口径：`--mode fixed --roll 0`

六份报告（A / B / C / C2 两条 / C3）逐字段核对一致：

| 项 | 值 |
|---|---|
| 模式 / 滚转 | `fixed` / `lockedRoll: 0` |
| 几何 / 投影 | `ldraw` 官方 `.dat` 真实几何 / `ortho`，渲染 640×640，掩膜 512 |
| 权重 | iou 0.45 / rawIou 0.18 / structure 0.22 / aspect 0.10 / color 0.05 |
| 权重指纹 | `9714c5f2cd360667052cc5171c4797d8b70905c252e6eaf4b15633f079adcf4e` |
| 降级 / 跳过视角 | 0 / `[]` |

**`--roll 0` 为什么必须锁**：不锁时 `fixed` 会在 4 个 90° 滚转里挑最高分，两个本应不同的角度可能
各自挑到同一个最优滚转，看起来「角度没影响」；锁死 0 之后各稿才在同一滚转角下比较。

### 2.4 方位角：A/C 与 B 的「正面」不是同一个面

| 组 | `meta.front` | 六面 azimuth |
|---|---|---|
| A（raw） | `+x` | 90 / 180 / 270 / 0 / 270 / 90 |
| B（kit） | `+z` | 0 / 90 / 180 / 270 / 180 / 0 |
| C（c） | `+x` | 与 A 完全相同（C 直接复用 `raw/six.photos.json`） |

`masks.py` 末尾的 `if g=='raw': p['azimuth']=(p['azimuth']+90)%360` 就是对 A 整体 +90°，用来对齐
`front=+x`。这**不是错误**，但意味着「第几张照片对应哪个面」在 A/C 与 B 之间不是同一个数字，工具把它
记成 `pose-azimuth-differs` warning（不拒绝）：逐照片分数可比，姿态标注不共享。

`ab.photos.json`（17 张）里的 `azimuth` 像 `photo-init` 自动推断的初值（同批还带自动主体框），
与六面清单在 `…3249`、`…3309` 上差 180°；打分以六面清单为准，但机位没有独立标定（见 §9）。

---

## 3. A/B/C 三组产物与转码链（C2/C3 见 §6）

### 3.1 A：独立原稿 → `adapt.mjs` 转码

```
raw/raw.json           任务方 generate.py 产出的 96 件原稿（数组）
raw/adapt.mjs          转成 brickbuild 0.2
raw/model.brick.json   96 件 + 4 个 subassemblies
raw/check-kit.json     转码结果的 brickkit validate（本文 A 组物理结论的来源）
raw/check.json         任务方自写 python 自检（另一套简化实体，见 §5.4）
raw/validation.json    转码后首轮 validate（88 件口径，见 §8）
```

### 3.2 B：`builder` 直接生成

`kit/gen.mjs` 用 `src/core/builder.js` 逐件搭建（无手写 JSON 坐标）：89 件 + 4 个
`mechanisms`（`type:'hinge'`，`restAngle = default = ±44°`），`kit/check.json` 0 error / 0 warning。

### 3.3 C：在 A 上做「人工指定替换」

`out/astra-ab/c/model.brick.json`（96 件 / 19 步 / 4 机关，`front=+x`），生成器
`scripts/repair-astra-mecha.mjs`（`--write`，无随机/无时间戳/无网络，重复执行逐字节一致）。
相对 A 只有两类改动：

**① 4 件原位替换**（`at/rot/up/step/颜色` 与 A 逐字相同，只换件号）：

| id | A 件号 | C 件号 | 颜色 | at | rot | up | step |
|---|---|---|---|---|---|---|---|
| `r66` | `30383` | `4081b` | 0 黑 | `[-2,14.5,-2]` | 180 | `-x` | 10 |
| `r67` | `30383` | `4081b` | 15 白 | `[-2,14.5,1]` | 0 | `-x` | 10 |
| `r70` | `30383` | `4081b` | 15 白 | `[2,14.5,-2]` | 180 | `+x` | 11 |
| `r71` | `30383` | `4081b` | 71 浅蓝灰 | `[2,14.5,1]` | 0 | `+x` | 11 |

**② 顶层 `subassemblies[]` 删除，改写成 `mechanisms[]`**：4 条 `hinge`，运动件
`r89+r90 / r91+r92 / r93+r94 / r95+r96`，`pivot` 由 `partConnectors()` 求 `44302` 的 bar 世界坐标
（`[±2.4, 15.75, ±2.5]`，不是 A 的板中面 `±2.2`），`restAngle = default = 45/−45/−45/45`。

**这两条都是「人工指定的替换规则」，不是通用自动修复**：规则本身（「肩部铰指板换成 1×1 带夹板，
让 `44302` 的 bar 被 clip 接住」）是人看完候选后定的，脚本只负责确定性重放 A 并把这条规则落到
4 个 id 上。它**不搜索**候选件、不适用于别的模型、也不会自己判断「哪件该换」。

可见件保留（`c/retention.mjs` 复算）：A 的 82 件可见件保留 78 件 = **95.12%**；BOM 口径
92/96 = 95.83%。丢失的正是那 4 件被替换的 `30383`。

### 3.4 坐标语义与 `adapt.mjs` 的转码限制

坐标（`raw/README.md` 自述，与 `docs/数据格式.md` 一致）：`x` 向画面右、`z` 向正面、`y` 向上，
原点在双脚中心地面；水平 1 格、纵向 1 薄片，普通砖高 3 片；`at` 是**旋转后**主体包围盒最小角，
**不计凸点、不计铰指**；普通长砖 `rot 0` 长边沿 x、`rot 90` 沿 z；`up` 默认 `'+y'`，侧装写 `'±x'/'±z'`。

| `adapt.mjs` 动作 | 影响 |
|---|---|
| `id = 'r' + (i+1)` 按下标分配 | 件 id 与「第几件」绑定，后续错误信息都用这套 id |
| `44728` 重定位到 `at=[±4 或 −5, 5, z]` | 向下支架单独挪位 |
| 未显式写 `up` 且 `at` 非整数 → `allowFloat: true` | 承认包围盒最小角不在整格上（A 有 8 处，均为灯柱） |
| `up` 为 `-x` 的件内缩 0.4 格（`3039`/`87087` 内缩 1.2 格） | 把凸点朝 −x 的件从贴合面挪开 |
| `up` 含 `x` 的件 `rot` 0↔90 互换；`3039`/`87087`/`30383` 按凸点朝向重排 `rot` | 侧装方向与长边方向对齐 |
| 下标 ≥ 88 的 8 件（四翼）写进顶层 `subassemblies[]`（`{parts, axis, pivot, restAngle}`） | **最贵的一条**，见下 |
| `meta.front = '+x'` | 与 B 的 `'+z'` 差 90°，六面清单整体 +90° |

**为什么写 `subassemblies[]` 是语义错误而不只是写法不同**：BrickKit 的装配计划
（`src/core/assembly/mounts.js` 的 `buildPlan`）只认 `modules[]` 里 `subassembly: true` 的模块 +
`parts[].module` 归属；顶层 `subassemblies[]` **不进装配计划**。后果在 validate 里直接可见：
`stats.subassemblies = 0`、`stats.mechanisms = 0`，四翼既非子组件也非铰接，8 件被搬到远处后
无人接住 → `floating` + `scattered-parts`。C 正是把这条改成 `mechanisms[]` 才让它变成 4 个真铰链。

---

## 4. 视觉对账（A/B/C，按 photo ID 配对）

| photo id | 视角 | A | B | C | Δ(C−A) |
|---|---|---|---|---|---|
| `1792833393126` | bottom | 0.8532 | 0.8636 | 0.8512 | −0.0020 |
| `1792833393176` | top | 0.8472 | 0.8037 | 0.8435 | −0.0037 |
| `1792833393211` | exterior | 0.8762 | 0.8915 | 0.8772 | +0.0009 |
| `1792833393249` | exterior | 0.8777 | 0.8079 | 0.8804 | +0.0027 |
| `1792833393279` | exterior | 0.8899 | 0.8978 | 0.9003 | **+0.0104** |
| `1792833393309` | exterior | 0.8732 | 0.8205 | 0.8697 | −0.0035 |

均值与门禁：

| 指标 | A | B | C |
|---|---|---|---|
| `overall.score` | 0.8695714455304996 | 0.8474985797010762 | **0.870373873785408** |
| `meanIoU` | 0.9119964451416159 | 0.8959024997935882 | 0.9121746318979954 |
| `meanPositionSim` | 0.9226082905062789 | 0.9111799340150162 | 0.9230758065572635 |
| `meanPeripheralIoU` | 0.8823255042984801 | 0.8615072841392962 | 0.8826046734139443 |
| `meanStructureSim` | 0.7842393263269534 | 0.7534653633158097 | 0.7848886605872146 |
| `meanColorSim` | **0.5123795760563579** | 0.4428312724505565 | 0.505563818831496 |
| `minPhotoScore` | **0.8472** | 0.8037 | 0.8435 |
| `meanInternalEdgeSim`（纯诊断） | 0.5506120722025324 | 0.4940896201847457 | 0.5496273524055519 |
| `structuralGate.passed` | true | true | true |

逐照片胜负（工具 `visual.scorePairwise`，用来防「均值差不等于优势」）：

| 对比 | 胜/负/平 | 单张最大幅值 | 均值差 | 单张幅值 ÷ 均值差 |
|---|---|---|---|---|
| B − A | B 胜 3 / A 胜 3 / 平 0 | −0.0699 | −0.0221 | 3.17× |
| **C − A** | **C 胜 3 / A 胜 3 / 平 0** | **+0.0104** | **+0.0008** | **12.95×** |
| C − B | C 胜 4 / B 胜 2 / 平 0 | +0.0726 | +0.0229 | 3.17× |

读法：

- **C 的「领先」是一张照片撑起来的**：`…3279` +0.0104，其余 5 张里 2 升 3 降、量级 ≤0.0037；
  C 的最差视角（0.8435）比 A 的最差视角（0.8472）还低。0.0008 在 6 张照片上等于总分动 0.0048，
  而手绘掩膜的边界误差**没有实测**，无法证明这 0.0048 不是掩膜噪声 → **不能据此宣称 C 优于 A**。
- **颜色只占 0.05 权重**：A 的配色最接近实拍（0.5124），C 次之（0.5056），B 最差（0.4428）。
  A/B/C 三份报告都带 `color-shift` 处方（例：实拍 Medium Nougat(84) vs 渲染 Dark Red(320)，Lab 距离 34.8，
  见 `raw/six/report.json` 的 `prescriptions`），说明配色是共性偏差，不是 B 一家的问题。
- `meanInternalEdgeSim` 只是「缝的纹理像不像」的诊断，不进 `score`、不进门禁、不影响退出码。

> 同一模型的 C2 / C3 六面分数另列在 §6.1 / §6.2（C3 = **0.8718**）。

---

## 5. 物理校验（validate，单列，不并入视觉分）

### 5.1 概览

| | A | B | C |
|---|---|---|---|
| 源文件 | `raw/check-kit.json` | `kit/check.json` | `c/validate.json` |
| `ok` | **false** | true | true |
| errors | 5 = `overlap`×4 + `floating`×1 | 0 | 0 |
| warnings | 9 = `vertical-through-seam`×8 + `scattered-parts`×1 | 0 | **8 = `vertical-through-seam`×8** |
| 件数 / 机关数 | 96 / 0 | 89 / 4 | 96 / 4 |
| 连通块 / 最大块 | 5 / 91.67% | 1 / 100% | 1 / 100% |
| 现场重跑（seam+motion 全开） | 5 / 9，`match` | 0 / 0，`match` | 0 / 8，`match` |

> 同一模型的 C2 / C3 物理结果另列在 §6.1 / §6.2（C3 是 **0 error / 0 warning**）。

### 5.2 A 的具体错误（照着改就有靶子）

```
overlap  r66×r68 格子 [-3,17,-2]      r67×r68 格子 [-3,17, 1]
         r70×r72 格子 [ 2,17,-2]      r71×r72 格子 [ 2,17, 1]
floating 8 件：r89 r90 r91 r92 r93 r94 r95 r96
```

- 4 处穿模：`30383`（1×2 铰指板，目录 `h=2` 片即 0.8 格厚）与 `3020`（1×4 侧装板，0.4 格厚）在
  肩线 `y=14.5` 上真实交叠 0.4 格。这 4 条与 `raw/validation.json`（转码前首轮）**逐字相同**，
  说明穿模不是 `adapt.mjs` 挪出来的（`-x` 侧两件同时内缩 0.4、`+x` 侧不动，相对关系未变）。
- 8 件悬空：四翼的 `44302`+`41769/41770`，见 §3.4 的 `subassemblies[]` 语义问题。
- 8 段通缝：`x=±1,±2`、`z=±1,±2`，高 7~15 片；两侧贴死但整段没有零件横跨，缝隙上下 1 片内也无跨接件。

### 5.3 C：修掉 error，但 8 条通缝一条没消

C 的 `c/validate.json`：`ok: true`，`errors: []`，`warnings` 8 条全部 `vertical-through-seam`，
平面与高度与 A **完全同址**：

| # | 平面 | 高度 | 片区间 |
|---|---|---|---|
| 1–2 | `x = ±2` | 10 片 | y 7..17 |
| 3–4 | `z = ±2` | 15 片 | y 7..22 |
| 5–8 | `x = ±1`、`z = ±1` | 7 片 | y 10..17 |

**为什么没消**（`c/审计与六面报告.md` §3.2，脚本 `probeCrosser()` 每次现算）：跨缝件的定义是
「实体盒在平面两侧各伸出 > 0.1 格」，而本模型这 8 个平面两侧被实心占满（外侧 0.4 格侧装装甲、
内侧 1 格厚 `22885` 墙，装甲覆孔必须正对墙侧凸点）。三条候选路线实测：

| 候选 | 结果 |
|---|---|
| `3031`（4×4 板）`[-2,17,-2]` | 要拆掉可见的上机身壳 `r35–r38` |
| `3004`（1×2 侧装砖）挂 `r35` 内侧 | 要删可见肩板 `r65` |
| `3020` `[-3,10,-2]` | 实体不冲突，但整件外扩 0.6 格 → 改外轮廓（撞 diff 的外围指标） |

这三条只说明**已试的这三种走法都不能同时满足「0 warning」与「不改可见件 / 不改外轮廓」**：
既不构成「只剩两条路」的证明，也不构成「通缝无法消除」的证明；同一模型的 C2 两个变体另列在 §6
（通缝从 8 降到 4，仍未清零）。
本轮的选择是「保外观、如实报通缝」。

所以 **C 是「0 error 但 8 warning」**，不是干净模型；把 `ok: true` 当「结构没问题」与前面 B 组的
「零警告要证明审计开着」是同一类误读。（C2 拆芯把通缝降到 4，C3 才降到 0，见 §6。）

### 5.4 4081b 与 44302 之间只有「抽象连接」，没有实物兼容证据

C 让四翼接上主体的依据是连接器层：`catalog/parts.json` 里 `44302.bars = [[0,0.4,1.5,"x",0.45]]`、
`4081b.clips = [[0,0.4,1,"+z"]]`；在 `up=∓x`、翼根 `rot=0/180` 下两者的世界坐标与轴向重合，
于是 `partsConnected` 为真、`mech-axis`（容差 0.15 格）通过。**这只证明了「目录声明的接口对得上」**：

- `4081b` 是 **1×1 灯环板**（`Plate 1 x 1 with Light Ring`），环口不是合页指：目录把它归为 `clip`，实物上却不是合页配对；C2 改用同族 `44301↔44302` 才算真合页族（§6）；
- 没有验证这套配对的**夹持力**、反复开合的磨损、以及真实零件的公差；
- BrickKit 把 bar/clip 建在**板顶面**（±2.4），A 的 `subassemblies` pivot 在板中面（±2.2）——
  C 按连接器口径建轴，两种口径差 0.2 格；
- 全程**没有实物试拼**，也没有做过一件真零件去试这组配对。

结论：四翼「连通」是连接器语义上的连通，不是实物可装性的证明。

### 5.5 A 组自写 python 自检为什么说「没问题」

`raw/check.json`（任务方 `generate.py`）自述 `count: 96`、`overlap: []`、`contact_components: [96]`、
`unbacked_pairs: 0`；BrickKit 报 4 处穿模 + 8 件悬空。差异来自**实体模型不同**：任务方用的是
「水平凸多边形分离轴 + 高度区间」的简化实体（自述「不含真实管壁、铰齿、凸点干涉」），BrickKit 用
LDraw 官方几何的 `partBoxes`（`30383` 的铰指、`3020` 的侧装外形都在里面）。不是谁算错，是两条链路
回答的不是同一个问题。

---

## 6. C2 与 C3：同一模型的连续修复（96 / 113 / 98 件）

### 6.1 C2 的两个变体（96 / 113 件）

C2 是同一模型的**另一条修复路线**：肩部 4 件 `30383` 换成**同族真合页** `44301`（单指端），与翼根的
`44302`（双指端）配对（单指插双指、齿面互锁）；为此删掉被占位的 `r65/r69`（`3022`）、把 `r67/r71`
沿 z 平移 1 格、补 2 件 `3710`，净件数仍 96。「拆芯」变体再加一步：把隐藏芯架拆成 `3004/3023/…` 的框
（`22885` 由 16 件减到 12 件），让 2 格宽件跨过内缝。

| | C2 基准（96 件） | C2 拆芯（113 件） |
|---|---|---|
| 模型 | `c2/model.brick.json` | `c2/model.split.brick.json` |
| 件数 / 步数 / 件号 / 颜色 | 96 / 19 / 24 / 14 | 113 / 19 / 26 / 14 |
| validate（均 0 error） | `c2/validate.plain.json`（`stats.parts: 96`） | `c2/validate.split.json`（`stats.parts: 113`） |
| 通缝 `vertical-through-seam` | **8** | **4** |
| 连通块 / 机关 | 1 / 4 | 1 / 4 |
| 六面报告 | `c2/six/report.json` | `c2/six-split/report.json` |
| 视觉总分 / 最低单视角 | 0.8676 / 0.8277 | 0.8676 / 0.8298 |
| 可见件保留率 | **93.90%**（77/82） | **91.46%**（75/82） |
| BOM 保留率 | **93.75%**（90/96） | **86.46%**（83/96） |
| 保留率明细 | `c2/retention.json` | `c2/retention-split.json` |

1. **通缝只减半，没有清零**（8 → 4）：拆芯消掉的是四条**内缝**（`x=±1`、`z=±1`，7 片高 y10..17），
   剩下四条**外缝**（`x=±2` 10 片、`z=±2` 15 片）——外侧装甲与墙体面贴面那批仍然没有零件跨过。
2. **保留率全部未达标**：C 的目标线是可见件 ≥95%，C2 的 93.90% / 91.46%、BOM 93.75% / 86.46% 全在线下；
   丢的可见件是 `r65`（`3022`，被 2 格长的 `44301` 占位）与拆芯后多丢的 `r17/r21`（`22885` 侧墙）。
   这也验证了 C 阶段 `c/改动清单.md` 的预判「用 44301 会把可见件保留率压到 93.9%」——实测正是 93.90%。
3. **视觉更低**：两个变体都是 0.8676，低于 A 0.8696 与 C 0.8704（同一批照片、同一份掩膜、同一把尺子）；
   变体之间差 0.0001，属噪声级。**代价更高、分数更低**，C2 不是「更好的修复」。
4. **未实拼**：两稿都只做了几何/连接器层校验；`44301↔44302` 虽是同族棘轮合页，啮合间隙、齿角、
   夹持力与开合寿命都没验证过——与 C 的 `4081b↔44302`（灯环板，环口不是合页指）一样，属于
   **连接器抽象层面成立、实物未验收**（§5.4）。

> **审计文件不要交叉配对**：主候选的 validate 是 `validate.plain.json`（`stats.parts: 96`），拆芯变体的是
> `validate.split.json`（`stats.parts: 113`）；后者由原组从 `validate.json` 改名而来。目录里若同时存在
> 旧名 `validate.json`，**一律按 `stats.parts` 认领**：96 配 `six/`，113 配 `six-split/`；配错一次就会把
> 「4 条通缝」记到 96 件头上。

生成器：`scripts/repair-astra-mecha-v2.mjs`——`--plain` 构 96 件基准（不带则构 113 件拆分变体）、
`--seams` 跑通缝实验台 E0–E5、`--write` 写盘（变体用 `ASTRA_OUT2` 指到 `model.split.brick.json`）。

### 6.2 C3：最终阶段（98 件，0 error / 0 warning）

C3 的起点是 **C2 split**（113 件、4 通缝），不是 A；它用一组**手工指定的补丁 P1–P5** 把四条外缝也消掉：
底板重铺（瓷砖跨 `x=±2`，避开凸点顶侧甲）、删掉 12 件转角小塔、顶部 2×6 跨 `z=±2`、内跨缝改 5 片高
`22885`（`pL/pR`）、补 3 件内核落位。净件数 113 − 26 + 11 = **98**。

| | C3 |
|---|---|
| 模型 / 生成器 | `c3/model.brick.json` / `scripts/repair-astra-mecha-v3.mjs`（`--write` 写盘、`--only V10` 只看最终变体） |
| 物理 validate | `c3/validate.json`：**0 error / 0 warning**，98 件 / 19 步 / 4 机关 / 1 连通块 |
| 转换诊断 | `c3/diagnose.json`：`seamDiagnosis` 无通缝、无假连通悬臂 |
| 六面报告 | `c3/six/report.json`：**0.8718**（min 0.8514，门禁 PASS） |
| 可见件保留 | `c3/retention.json`：**89.02%**（73/82），BOM 86.46%（83/96） |
| 实验报告 | `c3/报告-C3外缝消除实验.md`（补丁表、V0–V11 变体实测） |

1. **修复链里第一次 0 error / 0 warning**：本条已用 `validate --seam-audit --motion-audit` 现场重跑复核
   （0 / 0、98 件、4 机关、1 连通块），`convert-diagnose` 的 `seamDiagnosis` 也是 0 通缝、0 假连通悬臂。
2. **分数只比 A 高 0.0022**：0.8718 vs A 0.8696（C 0.8704、C2 0.8676）；而且这 0.0022 主要来自顶视一张
   （`…3176` +0.0170，是均值差的 7.6 倍），另 3 张还略降——**不能读成「C3 明显更像实拍」**。
3. **保留率掉到 89.02%（73/82），距 95% 更远**：多丢 `r16`（`3031` 底板）与 `r39`（`3020` 顶板），
   它们本身是可见件但不跨外缝，只能换成跨缝件；BOM 与 C2 split 相同（86.46%）。
4. **代价是两处结构让形**：`z1`（y6..7）与 `g1`（y22..23）为跨 `z=±2` 各向 z=±3 伸出 1 格，在底板/顶盖
   同一层留下 **4 个 1 格小台阶**；下段躯干 y7..12 的 4×4 截面 16 格里只剩 9 格有料，是**中空 + 斜撑**
   （被装甲与底板/顶板围住，六视角看不到）。validate 只保证不自交与连通，**不保证**这种结构抗压/抗扭。
5. **同样是手工策略、同样未实拼**：P1–P5 是人看完实测冲突后指定的补丁序列（死路清单见 `c3/报告-C3外缝消除实验.md` §3.1），
   不是搜索出来的通用修复；`44301↔44302` 仍是同族配对未实拼（§5.4）。
6. 想折中可用脚本里的 `--only V5`：101 件、2 条 `z` 缝，保留率介于 C3 与 C2 split 之间。

> 注：`c3/model.brick.json` 的 `meta.name` 已由 `scripts/repair-astra-mecha-v3.mjs` 写成
> 「四翼机甲 · C3 跨缝修复」（C2 两个模型保持原名不动），因此 `c3/six/report.json` 的
> `provenance.model.summary.name` 也是该名称、`provenance.model.hash` 随名称变化后由工具重算；
> 改名前的同一模型（仍带 C2 名称）备份在 `out/orca-mecha/c3-before-title/`，除 `meta.name` 外逐字段相同。

### 6.3 连接器家族口径收紧后的复验（2026-12-14，通用 T2）

**变了什么**：通用 T2 增加了连接器家族兼容检查，把「abstract clip/bar 同点同轴」从「已证实配对」
降级为「未证实」。`44301 + 44302` 是同族互补的单指/双指端，仍算真实铰接；**`4081b + 44302` 不算**——
`4081b`（Plate 1×1 with Light Ring）的环口不是合页指，目录里也没有它的啮合齿证据。
这一改动**只影响 `validate` 对 C 的判定**：C / C2 / C2 split / C3 四件稿的零件、坐标、机关 pivot/axis
**一个字节都没改**（C 的结构指纹仍是 `2ddda0a1…`），diff 六面分数也不受影响（几何没动）。

| | 历史（pre-T2，本文 §1 / §6.1 记录的就是这一套） | 现复验（T2 之后） |
|---|---|---|
| C `validate` | 0 error / 8 warning / 1 连通块 / 4 机关 | **5 error / 9 warning / 5 连通块 / 4 机关**（预期失败的负样本） |
| C 的失败签名 | — | `floating`：`r89…r96`（8 件四翼悬空，最大块 88/96 = 91.67%）；`mech-axis`×4：`r89/r90`、`r91/r92`、`r93/r94`、`r95/r96` |
| C2 基准（96 件） | 0 error / 8 warning / 1 连通块 / 4 机关 | **不变** |
| C2 split（113 件） | 0 error / 4 warning / 1 连通块 / 4 机关 | **不变** |
| C3（98 件） | 0 error / 0 warning / 1 连通块 / 4 机关 | **不变** |
| 归档 `c/validate.json` | 0 error / 8 warning | **仍是存档原文（历史）**，未被改写 |

三条读法：

1. **C 不再代表「修好的稿」**，而是「用错配连接器（灯环板代合页指）时的反面样本」。它仍然有复现价值：
   负样本能证明通用口径真的在拦。C2/C3 走的 `44301 + 44302` 同族合页路线才是通过项。
2. **`out/astra-ab/c/validate.json` 与 `c/six/report.json` 是历史存档，不改写**。
   `node tools/astra-compare.mjs --root out/astra-ab --groups A=raw,C=c --revalidate` 会如实报
   「C 现场重跑 ok=false errors=5 warnings=9；与存档 mismatch」——这是工具的设计行为（存档 vs 现场交叉核对），
   不是工具缺陷；`test/astra-compare.test.mjs` 断言的是**存档**（`report.physical.C.recorded.*`），
   不带 `--revalidate`，因此仍然全绿（26/26）。
3. **机器可复算的版本在夹具里**：`test/fixtures/astra-mecha/` + `node scripts/replay-astra-mecha.mjs`
   从唯一原稿离线重建四件稿并按「C 负样本签名 / C2·C2 split·C3 严格成功」对账；
   口径、命令与局限见 [`docs/astra-replay.md`](astra-replay.md)。

> 时间线备注：15:27 的 T2 集成状态就是上表「现复验」一列；15:29–15:40 之间共享 `src` 出现过一次
> 「连接器所有者信息在姿态变换时丢失」的回归（把语义短暂反过来：`44301+44302` 不连通、
> `4081b+44302` 反而连通，C2/split/C3 各报 1 个 `floating`），15:41 由连接器负责人修复。
> 本文引用的现行数字全部取自**修复后**连续三次一致的重跑。

---

## 7. 耗时与额度

### 7.1 独立组：模型 + 六面自查 9 分 14 秒，worker 回报再 +51 秒

| 时刻（+08:00） | 事件 | 出处 |
|---|---|---|
| 09:35:38 | 独立组开始 | `raw/README.md`、`raw/check.json` 的 `start` |
| 09:44:52 | 模型与六面自查完成 | `raw/README.md` |
| 09:45:43 | worker 回报（Orca 消息） | 派工方记录 |

`09:44:52 − 09:35:38 = 9 分 14 秒`；到 worker 回报再 51 秒。任务卡目标「约 10 分钟」，实际吻合。
注：`raw/check.json` 的 `end` 字段写 `09:44:51`（生成器自记，比 README 早 1 秒），本文以 README 的
`09:44:52` 为准。掩膜制作不在这个区间内（`photos/0.png…5.png` 落盘于 09:49）。

### 7.2 消耗：只有一句用户记录，其余全部未知

> **Team 总消耗 44%，均摊 22%（约两成）。**

必须连着读的三个限定：

1. **范围只到最初的 A/B 与共享评估**：这是最初 A/B 两组连同共享的评估工作（读图、掩膜制作、复核、渲染）
   的用户记录；C、C2、C3 都是后续修复阶段，**没有独立计量消耗**，也**不参与**这 22% 的均摊。
   所以 44%/22% 不能当作「A+B+C+C2+C3」的成本，**后续各阶段的用量未知**。
2. **含共享开销**：上面的成本被多组共用，不是某一组独占。
3. **不代表独立测量**：这是用户在会话层面的观察，不是仪器测出的单组用量；「22%」是均摊记账。

`out/astra-ab/` 下**没有**逐组 token/费用记录（没有 `usage.json`），因此 A/B/C 三组在工具输出里都是
`未知`/`null`——**不填 0、不做估算**。要记就写文件（工具原样搬运，不做换算）：

```jsonc
// <root>/usage.json —— Team 级（也接受 "team": {...} 包一层）
{ "totalPct": 44, "amortizedPct": 22, "source": "user-recorded",
  "note": "含共享开销，不代表独立测量", "sharedOverhead": true, "independentMeasurement": false }

// <组目录>/usage.json —— 逐组（字段缺失保持 null，不会被补 0）
{ "tokens": 123456, "cost": 1.25, "currency": "USD", "wallMinutes": 9.2 }
```

---

## 8. 更正：「88 件」是两个互不相干的来源

本文件上一版把两件事混成一件，这里更正。

| | 出处 | 含义 |
|---|---|---|
| **① 项目已知样例 88 件** | `README.md` 的目录说明：`examples/ … mecha（四翼重装侦察机甲塔，88 件实物重建样本）`，即 `examples/mecha.brick.json` | 仓库早就公开写明的**另一个样本**的件数 |
| **② `raw/validation.json` 的 88** | 本实验转码后**首轮** validate | 96 件里 **8 件被拒收**，`stats.parts` 只统计通过校验的件数，于是 88 |

②的 8 件拒收记录（`raw/validation.json` 的 `errors`）：

```
r75 / r76 / r79 / r80 / r83 / r84 / r87 / r88：at 必须是 3 个整数 [x, 层, z]
```

被拒的是 45° 斜装翼件——旋转后包围盒最小角落在半格上（如 `x=-4.109188`）。`adapt.mjs` 把它们
改成整格 `at` 并搬进 `subassemblies[]` 后，`at` 错误消失，但 4 处穿模、8 件悬空、8 段通缝
**一条没少**（`raw/check-kit.json` 与 `raw/validation.json` 的 overlap 消息逐字相同）。

两件事的关系：**没有关系**。①是 `examples/mecha.brick.json` 这个独立样例的件数，②是本稿首轮的计数口径；同一个「88」纯属巧合，
拿①去解释②（或反过来）都会得出错误结论。它的真正教训是：`stats.parts` 是**通过校验的件数**，
不是模型件数；读 validate 输出必须同时看 `errors` 的数量与 `stats`，否则会把「被拒 8 件」
误读成「模型只有 88 件」。

---

## 9. 局限（读结论前必须一起读）

1. **只量 6/17 张照片**：内部结构与背面细节基本没被量化，6 张拆解照未参与打分。
2. **掩膜是手绘粗多边形**：只有外轮廓、无内部孔洞，边界误差会同时抬高/压低同一张照片上所有组的分数。
   这个误差**没有实测**（没有真值掩膜可对），量级未知，因此**不能排除**它对 0.0008 均分差与排名的影响。
3. **所有稿共用同一份掩膜文件**：一致性是设计结果，工具只能证明文件字节没被换过。
4. **颜色权重仅 0.05**：总分对配色几乎不敏感，配色要另看 `colorSim` 与 `color-shift` 处方。
5. **姿态标注不共享**：A/C `front=+x`、B `front=+z`，azimuth 整体差 90°；分数可比，标签不共享。
6. **没有实物试拼**：A/B/C/C2/C3 全部没有真零件验证。validate 通过只证明静态姿态下几何/扣合/连通成立；
   C3 的 `44301↔44302` 虽是同族合页，仍是连接器语义配对，且下段躯干是**中空 + 斜撑**（§5.4、§6.2）。
7. **C/C2/C3 都不是通用修复器**：规则与补丁序列都是人定的（C 只改 4 个 id，C3 是 P1–P5 手工补丁），
   不搜索候选、不泛化到别的模型（§3.3、§6.2）。
8. **通缝清零的代价**：C 与 C2 都没清零（8 / 4 条）；C3 做到 0 warning，但保留率降到 89.02%，
   还留下 4 个 1 格台阶与中空躯干（§6.2）——`ok: true` 仍不等于「结构无问题」。
9. **样本量是一个模型的多个同源方案**：A（独立原稿）、B（BrickKit 生成）、C（由 A 派生）、
   C2（两条）、C3（由 C2 split 派生）；除 B 外都不是独立实现，只能当「同一稿的改动前后」看，
   跨实现比较只有 A vs B 一对，且混着掩膜与机位的共同误差。
10. **机位未独立标定**：17 张清单的 `azimuth` 像自动推断初值，与六面清单在两处差 180°。
11. **`out/` 被 git 忽略**：仓库里没有照片与产物，复现需自备本地数据；本文不含原图与可分发产物。

---

## 10. 优先改进（按投入产出排序）

1. **通缝已经不是主要矛盾**：C3 已做到 0 warning（§6.2），代价是丢了 `r16`/`r39` 两块可见底板/顶板、
   可见件保留跌到 89.02%。下一轮应把目标从「消通缝」换成「保留率 ≥95% + 结构强度」；
   已试方向与代价见 §5.3 与 `c3/报告-C3外缝消除实验.md` §3.1。
2. **把修复策略从「手工补丁」升级成「可搜索」**：C 是 1 条人工规则、C3 是 P1–P5 五条人工补丁；
   要成为通用能力，需要候选件枚举 + 代价函数（可见件保留率、外轮廓变化、穿模/连通/通缝增量）+ 门禁回放。
   `probeCrosser()`、`retention.mjs`、`c3/probe.mjs`/`seginfo.mjs` 已经是这几块的雏形。
3. **给「连接器语义」与「中空结构」补物理证据**：`44301↔44302`（C3）与 `4081b↔44302`（C）都需要真零件试装
   （夹持力、开合寿命、0.2 格轴差）；C3 的中空 + 斜撑躯干还要做承重/抗扭评估。在此之前，凡涉及
   bar/clip 与承重的结论都要标「未实物验证」。
4. **补视角**：把 6 张拆解照纳入对账（`kind: detail` 单列诊断，或用 `scope` 排除整机门禁）。
5. **换掉粗多边形掩膜**：像素级分割或逐像素手工修正。掩膜误差没有被实测，在它被量化之前，
   0.00x 量级的分数差无法排除「只是掩膜噪声」这一解释。
6. **配色单独出一列**：把颜色从 0.05 权重里提出来报「配色正确率」，别藏在总分里。
7. **`--revalidate` 变硬门槛**：任何「零警告」都必须由现场重跑证明（A/B/C 三组已是工具跑的；C2/C3 也已现场复核）。

---

## 11. 复现实验步骤

前置：仓库根目录执行；`out/astra-ab/` 与 17 张原图需自备（Git 里没有）。

```bash
# 1) 六面清单与掩膜（会重写 raw|kit/six.photos.json 与 photos/0..5.png，先备份）
cd out/astra-ab && python masks.py --reviewed && cd ../..

# 2) A 组（validate 会以退出码 1 结束，属预期：它确实不通过）
node cli/brickkit.mjs validate out/astra-ab/raw/model.brick.json \
  --photos out/astra-ab/raw/six.photos.json --seam-audit --motion-audit --pretty \
  > out/astra-ab/raw/check-kit.json || true
node cli/brickkit.mjs diff out/astra-ab/raw/model.brick.json \
  --photos out/astra-ab/raw/six.photos.json --dir out/astra-ab/photos \
  --mode fixed --roll 0 --out-dir out/astra-ab/raw/six

# 3) B 组
node cli/brickkit.mjs validate out/astra-ab/kit/model.brick.json \
  --photos out/astra-ab/kit/six.photos.json --seam-audit --motion-audit --pretty \
  > out/astra-ab/kit/check.json
node cli/brickkit.mjs diff out/astra-ab/kit/model.brick.json \
  --photos out/astra-ab/kit/six.photos.json --dir out/astra-ab/photos \
  --mode fixed --roll 0 --out-dir out/astra-ab/kit/six

# 4) C 组：只读复跑（下面写 out/tmp-c-repro/，不动 out/astra-ab/c/ 的任何文件）
node scripts/repair-astra-mecha.mjs                        # 只打印校验，不写盘
ASTRA_OUT=out/tmp-c-repro/model.brick.json node scripts/repair-astra-mecha.mjs --write   # 幂等重放到临时目录
node cli/brickkit.mjs validate out/astra-ab/c/model.brick.json \
  --photos out/astra-ab/raw/six.photos.json --seam-audit --motion-audit --pretty \
  > out/tmp-c-repro/validate.json
node cli/brickkit.mjs diff out/astra-ab/c/model.brick.json \
  --photos out/astra-ab/raw/six.photos.json --dir out/astra-ab/photos \
  --mode fixed --roll 0 --out-dir out/tmp-c-repro/six    # 把 tmp-c-repro 换回 out/astra-ab/c 就是原作者的重写方式；本次验收未执行，C 目录保持 11:48–11:55 原样

# 5) C2 两个变体：只读复跑（写 out/tmp-c2-verify/，不动 out/astra-ab/c2/；C2 也复用 A 的六面清单）
mkdir -p out/tmp-c2-verify
node scripts/repair-astra-mecha-v2.mjs --seams            # E0–E5 通缝实验台，只打印
node cli/brickkit.mjs validate out/astra-ab/c2/model.brick.json \
  --photos out/astra-ab/raw/six.photos.json --seam-audit --motion-audit --pretty \
  > out/tmp-c2-verify/validate.plain.json
node cli/brickkit.mjs validate out/astra-ab/c2/model.split.brick.json \
  --photos out/astra-ab/raw/six.photos.json --seam-audit --motion-audit --pretty \
  > out/tmp-c2-verify/validate.split.json
node cli/brickkit.mjs diff out/astra-ab/c2/model.brick.json \
  --photos out/astra-ab/raw/six.photos.json --dir out/astra-ab/photos \
  --mode fixed --roll 0 --out-dir out/tmp-c2-verify/six
node cli/brickkit.mjs diff out/astra-ab/c2/model.split.brick.json \
  --photos out/astra-ab/raw/six.photos.json --dir out/astra-ab/photos \
  --mode fixed --roll 0 --out-dir out/tmp-c2-verify/six-split
node out/astra-ab/c/retention.mjs out/astra-ab/raw/model.brick.json out/astra-ab/c2/model.brick.json \
  > out/tmp-c2-verify/retention.json
node out/astra-ab/c/retention.mjs out/astra-ab/raw/model.brick.json out/astra-ab/c2/model.split.brick.json \
  > out/tmp-c2-verify/retention-split.json

# 6) C3 最终阶段：只读复跑（写 out/tmp-c3-verify/，不动 out/astra-ab/c3/）
mkdir -p out/tmp-c3-verify
ASTRA_OUT3=out/tmp-c3-verify/model.brick.json node scripts/repair-astra-mecha-v3.mjs --write   # 重生到临时目录
node cli/brickkit.mjs validate out/astra-ab/c3/model.brick.json \
  --photos out/astra-ab/raw/six.photos.json --seam-audit --motion-audit --pretty \
  > out/tmp-c3-verify/validate.json
node cli/brickkit.mjs diff out/astra-ab/c3/model.brick.json \
  --photos out/astra-ab/raw/six.photos.json --dir out/astra-ab/photos \
  --mode fixed --roll 0 --out-dir out/tmp-c3-verify/six
node out/astra-ab/c/retention.mjs out/astra-ab/raw/model.brick.json out/astra-ab/c3/model.brick.json \
  > out/tmp-c3-verify/retention.json

# 7) 三组对照 + 额度台账（A/B/C 的数字出自这一步）
#    C 没有自己的 six.photos.json，必须用 --photos C=… 指到 A 的清单
node tools/astra-compare.mjs --groups A=raw,B=kit,C=c \
  --photos C=../raw/six.photos.json --revalidate

# 8) 回归（26 个用例，含三组真实数据的钉子）
node --test test/astra-compare.test.mjs
```

工具 `--json` 的 `reproduce[]` 覆盖 A/B/C 三段（含 `--photos C=…`）；C2 与 C3 按第 5 / 6 步单独跑。

---

## 12. 一页速查

| 问题 | 答案 | 证据 |
|---|---|---|
| C 比 A 强吗？ | 不能这么说：优势全在 `…3279` 一张（12.95× 集中度），C 最差视角还更低 | §1、§4 |
| 谁能拼？ | 都不算：A 5 error；C 0 error 但 8 条通缝；C2 拆芯 4 条；C3 0/0 但保留率 89.02% 且未实拼；B 0/0 且单连通 | §5、§6 |
| C 改了什么？ | 4 件 `30383→4081b` 原位替换 + `subassemblies[]`→`mechanisms[]`（4 铰） | §3.3 |
| C 的铰链可信吗？ | 只有连接器语义配对（bar↔clip），无实物夹持/寿命证据，轴另有 0.2 格口径差 | §5.4 |
| C2 试出了什么？ | `44301` 同族合页：通缝仍 8、保留率 93.90%；拆芯后通缝 4、件数 113、保留率 91.46%/86.46%；两稿都未实拼 | §6.1 |
| C3 干净吗？ | 修复链里唯一 0 error / 0 warning（98 件、4 机关），但保留率降到 89.02%、4 个 1 格台阶 + 中空躯干，未实拼；分数 0.8718 只比 A 高 0.0022 | §6.2 |
| 尺子一样吗？ | 一样：`fixed` + `roll 0` + 同权重指纹 + 同 `ldraw` 几何 | §2.3 |
| 消耗多少？ | Team 44% / 均摊 22%（**仅最初 A/B 与共享评估**的用户记录，不含 C/C2/C3；含共享开销、非独立测量）；逐组与后续阶段均**未知** | §7.2 |
| 「88 件」是什么？ | 两个无关来源：README 里 `examples/mecha` 是 88 件；`raw/validation.json` 是 96−8 被拒 | §8 |

---

## 13. 工具：`tools/astra-compare.mjs`

### 13.1 它做什么

把「两组/三组实验」变成一条可复跑的命令，并把三类易错判断固化成闸门：**样本一致才出结论**、
**配对只认 photo ID**（缺值即 `null`，不填 0）、**物理与视觉单列**（不合并成综合分）。

### 13.2 用法

```bash
node tools/astra-compare.mjs                                  # 默认 A=raw, B=kit
node tools/astra-compare.mjs --groups A=raw,B=kit,C=c --photos C=../raw/six.photos.json
node tools/astra-compare.mjs --revalidate                      # 现场重跑 validate（seam+motion）
node tools/astra-compare.mjs --json --pretty --out out/compare.json
node tools/astra-compare.mjs --no-verify-bytes                 # 跳过逐字节复核（约 50MB 读）
node tools/astra-compare.mjs --help
```

每组自动找三类输入（先命中者胜，形态不符继续找）：

| 输入 | 候选（相对组目录） | 形态要求 |
|---|---|---|
| diff 报告 | `six/report.json`、`report.json` | 有 `photos[]` 与 `overall` |
| 照片清单 | `six.photos.json`、`photos.json` | `photos[]` 每项有 `id` |
| validate | `six/check.json`、`check.json`、`check-kit.json`、`raw/check-kit.json`、`raw/check.json`、`raw/validation.json`、`validate.json`、`validation.json` | **必须有 `ok:boolean` 与 `errors[]`** |

形态要求是刻意的：`raw/check.json` 是 python 自检（键为 `start/end/count/overlap/…`），没有 `ok`，
混进来就会把「python 自检通过」冒充成「brickkit validate 通过」；工具跳过它并记录原因。

退出码：`0` 样本一致且对照已生成；`1` 样本不一致（拒绝出结论）；`2` 用法/输入错误。

### 13.3 会拒绝的情形（error）

`mask-mismatch`(掩膜不同)、`mask-bytes-drift`/`mask-file-missing`、`mask-photo-binding`、
`photo-bytes-mismatch`/`photo-bytes-drift`（不同照片或磁盘被换）、`photo-set-mismatch`、
`report-row-missing`/`report-row-not-declared`、`report-mode-mismatch`/`roll-mismatch`/`weights-mismatch`、
`photos-manifest-count-mismatch`、`model-version-mismatch`（报告与 validate 不是同一版模型）、
`group-dir-missing`/`check-override-miss`。

只告警：`pose-azimuth-differs`（组间方位角不同）、`weights-not-joint`（权重不是锁定 `JOINT_W`）、
`mask-unreviewed`、`check-missing`（物理列只能是未知）。

### 13.4 JSON 报告（`schema: "astra-compare/1"`）

```
{ schema, tool, generatedAt, root, photosDir, options,
  groups: [{ id, dir, name, front, partCount, steps, sources, loadIssues }],
  consistency: { ok, photoCount, photoIds, verifiedBytes, photos[], issues[] },
  physical: { <id>: { source, revalidated, recorded, fresh, agreement, audit } },
  visual:   { metrics[], groups: { <id>: { overall, gate, storedGate, gateAgree, photos[] } },
              overallDelta, scorePairwise, photos[], ranking, visualLeader },
  consumption: { policy, team, groups, recordedGroups, unknownGroups },
  verdict, caveats[], reproduce[] }
```

`physical.<组>.audit` 把「零警告」分成 `revalidated`（现场重跑）/ `recorded`（存档出现过同类 code，
证明闸门开着）/ `recorded-clean`（error 级且无条件判定的铰链）/ `unobserved`（**不知道查没查 → `null`**）/
`not-applicable`（如 A 无机关）。这就是为什么「存档 `warnings: []`」不能直接当「结构没问题」。

复用的既有能力：`evaluateStructuralGate`（`src/core/diff/attribution.js`，与 `brickkit diff` 同一份
一票否决实现，用于按逐照片行重算并与存档 `structuralGate` 交叉核对）、`JOINT_W`
（`src/core/diff/metrics.js`，锁定权重）、`hashFile`（`bench/lib/blob-hash.mjs`，bench 口径内容指纹）。

### 13.5 测试

```bash
node --test test/astra-compare.test.mjs       # 26 个用例，约 2.5 秒
```

合成夹具覆盖：一致样本配对、第三方组 Δ、掩膜/照片/集合/口径/版本不一致→拒绝、缺失消耗→unknown、
缺指标→null、审计证据分级、门禁交叉核对、`JOINT_W` 留痕、`--out` 拒绝覆盖输入、缺报告退 2。
真实数据回归（`out/astra-ab` 存在才跑）钉住三组：`A 0.8695714455304996`、`B 0.8474985797010762`、
`C 0.870373873785408`，`A errors = {overlap:4, floating:1}`、`C warnings = {vertical-through-seam:8}`。
注意：这些是**存档**值（C 的那行是 pre-T2 历史档），工具不带 `--revalidate` 时不重算；
现行口径下 C 的现场重跑结果见 §6.3。
