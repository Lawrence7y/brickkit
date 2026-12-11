# BrickKit

**把自己拼的乐高实物模型（多角度照片）整理成可交互的 3D 拼装演示、爆炸图和乐高风格拼装图纸。**

> **交付状态（2026-12-11 Phase 16 + 爆炸图物理连通修复 + Phase 15 + Phase 14–8 + 3D 展示阶段动画 + 收口止损全量实测，数字真源见 [TEST_READY.md](TEST_READY.md)）**：已完成 `brickbuild 0.3` + M1–M18 确定性工具链、**39 工具** / 5 个工作流 Prompt / 3 资源的标准 MCP 服务（含工作区路径边界守卫）、UI v3 单文件工作台（[dist/viewer.html](dist/viewer.html)，10,030 KB / baked parts 120，新增**阶段性 3D 展示演出、子弹时间与纯乐高积木 VFX 系统**，已修复 `multidirExplodeOffsets` 显式 `at` 模型按零件展开粘连重叠缺陷，并将 `src/viewer/main.js` 瘦身至 5,648 行）与 4,609 件多盒正交轮廓识别索引；全库 `catalog-verify` 4,609/4,609 核对通过（`hardErrors: []`），`31062-bird`（107 件）、`60239`（91 件）与 `lantern v10`（88 件）均达成完整结构/机构审计 0 error / 0 warning。Track B + Phase 4–15 + **Phase 16（`193f1dea` 物理连通爆炸图 + `e4a66277` / `1a6eaaed` P16-A 真实桌面白纸 `subject-ring` 掩膜救援与结构化零件形态处方 + `262a92f6` P16-B `diff --strict-degraded` 防假绿、`eval-gt --ceilings` 门禁、`booklet` 真实 PDF 页数、以及 AI 模型能力分级标准 [docs/model-tier-standard.md](docs/model-tier-standard.md) 与评测工具 `tools/eval-agent-tier.mjs`）** 全部合入 `main`：默认路径 **`lantern.plain`（`0.6216 / 0.2838 / 0.2022`）与 `cottage.plain`（`0.5333 / 0.4533 / 0.1242`）均已通过全部 Part-F1 门禁**，其余默认路径与冻结上界零退化。**全量实测（`main@1a6eaaed`，2026-12-11）**：`npm run test:all` 单条命令全绿（31m45s）——`npm test` **2,532 / 2,532 PASS（11 suites，0 fail / 0 skip，1,755.4s）** + `npm run test:e2e` **142 / 142 PASS（147.5s）**，合计 **2,674 / 2,674 PASS**；日常快速回归 `npm run test:fast` **227 / 227 PASS（20 文件，0 fail / 0 skip）**；`--check-fixture` 严格模式 exit 0（4/4 全复算匹配），三份冻结照片基准 `--only hash` 全 `bench-passed`，`eval-holdout.mjs` 仍诚实 **exit 4（`holdout-not-collected`，0 字节 ledger）**。**仍未完成**任意新实拍照片的自动精确复原验收与多模型同卷正式定级：SNOT `2b`/`2c`、屋顶阶梯保护、窄翼板层识别、白底白件掩膜增强与色度补偿均保持显式开启；`mecha` / `60239` 无 BOM 门禁与 BOM `conn-low` 仍有提升空间；`60239` 仍待真实实拍；缺清晰凸点/物理标定垫时 `absoluteScaleVerified` 恒为 `false`；多模型同卷分级表（待 Phase 16 合入后补齐双题盲测）、多档位线上 VLM（`pending-live-llm-api`）、严格隔离 `holdout` 留出集与第三方盲拼物理签收仍待采集。完整实测与回归口径统一见 [TEST_READY.md](TEST_READY.md)。

> **在线交互演示（GitHub Pages，`gh-pages` 已同步最新版本）**：
> - **示例 1 · 林间小屋**：[3D 交互展示](https://lawrence7y.github.io/brickkit/) ｜ [乐高风格拼装图纸（`#view=book`）](https://lawrence7y.github.io/brickkit/#view=book)
> - **示例 2 · 四翼重装侦察机甲塔（实物照片重建）**：[3D 交互展示](https://lawrence7y.github.io/brickkit/mecha.html) ｜ [乐高风格拼装图纸（`#view=book`）](https://lawrence7y.github.io/brickkit/mecha.html#view=book)
> - **示例 3 · 60239 警车（270° 漂移 + 子弹时间 + 乐高胎烟 VFX + 人仔打招呼）**：[3D 交互展示](https://lawrence7y.github.io/brickkit/60239.html) ｜ [乐高风格拼装图纸（`#view=book`）](https://lawrence7y.github.io/brickkit/60239.html#view=book)

BrickKit 定义了一套数据格式（`brickbuild` `0.3`，100% 向后兼容 `0.2`）、照片拍摄规范、校验工具、标准 MCP Server 与单文件网页查看器（含 0.3 审核向导），并提供输出 JSON 的命令行，方便 AI 智能体（Harness）接入：智能体负责“看照片 → 调工具/写数据”，BrickKit 负责“校验 → 渲染对比 → 审核确认 → 展示 → 出图纸”。

![3D 展示](docs/images/3d.png)

| 爆炸图 · 按层级 | 爆炸图 · 按模块 |
|---|---|
| ![按层级](docs/images/explode-layer.png) | ![按模块](docs/images/explode-module.png) |

| 拼装图纸 · 子组件装配页 | 可开合设计 |
|---|---|
| ![装配页](docs/images/booklet-attach.png) | ![可开合](docs/images/mechanism.png) |

![拼装图纸 PDF](docs/images/booklet-pages.png)

---

## 功能

**3D 展示与 UI v3 工作台**（全屏舞台 + 奶油纸张编辑风）
- 顶部中央三态切换（`搭建编辑 | 3D 展示 | 图纸预览`）：集成虚拟网格零件库、待选托盘、自动扣合吸附、涂色刷与 **X-Ray 力学与接缝透视** 模式。
- **阶段性 3D 展示演出与纯乐高积木 VFX**（设计规格见 [`docs/superpowers/specs/2026-12-08-showcase-fx-design.md`](docs/superpowers/specs/2026-12-08-showcase-fx-design.md)）：进入 3D 展示态自动按模型几何/零件能力（或 `.brick.json` 可选 `showcase` 字段）编排特色入场与 12 秒闲置彩蛋——**车辆** 270° 正向过弯漂移 + 乐高圆板胎烟 + 子弹时间 + 随机撞倒路障锥 + 车顶微掀人仔掀帽打招呼、**飞机**高空 55° 倾斜通场 + 喷气尾焰/双翼尖划痕 + 子弹时间 + 低空降落、**火箭**垂直反推着陆 + 乐高火焰柱/地面白烟圈 + 子弹时间 + 升空返场，以及机甲/生物/建筑自动展姿；支持右上角「演示 / 自动·静音」切换、任意交互 `0.28s` 平滑让权、`prefers-reduced-motion` 及无头 `SHOT` 渲染零干扰隔离。
- 逐步播放拼装过程（←/→ 切换，空格播放），新零件从上方落下；子组件单独在旁边拼好，装配步整体落到主体上。
- 爆炸图两种模式：**按层级**（按高度分层拉开）/ **按模块**（按 `modules[].explode` 整体移开，支持父子模块叠加）。
- 模块列表点击高亮；可开合设计（合页 / 滑动 / 可取下）用滑块开合并支持连接器转轴自动发现与刚性锁死诊断。
- 零件清单、存疑零件 `0.3` 审核向导（含 Grill-Me `user-confirmed` 真值锁）、“数据与校验”面板；可拖入任意 `.brick.json` 打开。

**拼装图纸**（乐高说明书风格）
- 封面 → 每步一页（大步骤号、本步零件 callout “n×”）→ 子组件步骤放进“子组件”框 → 装配页（子组件缩略图 + 装配箭头）→ 可开合设计页 → 零件清单。
- 可选“淡化已拼好的部分”；A4 横版，浏览器直接打印 / 存为 PDF，或用命令行 `booklet` 生成。
- 示例输出：[`out/cottage.booklet.pdf`](out/cottage.booklet.pdf)（18 页）。

**数据与校验**
- 零件 / 颜色用 LDraw 编号；校验重叠、悬空、步骤顺序（每一步零件都要有支撑）、模块、子组件、可开合设计、证据照片。
- 导出 LDraw；有子组件时导出 MPD，可在 Studio / LeoCAD / LPub3D 打开。

---

## 快速开始

需要 Node.js 22.13+（当前锁定的 PDF 依赖要求；本轮验证使用 22.22.2）。

```bash
npm ci                           # 按 package-lock.json 安装依赖
node build.mjs                   # 打包 dist/viewer.html
npm test                         # 顶层单元/回归套件（test/*.test.mjs）
npm run test:fast                # 快速回归（19 个核心文件、无需 Chromium、实测 57.7 s）；日常改动用它
npm run test:e2e                 # Tier 1–5 E2E（test/e2e/**/*.test.mjs，串行以避免浏览器争用）
npm run test:all                 # 先 npm test 再 test:e2e
open dist/viewer.html            # 直接双击也可以；内嵌示例模型“林间小屋”
```

> `npm test` 只跑顶层套件；E2E 由 `npm run test:e2e` 单独跑（glob 以双引号传入，Windows `cmd.exe` 不展开 glob，交给 Node 自己解析）。`npm run test:all` = 两者依次执行，与本节描述一致。
>
> `npm run test:fast`（`tools/run-fast-tests.mjs`）是**旁挂入口**，不改变 `test` / `test:e2e` / `test:all` 的语义：
> 它挑 19 个稳定、无需浏览器的核心文件（核心物理校验、F22 模块化、规范三副本一致、去硬编码守卫、
> 照片掩膜边界、Part-F1 冻结上界、Phase 13/14/15 关键单测），失败时直接打印 `node --test` 原始输出。
> `--list` 列清单、`--filter <子串>` 按路径筛、`-- --test-name-pattern "…"` 透传给 Node；
> 在 Windows 下以 `windowsHide: true` 前景同步执行，不弹命令提示符窗口。

`dist/viewer.html` 是完全自包含的单文件，可以直接发给别人或放到任何静态网站上。地址加 `#view=book` 直接打开拼装图纸。

四个审阅示例（小屋、灯笼 v9、机甲、60239.fixed）的真实几何依赖随 `catalog/ldraw/` 子集分发，可用 `node tools/ensure-example-geometry.mjs` 检查，无需本机整库。补齐子集后应重建资产索引；几何清单现在也参与索引过期检查。

命令行（需要 Chromium 的命令会自动查找系统 Chromium，或设置 `CHROMIUM_PATH`；也可以运行 `npx playwright install chromium`）：

```bash
node cli/brickkit.mjs validate examples/cottage.brick.json --photos examples/cottage.photos.json --pretty
node cli/brickkit.mjs booklet  examples/cottage.brick.json -o out/cottage.booklet.pdf
node cli/brickkit.mjs render   examples/cottage.brick.json -o out/explode.png --explode 100 --emode module
```

---

## 命令行

所有命令输出 JSON（加 `--pretty` 美化）；退出码 `0` 通过、`1` 有问题、`2` 参数错误。

| 命令 | 作用 |
|---|---|
| `validate <model> [--photos photos.json]` | 校验模型，输出 `errors / warnings / info / stats`。存在 `catalog/interfaces.json` 时还会按接口区判门销/销座（`door-interface` / `door-interface-undecided`），并把 `collision-incomplete` 里「门轴销尚未纳入」换成逐销结论 |
| `check-photos <photos.json> [--model m] [--dir 照片目录]` | 检查照片是否齐全、分辨率是否达标 |
| `photo-plan [--model m]` | 生成需要用户拍的照片清单 |
| `photo-init <照片目录> [-o photos.json] [--no-subject] [--reference ref.photos.json]` | 扫描照片目录，读取 SHA-256 与分辨率，通过智能主体框（`proposeSubject`）与文件名关键词推断机位，生成 photos.json |
| `convert-diagnose <model> --photos <photos.json> --dir <照片目录> [-o out/diagnose.json] [--bands 5]` | 照片转模型闭环诊断：三向 3D 包围盒比例反解（`dimensionSolver`）、机位标定（`poseCalibration`）、逐层几何宽度与颜色剖面（`layerProfile`）、可用空闲凸点与改模处方（`prescriptions`） |
| `check-observations <obs.json> --model <model>` | 观察清单→BOM 数值对账：inventory 数量区间（`obs-count`）、整类缺失（`obs-missing`）、模型多出 (零件×颜色)（`model-extra`）、evidence 引用（`obs-evidence`）与 format 校验；退出码 0=ok / 1=有 error |
| `extract-plan --from-model <model> [--from-pages <manifest>]` | 说明书蓝图提取：从 parts[].step 反推每步新增零件，结合页分类产出 `<model>.plan.json` |
| `check-plan <plan.json> [--bom <bom.json>] [--model <model>]` | 零件守恒守门员：∑steps.parts == ∑submodels.bom，对账官方 BOM / 模型实际 BOM |
| `plan <model>` | 步骤计划：每一步的零件数、子组件、装配步 |
| `catalog [关键词/尺寸] [--has-*]` / `colors` | 查零件目录：支持关键词、尺寸语法（如 `2x4`, `4x2`, `1x2x5p`, `h=3`）及连接器能力筛选（`--has-clips/bars/side-studs/pins/holes/balls/sockets`） / 颜色代码 |
| `candidates <model> --parent <id> --part <partId>` | 动作事务装配候选枚举：输出所有无干涉、强连通的扣合动作 |
| `apply <model> -a <action.json> [-o out.brick.json]` | 应用装配动作事务并推进模型状态 |
| `catalog-fetch [--dir catalog/ldraw] [--mirror 整库解压目录] [--force] [--full]` | 下载/更新 LDraw 官方零件库素材（CC BY 2.0）。默认装精选目录引用的 198 种零件及闭包到 `catalog/ldraw/`；`--full` 从 `--mirror`（complete.zip 解压目录）整库安装约 3.7 万文件到 `catalog/ldraw-full/`（.gitignore，本地素材） |
| `catalog-verify [--dir catalog/ldraw]` | 用官方几何实测尺寸逐件核对 `catalog/parts.json`，产出 `catalog/ldraw/verification.json` |
| `bom <model> [--step n]` | 零件清单 |
| `export-ldraw <model> [-o out.ldr\|out.mpd]` | 导出 LDraw / MPD |
| `viewer <model> [-o out.html]` | 生成内嵌该模型的单文件查看器 |
| `render <model> -o out.png [--az --el --step --explode 0-100 --emode layer\|module --mech door:90,roof:1 --w --h --status]` | 渲染 3D 图，用来和用户照片对比 |
| `diff <model> --photos photos.json --dir 照片目录 [--photo <id>] [--out-dir out/diff] [--w 640] [--mode joint\|sweep\|fixed]` | 数值对账。支持 `--photo <photoId>` 快速单张或子集对账，输出 2D-3D 零件归因（`excessParts`, `colorMismatchParts`, `missingAdjacentParts`）。默认 `joint` 联合标定：每张照片 320px 粗扫 `标注az±30°步15 × 4 向滚转` 取最优，全组取分数加权圆周中位数得共享 yaw 偏移 Δ，正式打分统一 `az=标注az+Δ` 并冻结滚转——压制逐照片择优虚高；`sweep` = 旧逐照片 `±20°` 方位角 + 滚转择优（沿用旧公式）；`fixed` = 仅清单姿态 + 4 向滚转（批量变体筛选）。总分（joint/fixed，`jointScore`）= `0.45 归一IoU + 0.18 未归一IoU（比例惩罚）+ 0.22 structureSim（其中 75% 为外围悬臂/立柱位置重合度 peripheralIoU + 16×16 网格占空比 + 轴对称度，25% 为色块拓扑）+ 0.10 长宽比 + 0.05 颜色直方图`——零件位置与几何结构占 95%，颜色仅占 5%；机关 open 状态照片跳过；写三联图与 `report.json`（含 `structureSim/roll/poseAz/bestAz/scale` 逐张诊断与 joint 的 `yawDelta`）；达标为**双门槛**：`overall.score ≥ 0.6` **且** `structuralGate.passed === true`（任一非降级视角 `score < 0.48`、`silhouetteIoU < 0.54`、`peripheralIoU < 0.42`、`chiralMismatch === true`，或 `structureSim < 0.22 && colorSim < 0.25` 即一票否决），两者同时满足退出 0，任一不满足退出 1 供智能体迭代 |
| `calibrate <model> --photos photos.json --photo <照片id> --dir 照片目录` | 机位标定：单张照片按 az 0..345 × el -10..45 × 滚转 0/90/180/270 低分辨率扫描，输出 best 与 top5 及与清单标注方位角的偏差 |
| `booklet <model> -o out.pdf` | 生成拼装图纸 PDF |
| `edit <model> <add\|move\|remove\|set> [...] [-o out.brick.json]` | 单步增量编辑（`--id`/`--part`/`--color`/`--at`/`--on`/`--stud`），输出变更前后局部校验 `errors`/`warnings` 差异 |
| `mcp` | 启动标准 MCP JSON-RPC 2.0 stdio 服务端（暴露 39 个结构化建模/感知/机关/追问/校验/Part-F1 门禁工具、5 个标准工作流 Prompt 与 3 个只读资源，读写路径受限于工作区与系统临时目录，详见 [`docs/VLM-RECONSTRUCTION-PLAYBOOK.md`](docs/VLM-RECONSTRUCTION-PLAYBOOK.md)） |
| `sample-color <photo> --rect x,y,w,h [--wb-rect x,y,w,h]` | 白平衡色温校正与区域取色，输出 sRGB/Lab 与 Top-3 LDraw 色号匹配 |
| `identify <cropImage> [--wb-rect ...] [--allow-remote]` | 离线优先单零件轮廓+颜色识别（Top-K 目录匹配，远程识别默认关闭，需显式 `--allow-remote`） |
| `scaffold --photos ... --dir ... [--bom bom.json] [--edge-guided] [--l4] [--dims WxDxH] [--aspect-xy 宽/高] [--no-visual-hull]` | 照片 → 可运行脚手架。**`--dims` 是绝对尺寸声明**：同时驱动 Visual Hull 雕刻网格与脚手架计划，回包 `visualHull.dims/dimsSource` 可直接核对，产物尺寸按声明值验收（旧实现只改计划坐标，声明 10×10×30 却搭出 4×4×15）。纯照片模式默认先诊断一遍取实测 `targetXY`，基准比例不自洽时按 `--aspect-xy` 重建基准重跑（`baseline.repass` 记录原因）。`--no-visual-hull` 是显式降级（不雕刻，退回构型模板/色带骨架，`reason: disabled-by-flag`）。另支持 `--bom` 零件守恒、`--edge-guided` 砖缝梯度切分与 `--l4` 分层拆解序列重建 |
| `eval-gt <pred.brick.json> --gt <truth.brick.json> [--equiv equiv.json] [--photos photos.json] [--ceilings bench/fixtures/part-f1-ceilings.v1.json]` | 逐件真值评测（Part+Color F1 / Part-only F1（`partIdentity.partOnly`，`colorAgnostic` 的别名）/ 全局刚体防作弊位姿对齐 / 连接图 F1 / 证据覆盖率 / 等价区）。给了 `--ceilings` 就追加 **Part 级门禁**结论（`partF1Gate`，`required = max(下限, 比例 × 可达上界)`；**缺上界一律 `ceiling-missing` 判失败**），不通过时退出码 1 |
| `part-reach-ceiling --truth <gt.brick.json> --occupancy <产物.brick.json> --tier B1a\|B1b\|B1c\|B2 [--model 键] [--out 夹具]` | **可达上界标定**：真值件的实体 AABB 在产物体素里被完全覆盖的比例 → Part-only / Part+Color / 连接 F1 的理论天花板（`2R/(1+R)`）。夹具 [`bench/fixtures/part-f1-ceilings.v1.json`](bench/fixtures/part-f1-ceilings.v1.json) 是 Part 门禁与 `--ceilings` 的唯一真源 |

---

## 接入 Harness（智能体工作流）

```
photo-plan ──► 用户按规范拍照 ──► check-photos（直到 complete: true）
     │                                      ▲
     │                                      └── 自动化：photo-init 自动提取主体框与初标机位
     ▼
识别零件（视觉模型 / 零件识别服务）──► catalog / colors 查编号
     │
     ▼
写 model.brick.json（parts、steps、modules、mechanisms，标注 status 与 evidence）
     │
     ▼
validate --photos ──► check-observations（BOM守恒对账）──► diff 数值对账（双门槛：overall.score ≥ 0.6 且 structuralGate.passed === true）
     │                                                                 ▲
     │                                                                 └── 不达标：convert-diagnose 反解包围盒与逐层剖面
     ▼
calibrate（机位存疑时：best.az 与照片清单 azimuth 偏差 >15° 先修机位标注）
     │
     ▼
viewer / booklet ──► 用户确认“存疑 / 推断”的零件 ──► export-ldraw（可选）
```

给智能体的要点：
1. 先读 [`docs/数据格式.md`](docs/数据格式.md) 和 [`docs/拍摄规范.md`](docs/拍摄规范.md)。
2. 照片里看不到的零件写 `status: "inferred"`，拿不准的写 `"uncertain"`，并在 `evidence` 里列出能看到它的照片 id；查看器会把这些零件标出来让用户确认。
3. 每次修改后跑 `validate`，`errors` 必须为空；`step-order` 警告说明步骤顺序不合理。
4. 用 `render --az <照片方位角> --el <照片俯角>` 出图，与对应照片逐张比对颜色和轮廓。
5. 单独拼好再装上的部分（例如屋顶）设为 `modules[].subassembly: true`，再加一个 `steps[].attach` 装配步。

---

## 支持的 AI 模型推荐分级

基于固定双题盲测考卷（对称实拍粉色灯笼 + 复杂非对称实拍黄灰小飞船，统一 `pi` Harness，详见 [docs/model-tier-standard.md](docs/model-tier-standard.md) 与 `tools/eval-agent-tier.mjs`）：

| 模型 | 正式分级 | 实测表现摘要 | 使用建议 |
|---|---|---|---|
| **`gpt-6.2-sol`**（`pi`） | **Tier A（推荐）** | 灯笼 Part-only `0.7528` / Conn `0.3721` / PosAcc `48.86%`；飞船 105 件 1:1 级细节复刻（`diff 0.8246`、盲审 `4.5/5`） | **推荐使用**：可获得完整实物照片重建体验 |
| **`deepseek-v4.1-flash`**（`pi`） | **Tier C（不推荐）** | 虽能凑出 `0.83–0.90` 轮廓分，但灯笼 Part-only 仅 `0.3282`（细柱错看成粗柱）、飞船堆成实心方盒（盲审 `2.0/5`） | **不推荐**用于多角度实拍重建 |

> 其余中档与高性价比模型（如 `deepseek-v4-pro`、`Qwen4-Max`、`MiniMax-M4` 等）将按同一固定考卷陆续补测更新。

---

## 目录结构

```
cli/brickkit.mjs        命令行（Harness 入口）
src/core/core.js        核心：坐标、校验、步骤计划、零件清单、LDraw/MPD 导出、照片检查（纯函数，网页与命令行共用）
src/core/builder.js     程序化搭建 API：createBuilder 提供 add / tryAdd（免抛错模式）、autoSnap（自动搜位姿）、mirror（左右双侧手性镜像）、内省查询（getFreeStuds/getBounds/findCandidates）与零穿模校验
src/core/diff.js        数值对账：渲染 vs 实拍的前景掩膜打分（runDiff）、机位标定（calibratePhoto）、2D-3D 零件归因（attribution）
src/core/photo-convert.js 照片转模型统一诊断与初始化工具链（initPhotoSet、proposeSubject、diagnoseConversion）
src/viewer/             网页查看器（three.js）：main.js 3D 展示、booklet.js 拼装图纸、geom.js 零件几何
src/viewer/photo-workbench.js 网页端照片对账与转换工作台纯算法与度量模块（Lab 转换、粗色类映射、掩膜几何度量）
dist/viewer.html        打包好的单文件查看器（内嵌 3D 查看器与照片对账工作台）
catalog/                精选目录（198 种）、LDraw 扩展目录（合并后 4,609 种）、颜色表（36 色）
catalog/ldraw/          LDraw 官方零件库素材镜像（目录引用零件 .dat 权威几何 + manifest.json 来源/SHA-256 + verification.json 目录核对报告，CC BY 2.0）
catalog/ldraw-full/     （.gitignore）LDraw 官方零件库全量本地镜像（约 2.5 万种零件 + 基元，catalog-fetch --full 安装），识别/核对时可作二级解析源
schema/                 JSON Schema：brickbuild.schema.json、photoset.schema.json
examples/               示例模型：cottage（林间小屋，75 件）与 mecha（四翼重装侦察机甲塔，88 件实物重建样本）
out/                    示例输出：拼装图纸 PDF、渲染图
docs/                   数据格式、拍摄规范、截图、交付状态
tools/                  诊断与对账工具（convert-diagnose、structure-bands、four-view-compare、diff-bench 等）
```

---

## 现状与限制

**零件目录（已核对到官方 LDraw 几何）**

- 精选目录 `catalog/parts.json` 当前包含 **198 种**零件；与 4,585 种扩展定义按编号去重、逐字段合并后为 **4,609 种**。颜色表包含 **36 种**颜色。目录条目数不代表真实几何或物理装配的验收数量。
- 支持 6 向 SNOT 朝向（`up: "+y"|"-y"|"+z"|"-z"|"+x"|"-x"` 与 `snot` 片偏移）。
- 包含手性对称件元数据（`chiralPair`，如 `41769`<->`41770` 等），配合 `builder.mirror` 实现一键双侧手性镜像。
- 球窝关节（`ball` 与 `socket`）已进入连接器拓扑，支持球头与球窝的精确扣合、定位及静态校验。
- `catalog/ldraw/` 内置 LDraw 官方零件几何镜像（CC BY 2.0）。`node cli/brickkit.mjs catalog-verify` 会把每个手写定义与官方 `.dat` 实测尺寸、**侧凸点朝向与数量**逐件对账；**手写参数与官方几何冲突即报错**（退出码 1），不存在「标了 checked 但与官方矛盾」的条目。具体通过/失败状态以当前命令输出为准；它核对目录尺寸和已覆盖的连接字段，不等于完整实体、零件身份及机构运动已验收。
- `catalog/parts-ldraw.json` 是从官方 `.dat` 自动提取的扩展零件表（约 4,585 种，含销孔/轴孔/夹口/侧凸点/底孔等连接字段），可直接在模型里引用；它的 `h` 由包围盒反推，非整片零件会有小数高度，这类条目不计入硬冲突（需要严格核对时用 `catalog-verify --strict-auto`）。
- 扩充更复杂的 Technic 齿轮连杆：编辑 `catalog/gen-catalog.mjs` 后重跑生成器。

**几何与姿态**

- 坐标是整格 / 整片网格，旋转支持 90° 倍数（24 种正交姿态，行列式恒为 +1，不含镜像）。
- 楔形件（`wedge`）包围盒根据凸点/底孔分布与左右手性自动剔除对角切角空腔，避免斜翼紧贴时出现误报碰撞。
- 轴对齐包围盒做碰撞判定。铰链机构支持 `mechanisms[].restAngle` 静态预设角度（如 15°/30°/45° 掠翼），由 `validate` 豁免 2D 整数格限制并以 OBB 检测静态干涉，同时在 3D 查看器和 LDraw/MPD 导出中保持真实摆角。
- `offGrid: true` 的圆盘件允许 `at` 取非整数格。

**识别与还原**

- 历史微调大模型路线（BrickVLM / Qwen QLoRA，PRD v2 产物）已彻底废弃并归档至 `audit/legacy-prd-v2-brickvlm/`。本项目完全采用 Harness 确定性工具链（几何扣合、物理校验、正交渲染、分层带对账、观察清单匹配等确定性算法），不依赖任何本地特训神经网络模型。默认使用通用视觉模型提候选 + 确定性 Harness 扣合与校验。

**已知限制**

- **零件级还原（最严重的一条）**：`scaffold` 的轮廓与绝对尺度可以过门禁，但**无 BOM** `--part-accurate` 的 Part-only / Part+Color / Connection F1 现为 `lantern 0.6216 / 0.2838 / 0.2022`、`cottage 0.5333 / 0.4533 / 0.1242`、`mecha 0.3066 / 0.0876 / 0.0141`、`60239 0.0600 / 0.0300 / 0`（可达上界 `0.977 / 0.923 / 0.792 / 0.124`）。Phase 13–14 已把 `lantern` 与 `cottage` 推过全部 Part-F1 门禁，**`mecha` 与 `60239` 仍未过**；**Connection F1（0.00–0.20）仍是全仓最大瓶颈**——Phase 13-A 让 `lantern` 从 `0.0909` 升到 `0.2022`，但它与 GT-Voxel 上界 `0.2472` 仍有差距，其余三格更低（明细见 [TEST_READY.md](TEST_READY.md) §3.2）。
- **白底白件掩膜（Phase 15 落地 opt-in，默认路径未改）**：`60239` 的白色车身（`L*≈81–99`）拍在纯白背景（`L*≈100`）上时，默认掩膜只抽出有颜色零件，逐视角覆盖真值投影的 `19%–63%`（[TEST_READY.md](TEST_READY.md) §5，Phase 13-B 归因）。Phase 15 新增**显式 opt-in** 通道 `--low-contrast-mask`（`src/core/convert/low-contrast-mask.js`）：开启后同一控制图六视角召回升到 `45%–84%`、`carveVisualHull` 3D IoU `0.0611 → ≈0.46`、端到端 `plain` IoU `0.3868 → 0.5415` 且仍是 0 error / 6 结构码全 0 / 单连通。**但默认仍关闭**——`src/core/diff/mask-extract.js` 已被 `bench/manifests/lantern-gt.v1.json` 冻结哈希，`60239` 默认口径的 `reachColor/partColorMax` 也被 `bench/fixtures/part-f1-ceilings.v1.json` 冻结；更关键的是 `60239 BOM` 口径在更完整掩膜上反而退化（Part-only `0.6107 → 0.2667`，BOM 保守率 `0.4396 → 0.1538`），先在 `test/phase15-low-contrast-mask-and-fast-test.test.mjs` 如实钉住再谈默认化。真实实拍照片是否同样受益**尚未验证**（控制图是渲染件，不是实拍）。
- **颜色的独立瓶颈（默认路径未修）**：`resolvePlacementColor` 对每件在其整个实体体积上做多数票，1×1/2×2 小件的体积被相邻件颜色主导。按件外露表面取样（`src/core/convert/parts/surface-color.js`）**只在 `partAccurate === true` 分支**生效，默认 `scaffold` 路径保持原行为。
- **自动照片复原的绝对尺度**：`mecha` 纯照片 Visual Hull 整轴坍缩已在 Phase 5 修复（`4×4×17 → 8×4×20`），但无物理标定垫 / 双轴 `stud-pitch` 时 `autoScaleGate.absoluteScaleVerified` 仍恒为 `false`，绝不伪造绝对尺寸；灯笼无标定垫仍解出 `8×10×31`（实物 `10×10×36`）。
- **档位评测的 `ceiling-missing` 与 `pending` 均已清零，但门禁仍不全过**：`bench-model-tiers.mjs --suite --pred-dir <pred 目录>` 实测四个样本全部独立进入评测（`selfCompareSamples: []`、`pendingSamples: []`），但 `partF1Summary.allEvaluatedPassed: false`——**Phase 13–14 后只剩 `mecha` 与 `60239` 未过**（`lantern` / `cottage` 已由 `tools/refresh-part-f1-suite.mjs` 复测通过全部 Part-F1 门禁），且 `60239` 显式保留 `syntheticControlSamples` 与 `pendingRealPhotoEvidence`（渲染控制图不是实拍证据）。
- 场景/环境光、透明件折射、印刷图案均不建模；颜色以 LDraw 色号为准。
- 零件 × 颜色是否真实存在于某个官方套装，目前没有数据（无 Rebrickable/BrickLink 联动），因此无法自动排除「件号对但该颜色不存在」的候选。

