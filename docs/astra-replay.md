# 四翼机甲 · Astra：离线结构复现（原稿 A → C → C2 → C2 split → C3）

> 本文回答一个问题：**干净检出（没有 `out/`、没有原始照片、没有任何外部目录）能不能把
> 「四翼机甲 A 到 C3 的结构修复」重新跑出来，并且结果可机器验证？**
> 答案是能，但复现的是**结构**，不是**视觉**——两者的边界见 §2，务必不要把本文的通过读成
> 「已经和实拍对上」或「实物能拼」。
>
> **2026-12-14 通用 T2 收紧连接器家族口径后，这条链的结论变了**：`C` 不再通过，而是
> **预期失败的负样本**（§5）；`C2` / `C2 split` / `C3` 仍是**严格成功**，断言一条都没放宽。

- 原稿：`out/astra-ab/raw/model.brick.json`（A 组独立裸还原稿，96 件 / 19 步）
- 修复链：C（96 件）→ C2 基准（96 件）→ C2 split（113 件）→ **C3（98 件）**
- 相关脚本：`scripts/repair-astra-mecha.mjs` / `-v2.mjs` / `-v3.mjs`（生成算法未改）
- 新增薄入口：`scripts/replay-astra-mecha.mjs`
- 夹具：`test/fixtures/astra-mecha/`
- 回归：`test/astra-replay.test.mjs`

---

## 1. 一条命令

```bash
# 从夹具原稿复现 C / C2 / C2 split / C3 到系统临时目录，并对账件数、校验与失败签名
node scripts/replay-astra-mecha.mjs
```

典型输出：

```
四翼机甲 · Astra 离线结构复现
  原稿夹具  test/fixtures/astra-mecha/raw/model.brick.json  (sha256 6341d5097d68…)
  输出目录  C:\Users\<you>\AppData\Local\Temp\brickkit-astra-replay-xxxxxxxx
  产物        预期    件数  步数  机关  连通块  校验
  c          负样本     96    19     4      5  5 error / 9 warning (E:floating, E:mech-axis, W:scattered-parts, W:vertical-through-seam)
  c2         正样本     96    19     4      1  0 error / 8 warning (W:vertical-through-seam)
  c2Split    正样本    113    19     4      1  0 error / 4 warning (W:vertical-through-seam)
  c3         正样本     98    19     4      1  0 error / 0 warning
  负样本 c：4081b（灯环板）与 44302（双铰指）在通用 T2 的保守连接器家族口径下不再是真实铰接……
    锁定的失败签名：floating[r89,r90,r91,r92,r93,r94,r95,r96]；mech-axis[r89,r90]；mech-axis[r91,r92]；mech-axis[r93,r94]；mech-axis[r95,r96]
  ✓ 全部产物与夹具期望一致（件数 / 校验口径 / 失败签名 / 结构指纹）
  结果：通过（C 为预期失败负样本，必须按上述签名失败；C2/split/C3 为严格成功；视觉复测需原始实拍，不在本命令范围内）
```

常用参数：

| 参数 | 作用 |
|---|---|
| `--out-dir <dir>` | 指定输出目录（该目录不会被删除）；不指定则用系统临时目录，成功后自动清理 |
| `--json` | 输出机器可读摘要（`ok` / `expectedFailures[]` / `artifacts[]` / `problems[]`） |
| `--keep` | 保留默认临时目录，便于失败后现场排查 |
| `--raw <file>` | 换原稿（默认就是夹具里的唯一原稿） |
| `--print-expected` | 打印夹具元数据 JSON；只有在结构语义**经确认**变更后才用它重登记 |
| `-h` / `--help` | 帮助 |

退出码：`0` = 四件产物全部产出、且与夹具期望（正样本成功 / 负样本按签名失败）一致；
`1` = 任一步失败或任一项对账不符。

### 针对性回归

```bash
node --test test/astra-replay.test.mjs
```

该用例做四件事：① 把仓库的**最小可运行子集**（`src` / 三张零件表与 `catalog/assets-v1/overrides` 覆盖层 /
四个脚本 / 原稿夹具）复制到临时目录，得到一个**没有 `out/`、没有 `node_modules`、没有照片**的干净检出；
② 从一个与仓库无关的 cwd 调用复现入口，把产物写进另一个临时目录；③ 逐件断言件数 / 步数 / 机关 /
连通块 / error / warning **分类与失败签名** / 结构指纹（正样本必须 `ok:true` 且 0 error，负样本必须
`ok:false` 且按登记的签名失败）；④ 若本机存在 `out/astra-ab/c3/model.brick.json`，再做**逐字段**对比
（缺该目录时跳过，不影响干净检出的用例）。

---

## 2. 边界：什么能复现，什么不能

| 项目 | 离线结构复现（本入口 / 本用例） | 视觉复测（**需要原始实拍**） |
|---|---|---|
| 输入 | 原稿 JSON + `catalog/parts.json` + `catalog/parts-ldraw.json` + `catalog/colors.json` | 上述 + 12 张实拍照片 + `*.photos.json` 机位清单 |
| 输出 | `.brick.json` 四件稿 | `diff` 六面报告（`report.json`）、结构门禁 `structuralGate` |
| 断言 | 件数、步数、error/warning 分类与失败签名、连通块、4 个 hinge、结构指纹 | 逐照片 `score` / `silhouetteIoU` / `peripheralIoU` / `chiralMismatch` |
| 能被机器复算 | ✅ 完全确定性，无随机、无时间戳、无网络 | ❌ 依赖照片与机位标注；照片不入库 |
| 能否读成「与实拍一致」 | ❌ 不能 | ✅ 仅此一项能 |

具体说清楚三条容易被读宽的结论：

1. **0 error / 0 warning 不等于「实物能拼」。** 它只说明在 BrickKit 的连接器抽象里没有 3D 穿模、
   没有悬空、没有假连通、没有通缝，且 4 个 hinge 的扫掠不互撞。C3 **未实拼**。
2. **C2/C3 的合页是「连接器家族层面成立」。** C 稿用 `4081b`（灯环板）当夹口，只证明 bar↔clip
   抽象同点同轴，通用 T2 之后这条**不再算真实铰接**（§5）；C2/C3 换成 `44301 + 44302` 同族合页板，
   更接近实物棘轮合页，但仍**没有啮合与扭矩的实物证据**。
3. **视觉分数不能由本入口产生。** C3 的六面总分 0.8718、可见件保留 89.02%（73/82）等数字来自
   `out/astra-ab/c3/six/report.json` 与 `retention.json`，属本机私有产物，记录在
   [`docs/astra-mecha-comparison.md`](astra-mecha-comparison.md) §6.2；照片不在仓库里，无法二次复算。

若本机仍有实拍目录，视觉复测的完整命令（**本入口不执行、也不会自动跑**）是：

```bash
node cli/brickkit.mjs validate out/astra-ab/c3/model.brick.json \
  --photos out/astra-ab/raw/six.photos.json --seam-audit --motion-audit --pretty
node cli/brickkit.mjs diff out/astra-ab/c3/model.brick.json \
  --photos out/astra-ab/raw/six.photos.json --dir out/astra-ab/photos \
  --mode fixed --roll 0 --out-dir out/astra-ab/c3/six
```

照片与机位清单属于本机私有数据（`out/` 被 `.gitignore` 忽略），**不得提交**。

---

## 3. 夹具内容与来源

`test/fixtures/astra-mecha/` 只有两个文件：

| 文件 | 内容 | 为什么允许入库 |
|---|---|---|
| `raw/model.brick.json` | A 组独立裸还原稿本体（96 件 / 19 步 / 4 个静态斜装 subassembly） | 它是复现链的**唯一原稿**，没有它整条链无从开始；文件内只有零件号、颜色号、整数格坐标、步骤与 id |
| `expected.json` | 四件产物的**期望角色**（正样本 / 负样本）、件数 / 步数 / 机关 / 连通块 / 最大块占比 / error 与 warning 分类、失败签名、结构指纹（sha256），以及**冻结的历史留档** | 干净检出里没有本机产物可对比，这些是**必要的非照片元数据**；不含任何照片、掩膜、viewer、PDF |

明确**未**入库（都不在夹具里）：原始照片（`*.jpg`）、掩膜与审阅图、`diff` 六面报告、`model.viewer.html`、
`model.booklet.pdf`、`model.mpd`、本机绝对路径、个人信息。夹具原稿的 `sha256` 与
`out/astra-ab/raw/model.brick.json` 逐字节一致，并登记在 `expected.json#rawSha256`（复现入口每次都会校验）。

### 结构指纹口径

```text
sha256(JSON.stringify({
  meta: { name, front },
  parts: [ [id, part, color, at, rot, up, step, allowFloat], … ],
  mechanisms: [ [id, type, parts, pivot, axis, range, restAngle, default, evidence], … ],
  subassemblies: [ [id, parts, axis, pivot, restAngle], … ],
}))
```

只覆盖会改变几何 / 连接 / 机关的字段，**忽略 `note` 这类散文**：改注释不算结构变更，改坐标一定算。
`validate` 口径与 CLI 同源：`validate(model, catalog, { seamAudit: true, motionAudit: true, photos: null })`
（即 `brickkit validate --seam-audit --motion-audit`，包含 `seam-disconnected` /
`vertical-through-seam` / `cantilever-single-stud` / `stud-intrusion` / `hinge-overconstrained` /
`mech-collision` 六个码）。

### 正样本 vs 负样本的判定口径

| 角色 | 判定 |
|---|---|
| `success` | `ok === true` 且 `errors === 0`；件数 / 步数 / 机关 / 连通块 / warning 分类 / 结构指纹逐项相等 |
| `failure` | `ok === false` 且 `errors > 0`；**失败签名**（`errorCodes` + 每条 code 的零件集合）与登记值**完全一致**；连通块数与最大块占比、warning 分类、结构指纹逐项相等 |

负样本不是「失败就行」，也不是「失败就算过」：换成别的 error code、少一件悬空零件、连通块数不对、
或者它悄悄变回通过，都会被判不符（`test/astra-replay.test.mjs` 里有专门的对照用例）。

---

## 4. 复现链与四件产物的实测口径

`scripts/replay-astra-mecha.mjs` 不改任何生成算法，只是按顺序用环境变量把三个既有脚本的输入输出
改道到临时目录（三个脚本的默认入参与输出路径保持不变，见各脚本文件头）：

| 步骤 | 脚本与参数 | 环境变量 | 产物 |
|---|---|---|---|
| 1 | `repair-astra-mecha.mjs --write` | `ASTRA_RAW` → `ASTRA_OUT` | `c/model.brick.json` |
| 2 | `repair-astra-mecha-v2.mjs --plain --write` | `ASTRA_RAW` → `ASTRA_OUT2` | `c2/model.brick.json` |
| 3 | `repair-astra-mecha-v2.mjs --write` | `ASTRA_RAW` → `ASTRA_OUT2` | `c2/model.split.brick.json` |
| 4 | `repair-astra-mecha-v3.mjs --write` | `ASTRA_BASE`（= 步骤 3 产物）→ `ASTRA_OUT3` | `c3/model.brick.json` |

子进程环境会先剥掉继承来的全部 `ASTRA_*` 再注入本步的值，避免外部环境串味。

实测（与夹具 `expected.json` 逐项一致；连续三次重跑结果相同）：

| | C（**负样本**） | C2 基准 | C2 split | **C3** |
|---|---|---|---|---|
| 件数 / 步数 | 96 / 19 | 96 / 19 | 113 / 19 | **98 / 19** |
| 修复要点 | 4× `30383` → `4081b`（消肩部穿模） | 改 `44301`+`44302` 真合页族 | 拆隐藏芯架，通缝 8 → 4 | P1–P5 逐段消外缝，通缝 **4 → 0** |
| error | **5**（1 悬空 + 4 机构轴） | 0 | 0 | **0** |
| warning | **9**（8 通缝 + 1 散件） | 8（通缝） | 4（通缝） | **0** |
| 连通块 / 最大块 | **5 / 91.67%** | 1 / 100% | 1 / 100% | **1 / 100%** |
| 机关 | 4 个 hinge（均判无真实铰接） | 4 | 4 | **4** |
| 判定 | **按签名失败（预期）** | 严格成功 | 严格成功 | 严格成功 |

> 件数、步数、零件坐标、机关 pivot/axis 在 T2 前后**一个字节都没变**（C 的结构指纹仍是
> `2ddda0a1…`）。变的只是 `validate` 对「4081b ↔ 44302 算不算真实铰接」的判定。

---

## 5. C 为什么是「预期失败」的负样本

### 5.1 口径变化

- **pre-T2（2026-12-14 09:35–15:26，历史）**：连接器只按抽象几何认——`4081b`（Plate 1×1 with Light Ring，
  灯环板）的 clip 与 `44302`（Hinge Plate 1×2 with 2 Fingers）的 bar 在同一个世界坐标、同一条轴线上，
  就当作一对可扣合的连接器。C 因此是 **0 error / 8 warning / 1 连通块**，被当成「修掉 A 的 error」的正样本。
- **T2（2026-12-14 15:27 起，现口径）**：通用连接器家族兼容检查把「抽象同轴」降级为**未证实**。
  `44301 + 44302` 是同族互补的单指/双指端，仍算真实铰接；**`4081b + 44302` 不是**——
  灯环的环口不是合页指，目录里也没有它的啮合齿证据。于是 C 的四翼不再算被铰接住。

### 5.2 精确失败签名（本文件逐项锁定，不是「任意失败即通过」）

| code | 零件 | 含义 |
|---|---|---|
| `floating` | `r89 r90 r91 r92 r93 r94 r95 r96`（8 件） | 四翼整组没连到底座（最大块 88/96 = 91.67%，共 5 个连通块） |
| `mech-axis` ×4 | `r89,r90` / `r91,r92` / `r93,r94` / `r95,r96` | 4 个 hinge 的转轴上没有任何真实铰接连接器 |

加上 warning：8 条 `vertical-through-seam`（`x=±2`、`z=±2`、`x=±1`、`z=±1`）+ 1 条 `scattered-parts`
（5 个连通块、8 件没连到主体）。

### 5.3 历史 vs 现复验（两套数字都保留，不互相覆盖）

| | 历史（pre-T2） | 现复验（T2 之后） |
|---|---|---|
| C `validate` | 0 error / 8 warning / 1 连通块 / 4 机关 | **5 error / 9 warning / 5 连通块 / 4 机关** |
| C 的定位 | 「修掉 A 的 error」的正样本 | **预期失败的负样本** |
| C2 / C2 split / C3 | 0 error（8 / 4 / 0 warning） | **不变：0 error（8 / 4 / 0 warning）、1 连通块、4 机关** |
| C 结构指纹 | `2ddda0a1…` | **同一指纹**（几何没动） |

历史数字冻结在 `expected.json#history` 与
[`docs/astra-mecha-comparison.md`](astra-mecha-comparison.md) §6.3，**不参与断言**；当前数字在
`expected.json#models.c`，参与断言。

> 时间线备注：15:27 的 T2 集成状态下 C 是 5 error / 9 warning / 5 连通块（本文登记的就是这一状态）；
> 15:29–15:40 之间共享 `src` 出现过一次「连接器所有者信息在姿态变换时丢失」的回归，把语义短暂地
> 反过来（`44301+44302` 不再连通、`4081b+44302` 反而连通），C2/split/C3 一度各报 1 个 `floating`。
> 15:41 通用组修复后，连续三次复跑都稳定回到上表「现复验」一列——**本文件登记的是修复后的口径，
> 不是回归期的结果**。

---

## 6. 与本机 98 件稿的逐字段对比

在同时持有本机 `out/astra-ab/` 的机器上，`test/astra-replay.test.mjs` 会做两层对比：

1. **逐字段**（递归比较整份 JSON，含 `note`）：复现的 `c3/model.brick.json` 与
   `out/astra-ab/c3/model.brick.json` **完全一致，差异字段数 0**（98 件、19 步、4 个 hinge，
   每处 `evidence` 各 5 条照片 id，`meta.name = 四翼机甲 · C3 跨缝修复`）。
2. **结构指纹**：C / C2 / C2 split / C3 四件稿的指纹与本机对应稿一致。

> 已知的一处非结构差异：本机 `out/astra-ab/c/model.brick.json` 是**旧版脚本**写出的（4 条 `note`
> 文案是「原位替换 30383」，现行脚本已改成「未验收候选：灯环板代合页指…」）。所以 C 稿的**整份
> 逐字段**对比会看到这 4 条 `note`，但**结构指纹一致**——这也正是结构指纹忽略散文的原因。
> C3 不存在这个问题，它是逐字段全等的。

没有本机 `out/` 时上述第 1、2 层自动跳过，干净检出的用例（件数 / 校验 / 失败签名 / 指纹）照常执行。

---

## 7. 变更后怎么重新登记

只有一种情况需要动夹具：**结构语义经确认变更**（例如 v3 的补丁序列被调整，或连接器家族口径再次收紧）。
流程是

```bash
node scripts/replay-astra-mecha.mjs --print-expected > test/fixtures/astra-mecha/expected.json
node --test test/astra-replay.test.mjs
```

`--print-expected` 只重算并打印，不读旧元数据；写回后必须重跑回归，并在提交说明里写清「为什么结构变了」。
若只是改了 `note` 文案或文档，**不需要**重登记——结构指纹不覆盖散文。

**`--print-expected` 会把当前实测的 error/warning 当成新基准**，所以共享 `src` 处于回归期时**绝不能**重登记：
那会把缺陷写成期望。回归期的正确处置是让复现入口报红、把差异回报给连接器负责人，修复后再登记
（本文件 §5.3 的时间线就是一次这样的处置）。

换原稿（例如 A 组重出稿）同理：替换 `test/fixtures/astra-mecha/raw/model.brick.json` 后重登记，
`rawSha256` 会随之更新；复现入口每次都会核对它，夹具被换而没重登记会直接失败并说明原因。

---

## 8. 局限（如实记账）

1. **未实拼**：C3 的 98 件、4 个 hinge 只在连接器抽象下自洽，没有实物啮合、扭矩、开合力证据。
2. **C 的夹口已被判为不合格**：`4081b` 是灯环板、不是合页指；C2/C3 的 `44301 + 44302` 是同族合页板，
   但仍只是「兼容」，不等于实物能啮合。
3. **视觉未复测**：`diff` 六面与结构门禁需要原始实拍，照片不入库；C3 的 0.8718 与 89.02% 保留率
   只能在持有原图的机器上复算。**C3 的 0.8718 是 pre-T2 分数，连接器口径不影响 diff 分。**
4. **C3 有外观代价**：为跨外缝，底板 / 顶盖留下 4 个 1 格小台阶，下段躯干是中空 + 斜撑，
   可见件保留 89.02%（73/82）未达 95%（详见 `docs/astra-mecha-comparison.md` §6.2）。
5. **夹具只覆盖 A→C3 这一条链**：B 组（BrickKit 独立生成）与照片掩膜 / diff 相关产物不在本复现范围内。
6. **跨平台**：三个修复脚本与复现入口统一用 `fileURLToPath(import.meta.url)` 解析仓库根
   （原先的 `new URL(import.meta.url).pathname` 在 Windows 盘符、含空格或非 ASCII 的路径上会失效）；
   回归用例里有静态断言防止回退。子进程一律用 `process.execPath` + 参数数组启动，不经过 shell 引号。
7. **沙箱故意不带 `node_modules`**：用例里的干净检出只有 `src` / 零件表 / 脚本 / 夹具，
   证明复现链只依赖 Node 内置模块与仓库内 `src`（当前确实如此）。若将来 `src/core` 引入 npm 依赖，
   需要同步调整该用例（给它补 `npm install` 后的依赖，而不是放松“无 `out/`”这条）。
8. **负样本只锁 C 一种失败形态**：签名绑定的是「`4081b`+`44302` 不被认作真实铰接」这一具体原因与
   具体零件。若将来连接器家族口径再变（例如连 `44301`+`44302` 也被降级），应当是**重新评估并显式
   重登记**，而不是让签名自动漂移。
