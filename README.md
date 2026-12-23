<div align="center">

# 🧱 BrickKit

**把积木模型的多角度照片整理成可校验的三维模型，逐层拆解结构，并生成乐高风格分步拼装图纸。**

<br>

[![CI](https://github.com/Lawrence7y/brickkit/actions/workflows/ci.yml/badge.svg)](https://github.com/Lawrence7y/brickkit/actions/workflows/ci.yml)
[![Live Demo](https://img.shields.io/badge/Live%20Demo-GitHub%20Pages-2563EB?style=flat-square&logo=githubpages&logoColor=white)](https://lawrence7y.github.io/brickkit/)
[![MCP Server](https://img.shields.io/badge/MCP-39%20Tools-7C3AED?style=flat-square)](#接入-harness智能体工作流)
[![LDraw Catalog](https://img.shields.io/badge/LDraw%20Catalog-4%2C714%20Parts-D97706?style=flat-square)](#目录覆盖范围与已知限制)
[![Node.js](https://img.shields.io/badge/Node.js-22.13%2B-339933?style=flat-square&logo=nodedotjs&logoColor=white)](#本地体验)
[![License](https://img.shields.io/github/license/Lawrence7y/brickkit?style=flat-square&color=3fb650)](LICENSE)
[![Stars](https://img.shields.io/github/stars/Lawrence7y/brickkit?style=flat-square&color=f5c518)](https://github.com/Lawrence7y/brickkit/stargazers)

**直接在浏览器里体验**　[红黄双翼飞行器 V5（默认）](https://lawrence7y.github.io/brickkit/) · [86 步拼装图纸](https://lawrence7y.github.io/brickkit/#view=book) · [四翼机甲 C3 跨缝修复](https://lawrence7y.github.io/brickkit/mecha.html) · [60239 警车](https://lawrence7y.github.io/brickkit/60239.html)

</div>

---

> 在线演示使用已准备好的模型。处理自己的照片需要本地工具链与人工核对，尤其是被遮挡的内部零件与连接关系。

> **本地 Beta 候选 `0.3.0-beta.1`（尚未对外发布）**：静态包直接打开 `index.html` 即可预览预置示例与图纸；自己的照片仍需桌面工具链。定位、构建/验收命令与使用边界见 [Phase 48 Beta 候选说明](docs/phase48-beta.md)，验收结果以随候选包提供的独立验收记录为准。

| 3D 交互工作台（红黄双翼飞行器 V5 · 106 件 / 7 处可开合） | 实拍六视角照片 vs 3D 重建对照（比对分 0.8914） |
|---|---|
| ![3D 交互工作台](docs/images/3d.png) | ![实拍与 3D 对照](docs/images/compare.jpg) |

## 如何判断还原效果

两个模型的轮廓可能几乎一样，内部却用了不同的零件，甚至存在悬空与穿模。BrickKit 把“还原得像不像”拆解为可分别验证的指标：**零件型号、颜色、位置、连接关系**，并用确定性物理校验标出碰撞与悬空问题。

以灯笼实拍开发样本为例，在不提供零件清单（无 BOM）的条件下，改进立柱拼接策略后得到以下结果（F1 越接近 1，预测与参考模型越一致）：

| 评测项 | 改进前 | 改进后 |
| --- | ---: | ---: |
| 零件型号 F1（忽略颜色） | 0.4595 | **0.6216** |
| 连接关系 F1 | 0.0909 | **0.2022** |

> 这个样本表明：**识别出正确零件比还原内部连接关系更容易**。该结果仅代表当前开发样本的阶段对照，尚未验证任意新照片的自动还原泛化能力。[查看实验记录与限制](TEST_READY.md) · [留出集评测方案](docs/holdout-run-protocol.md)

### 为什么这样设计（产品边界与人机协同）

- **放弃消费级 3D/LiDAR 扫描，改用高清 RGB 视觉输入**：消费级深度扫描容易把离散的乐高颗粒熔成平滑网格，丢失接缝与凸点特征；高清 RGB 照片更利于保留零件离散边界。
- **拒绝“全自动黑盒”，转向“确定性门禁 + 人机协同”**：既然纯视觉重建在遮挡区域天然存在连接关系上界，BrickKit 不追求不可控的端到端猜测，而是让通用视觉模型提候选，由 **4,714 种 LDraw 零件几何校验 + 碰撞/悬空门禁 + 防假绿评测（`eval-gt`）** 拦截结构幻觉，再通过 **0.3 存疑零件审核向导**让用户确认并锁定真值。
- **零配置验收闭环**：打包自包含单文件网页查看器（GitHub Pages），让非技术用户直接在浏览器里逐层拆解、检查存疑件并翻阅拼装图纸。

## 本地体验

安装 Node.js 22.13 或更高版本，在仓库根目录执行以下命令。

```bash
npm ci
node build.mjs
```

用浏览器打开 `dist/viewer.html`，从「更多」切换示例。需要处理自己的照片时，请参阅[完整步骤](#快速开始完整说明)和 [Agent 工作流](#接入-harness智能体工作流)。

<details>
<summary>更多示例与拼装图纸</summary>

> **在线交互演示（GitHub Pages，`gh-pages` 已同步最新版本）**：
> - **示例 1 · 红黄双翼飞行器 V5（实拍重建 · 106 件 · 86 步 · 7 处联动机构）**：[3D 交互展示](https://lawrence7y.github.io/brickkit/) ｜ [乐高风格拼装图纸（`#view=book`）](https://lawrence7y.github.io/brickkit/#view=book)
> - **示例 2 · 四翼机甲 · C3 跨缝修复（实拍重建 · 98 件 · 0 error / 0 warning）**：[3D 交互展示](https://lawrence7y.github.io/brickkit/mecha.html) ｜ [乐高风格拼装图纸（`#view=book`）](https://lawrence7y.github.io/brickkit/mecha.html#view=book)
> - **示例 3 · 60239 警车（270° 漂移 + 子弹时间 + 乐高胎烟 VFX + 人仔打招呼）**：[3D 交互展示](https://lawrence7y.github.io/brickkit/60239.html) ｜ [乐高风格拼装图纸（`#view=book`）](https://lawrence7y.github.io/brickkit/60239.html#view=book)
> - **示例 4 · 林间小屋（基础入门示例）**：[3D 交互展示](https://lawrence7y.github.io/brickkit/cottage.html) ｜ [乐高风格拼装图纸（`#view=book`）](https://lawrence7y.github.io/brickkit/cottage.html#view=book)

| 结构爆炸拆解 | 四套动作演示分镜（起飞巡航 / 倾侧转弯 / 翼面自检 / 收脚悬停） |
|---|---|
| ![结构爆炸拆解](docs/images/explode-layer.png) | ![动作演示分镜](docs/images/explode-module.png) |

| 拼装图纸 · 整组装回页（Step 47 扣入黄条支柱） | 7 处可开合机构 · 支柱收放与四翼展开 |
|---|---|
| ![装配页](docs/images/booklet-attach.png) | ![可开合](docs/images/mechanism.png) |

![红黄双翼飞行器 V5 · 86 步乐高风格拼装图纸总览](docs/images/booklet-pages.png)

</details>

<details>
<summary>快速开始（完整说明）</summary>

## 快速开始（完整说明）

需要 Node.js 22.13+（当前锁定的 PDF 依赖要求；本轮验证使用 22.22.2）。

> 通用修复工具 T1–T6（通缝 / 合页 / 多步规划 / 可见性 / 前景分割 / 零件级视觉）与 C3 专用重放的导航、复现命令和真实边界，
> 见 [docs/general-repair-closeout.md](docs/general-repair-closeout.md)：默认不改输入、不覆盖源文件，只做局部求解，不宣称自动还原。

```bash
npm ci                           # 按 package-lock.json 安装依赖
node build.mjs                   # 打包 dist/viewer.html
npm test                         # 顶层单元/回归套件（test/*.test.mjs）
npm run test:fast                # 快速回归（无需 Chromium；含装配/动作回归，实测约 1–2 分钟）；日常改动用它
npm run test:e2e                 # Tier 1–5 E2E（test/e2e/**/*.test.mjs，串行以避免浏览器争用）
npm run test:all                 # 先 npm test 再 test:e2e
open dist/viewer.html            # 直接双击也可以；默认打开 60239
```

> `npm test` 只跑顶层套件；E2E 由 `npm run test:e2e` 单独跑（glob 以双引号传入，Windows `cmd.exe` 不展开 glob，交给 Node 自己解析）。`npm run test:all` = 两者依次执行，与本节描述一致。
>
> `npm run test:fast`（`tools/run-fast-tests.mjs`）是**旁挂入口**，不改变 `test` / `test:e2e` / `test:all` 的语义：
> 它挑一组稳定、无需浏览器的核心文件（核心物理校验、主体/分组装配与关节动作回归、F22 模块化、规范三副本一致、去硬编码守卫、
> 照片掩膜边界、Part-F1 冻结上界、Phase 13/14/15 关键单测；完整清单以 `--list` 为准），失败时直接打印 `node --test` 原始输出。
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

</details>

<details>
<summary>功能、数据格式与命令行参考</summary>

BrickKit 定义了一套数据格式（`brickbuild` `0.3`，100% 向后兼容 `0.2`）、照片拍摄规范、校验工具、标准 MCP Server 与单文件网页查看器（含 0.3 审核向导），并提供输出 JSON 的命令行，方便 AI 智能体（Harness）接入：智能体负责“看照片 → 调工具/写数据”，BrickKit 负责“校验 → 渲染对比 → 审核确认 → 展示 → 出图纸”。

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
- 运行 `npm run booklet` 生成示例 PDF `out/cottage.booklet.pdf`（不随仓库提交）。

**数据与校验**
- 零件 / 颜色用 LDraw 编号；校验重叠、悬空、步骤顺序（每一步零件都要有支撑）、模块、子组件、可开合设计、证据照片。
- 导出 LDraw；有子组件时导出 MPD，可在 Studio / LeoCAD / LPub3D 打开。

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
| `catalog-fetch [--dir catalog/ldraw] [--mirror 整库解压目录] [--force] [--full]` | 下载/更新 LDraw 官方零件库素材（CC BY 2.0）。默认装精选目录引用的 216 种零件及闭包到 `catalog/ldraw/`；`--full` 从 `--mirror`（complete.zip 解压目录）整库安装约 3.7 万文件到 `catalog/ldraw-full/`（.gitignore，本地素材） |
| `catalog-verify [--dir catalog/ldraw]` | 用官方几何实测尺寸逐件核对 `catalog/parts.json`，产出 `catalog/ldraw/verification.json` |
| `bom <model> [--step n]` | 零件清单 |
| `export-ldraw <model> [-o out.ldr\|out.mpd]` | 导出 LDraw / MPD |
| `viewer <model> [-o out.html]` | 生成内嵌该模型的单文件查看器 |
| `render <model> -o out.png [--az --el --step --explode 0-100 --emode layer\|module --mech door:90,roof:1 --w --h --status]` | 渲染 3D 图，用来和用户照片对比 |
| `diff <model> --photos photos.json --dir 照片目录 [--photo <id>] [--out-dir out/diff] [--w 640] [--mode joint\|sweep\|fixed]` | 数值对账。支持 `--photo <photoId>` 快速单张或子集对账，输出 2D-3D 零件归因（`excessParts`, `colorMismatchParts`, `missingAdjacentParts`）。默认 `joint` 联合标定：每张照片 320px 粗扫 `标注az±30°步15 × 4 向滚转` 取最优，全组取分数加权圆周中位数得共享 yaw 偏移 Δ，正式打分统一 `az=标注az+Δ` 并冻结滚转——压制逐照片择优虚高；`sweep` = 旧逐照片 `±20°` 方位角 + 滚转择优（沿用旧公式）；`fixed` = 仅清单姿态 + 4 向滚转（批量变体筛选）。总分（joint/fixed，`jointScore`）= `0.45 归一IoU + 0.18 未归一IoU（比例惩罚）+ 0.22 structureSim（其中 75% 为外围悬臂/立柱位置重合度 peripheralIoU + 16×16 网格占空比 + 轴对称度，25% 为色块拓扑）+ 0.10 长宽比 + 0.05 颜色直方图`——零件位置与几何结构占 95%，颜色仅占 5%；机关 open 状态照片跳过；写三联图与 `report.json`（含 `structureSim/roll/poseAz/bestAz/scale` 逐张诊断与 joint 的 `yawDelta`）；达标为**双门槛**：`overall.score ≥ 0.6` **且** `structuralGate.passed === true`（任一非降级视角 `score < 0.48`、`silhouetteIoU < 0.54`、`peripheralIoU < 0.42`、`chiralMismatch === true`，或 `structureSim < 0.22 && colorSim < 0.25` 即一票否决），两者同时满足退出 0，任一不满足退出 1 供智能体迭代 |
| `calibrate <model> --photos photos.json --photo <照片id> --dir 照片目录` | 机位标定：单张照片按 az 0..345 × el -10..45 × 滚转 0/90/180/270 低分辨率扫描，输出 best 与 top5 及与清单标注方位角的偏差 |
| `booklet <model> -o out.pdf` | 生成拼装图纸 PDF |
| `edit <model> <add\|move\|remove\|set> [...] [-o out.brick.json]` | 单步增量编辑（`--id`/`--part`/`--color`/`--at`/`--on`/`--stud`），输出变更前后局部校验 `errors`/`warnings` 差异 |
| `mcp` | 启动标准 MCP JSON-RPC 2.0 stdio 服务端，提供 40 个工具、4 个工作流 Prompt 和 4 个只读资源。读写路径限于工作区与系统临时目录。看图选形流程见[重建指南](docs/VLM-RECONSTRUCTION-PLAYBOOK.md) |
| `sample-color <photo> --rect x,y,w,h [--wb-rect x,y,w,h]` | 白平衡色温校正与区域取色，输出 sRGB/Lab 与 Top-3 LDraw 色号匹配 |
| `identify <cropImage> [--wb-rect ...] [--allow-remote]` | 离线优先单零件轮廓+颜色识别（Top-K 目录匹配，远程识别默认关闭，需显式 `--allow-remote`） |
| `scaffold --photos ... --dir ... [--bom bom.json] [--edge-guided] [--l4] [--dims WxDxH] [--aspect-xy 宽/高] [--no-visual-hull]` | 照片 → 可运行脚手架。**`--dims` 是绝对尺寸声明**：同时驱动 Visual Hull 雕刻网格与脚手架计划，回包 `visualHull.dims/dimsSource` 可直接核对，产物尺寸按声明值验收（旧实现只改计划坐标，声明 10×10×30 却搭出 4×4×15）。纯照片模式默认先诊断一遍取实测 `targetXY`，基准比例不自洽时按 `--aspect-xy` 重建基准重跑（`baseline.repass` 记录原因）。`--no-visual-hull` 是显式降级（不雕刻，退回构型模板/色带骨架，`reason: disabled-by-flag`）。另支持 `--bom` 零件守恒、`--edge-guided` 砖缝梯度切分与 `--l4` 分层拆解序列重建 |
| `eval-gt <pred.brick.json> --gt <truth.brick.json> [--equiv equiv.json] [--photos photos.json] [--ceilings bench/fixtures/part-f1-ceilings.v1.json]` | 逐件真值评测（Part+Color F1 / Part-only F1（`partIdentity.partOnly`，`colorAgnostic` 的别名）/ 全局刚体防作弊位姿对齐 / 连接图 F1 / 证据覆盖率 / 等价区）。给了 `--ceilings` 就追加 **Part 级门禁**结论（`partF1Gate`，`required = max(下限, 比例 × 可达上界)`；**缺上界一律 `ceiling-missing` 判失败**），不通过时退出码 1 |
| `part-reach-ceiling --truth <gt.brick.json> --occupancy <产物.brick.json> --tier B1a\|B1b\|B1c\|B2 [--model 键] [--out 夹具]` | **可达上界标定**：真值件的实体 AABB 在产物体素里被完全覆盖的比例 → Part-only / Part+Color / 连接 F1 的理论天花板（`2R/(1+R)`）。夹具 [`bench/fixtures/part-f1-ceilings.v1.json`](bench/fixtures/part-f1-ceilings.v1.json) 是 Part 门禁与 `--ceilings` 的唯一真源 |

---

</details>

<details>
<summary>MCP 接入、智能体工作流与模型选择</summary>

## 接入 Harness（智能体工作流）

### MCP 看图选形（可选）

运行 `node cli/brickkit.mjs mcp` 后，可在 MCP 客户端调用 `reconstruct-from-photos`，传入 `{"photosDir":"bench/fixtures/cottage-photos","modelName":"cottage","choiceDims":"8x8x29"}`。`choiceDims` 按宽格、深格、高片填写，只用已确认的尺寸。未传时沿用原流程，同时提供 `observationsPath` 时优先用已有清单。

先调 `photo_choices` 看局部照片和 3–4 个形状候选，再用原参数加 `setId`、`answers` 调同一工具。只选可见表面，不填三维坐标，不确定选 `?`。仅当返回的 `observations` 非空时，原样交给 `scaffold_generate`，沿用同一 `dims` 并设置 `partAccurate: true`。详见[重建指南第八节的调用示例](docs/VLM-RECONSTRUCTION-PLAYBOOK.md#八看图选形photo_choices)。

只出**物理可行**的题时，再加 `mode: "feasible"`（不传或显式 `"surface"` 仍是上面的形状示意图题面，两者等价）：引擎先按真实无提示拟合出完整普通件，再跑 `searchLocalSurfaces` 预检，只把「当前原件」和「一种确实可执行的替换方案」配成 A/B，第三项固定 `?`，两项顺序确定性打散、不透露哪个是基线。题面只有 `taskId`、`views`（`photoId` 与原图未旋转画面的 `rectNorm`）和 `{id, kind, label}`，没有坐标、件号、来源身份。两次调用都要传同一 `mode`、`dims`、`maxTasks` 和同一照片集：

```js
const args = { photosPath, dir, dims: '8x8x29', mode: 'feasible', maxTasks: 2 };
const { content, structuredContent: quiz } = await client.callTool({ name: 'photo_choices', arguments: args });
if (!quiz.ok) throw new Error(`${quiz.code}: ${quiz.error}`); // choice-no-feasible-options 即本轮没有合格题

// 先看 content 里的对照图，再把下面这个 '?' 改成 A 或 B；没把握就保留 ?
const answers = [{ taskId: quiz.tasks[0].taskId, optionId: '?' }];
const { structuredContent: result } = await client.callTool({
  name: 'photo_choices', arguments: { ...args, setId: quiz.setId, answers, outPath: 'out/feasible.observations.json' },
});
if (!result.ok) throw new Error(`${result.code}: ${result.error}`); // 通过后才看 result.observations
```

`result.kept` 是明确保留原件的题，`result.skipped` 是未答、选 `?` 或置信度低于 0.5 的题；只有选了替换方案才生成 `scope: "local-surfaces"` v2，再以 `localSearch: true` + `partAccurate: true` 交给 `scaffold_generate` 并逐区核对 `reason`。`observations: null` 时既不写盘也不要传空清单。`stats` 的 `baselineParts` / `probed` / `feasible` 是实测计数，真实预检只说明该题的替换在物理上站得住，不保证结果更像；合格题有多少出多少，没有就返回 `code: "choice-no-feasible-options"`，不要改门槛或注入答案凑题。

要复核「替换是否真的更像」，再加 `verifyPair: true`：同一组参数出两次题，第二次多传 `reverse: true`，两份 `setId` 与 `taskId` 相同、A/B 内容对换、对照图同步，`stats` 只多出 `measurable` / `improving` 两个按探测所得候选池计的计数（不是已展示的题数）。答题时沿用 `verifyPair: true`，同时交 `answers` 与 `reverseAnswers`（字母各按眼前题面选，两轮独立判断，不预设 A/B）。两份都有效且指向同一真实方案才算通过：保留原件进 `kept`，两份都选替换且照片证据有正增益才产出 v2（置信度取较小值），其余进 `skipped`；回包多一个逐题的 `review`。没有采纳时同样 `observations: null` 且不写盘，`reverse` 只在出题可用，详见[重建指南第八节](docs/VLM-RECONSTRUCTION-PLAYBOOK.md#八看图选形photo_choices)。

需要逐区域小范围试拼时，再给 `scaffold_generate` 加 `localSearch: true`：沿用出题时的同一 `dims` 和同一照片集，`observations` 用上面 `photo_choices` 生成的非空 `scope: "local-surfaces"` v2 清单（保留每条 surface 的 `id` 与 `evidence`），必须同时 `partAccurate: true`，且不能和 `bom` / `bomPath`、`l4`、`noVisualHull` 一起传，否则直接返回 `ok: false` 与 `code: "obs-local-search-invalid"`。不开启时仍按原来的整批处理；开启后按区域独立尝试，最多验证 64 个候选组合，回包的 `partAccurate.observationPriors.search` 记录 `attempted`、`accepted`、`examined` 及逐区域 `regions`（`applied`、`hits`、`reason`）。适合外露的同层普通零件，复杂件与斜面仍需人工复核；用户锁定的零件不会被改动，照片看不准的题仍选 `?`，也不应据此声称还原精度一定提升。

如果照片上的角标框只截到普通件的一部分，可再加 `expandToParts: true`（缺省 `false`）：与 `localSearch: true`、`partAccurate: true`、出题时的同一 `dims` 和同一份 `scope: "local-surfaces"` v2 清单一起用（清单不记录来源尺寸，同一性由调用方保证），只补齐被提示直接命中的原件、不向邻件扩张，每侧最多扩 1 格且额外总格数最多 4、不超过框内已覆盖格数。扩出的格只限同颜色、同形状家族、同层同高，原始 `region`、`evidence`、`hits` 不变；新接缝要由真实照片独立核对，无证据时该区域记 `insufficient-visual-evidence` 并保留基线。调用仍包在 `if (result.observations)` 里并先查 `scaffold.ok`，`expansion` 与 `examined` 的读法见[重建指南第八节](docs/VLM-RECONSTRUCTION-PLAYBOOK.md#八看图选形photo_choices)。

不需要用户看图、也不需要手算坐标时，改用 `structureSearch: true`（缺省 `false`）：只要纯照片参数（`photosPath` / `dir`）、显式 `dims` 与 `partAccurate: true`，引擎就从**无提示 Visual Hull 成品**起步，自动比较同层同类普通件的局部拆分、合并、重新铺排与单件一格伸缩，只采纳**一处**最高分且物理校验通过的改动。参数回包的 `partAccurate.structureSearch`（与诊断里的 `visualHull.fitStats.partAccurate.structureSearch` 是同一份记录）给出 `attempted` / `examined` / `accepted` / `rejected` / `regions`：`attempted` 是生成并打过照片评分的候选数（≤256），`examined` 是真正跑过物理校验的候选数（≤64），`accepted` 只可能是 0 或 1，无采纳时 `regions` 为空数组。它不能和 `modelPath`、`bom` / `bomPath`、`observations` / `observationsPath`、`l4`、`noVisualHull`、`localSearch` / `expandToParts` 组合，缺 `partAccurate` 或缺显式 `dims` 也在写盘前返回 `code: "structure-search-invalid"`；没有可用的无提示拟合基线、或脚手架计划没有实际采用这份拟合模型时返回 `code: "structure-search-unavailable"`，两种情况都不会留下文件。边界与计数含义见[重建指南第八节](docs/VLM-RECONSTRUCTION-PLAYBOOK.md#八看图选形photo_choices)，它不承诺提高还原精度。

想先看几套互不相同的完整骨架、再决定落盘哪一套，用 `multiHypothesis: true`（缺省 `false`）：同样只要纯照片参数、显式 `dims` 与 `partAccurate: true`，引擎会在无提示 Visual Hull 赢家之外再拟合最多两套完整骨架，按全部可用视角独立比较照片证据，证据不够就保留旧基线，每次仍然只写一份正常脚手架。回包 `partAccurate.hypotheses` 给出 `baselineId` / `selectedId` / `selection`（`baseline` 表示旧赢家仍在，`auto` 表示按证据换了另一套，`explicit` 表示按 id 指定）/ `tried` / `candidates`（`id` 是 64 位小写十六进制内容摘要，另有 `source`、`parts`、`score` 与逐视角 `views`）/ `rejected`，候选顺序即对照图的 A/B/C 顺序。想换另一套落盘，把该候选的 `id` 原样作为 `hypothesisId` 重发同参数（同参数两次运行结果完全相同）；id 只在本轮候选里有效，别处或过期的 id 返回 `code: "hypothesis-mismatch"` 且不覆盖任何文件，缺 `dims` / 缺 `partAccurate` / 与 `modelPath`、`bom`、`observations`、`l4`、`noVisualHull`、`localSearch`、`structureSearch` 等组合则返回 `code: "hypothesis-invalid"`，都在写盘之前拒绝。再加 `hypothesisImages: true`（缺省 `false`）且存在可见差异时回一张对照图：同一块裁剪、同一个缩放，第一格是原图局部，其余是各候选的中性灰轮廓与砖缝，字母与 `candidates` 一一对应，图上不标基线也不标件号。同一投影下内部结构本来就不可辨，这套开关也不承诺提高还原精度，读法与拒绝码见[重建指南第八节](docs/VLM-RECONSTRUCTION-PLAYBOOK.md#八看图选形photo_choices)。

### 通用流程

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
5. 新还原优先使用 `b.autoStep({ guide: true })`，或运行下方命令把计划写入新文件。主体先拼，能独立扣合且有回装路径的模块另拼，每个普通步骤默认最多取两件。已有人工步骤默认保留。

```sh
node cli/brickkit.mjs auto-step examples/mecha.brick.json --guide -o out/planned.brick.json
node cli/brickkit.mjs validate out/planned.brick.json --assembly-audit --seam-audit --motion-audit --pretty
node build.mjs
node cli/brickkit.mjs viewer out/planned.brick.json -o out/planned.viewer.html
node cli/brickkit.mjs booklet out/planned.brick.json -o out/planned.booklet.pdf
```

`--max-per-step 1` 可切换为单件步骤。`guideFallback` 表示需要人工检查装配顺序。运行 `validate --motion-audit` 后查看 `stats.motionCoverage.unchecked`，逐个复核没有转动声明的候选接口。详见[通用图纸、动作与飞行器 V1–V4 复盘](docs/通用拼装与动作复盘.md)。

---

## 支持的 AI 模型推荐分级

基于固定双题盲测考卷（对称实拍粉色灯笼 + 复杂非对称实拍黄灰小飞船，统一 `pi` Harness，详见 [docs/model-tier-standard.md](docs/model-tier-standard.md) 与 `tools/eval-agent-tier.mjs`）：

| 模型 | 正式分级 | 实测表现摘要 | 使用建议 |
|---|---|---|---|
| **`gpt-6.2-sol`**（`pi`） | **Tier A（推荐）** | 灯笼 Part-only `0.7528` / Conn `0.3721` / PosAcc `48.86%`；飞船 105 件 1:1 级细节复刻（`diff 0.8246`、盲审 `4.5/5`） | **推荐使用**：可获得完整实物照片重建体验 |
| **`deepseek-v4.1-flash`**（`pi`） | **Tier C（不推荐）** | 虽能凑出 `0.83–0.90` 轮廓分，但灯笼 Part-only 仅 `0.3282`（细柱错看成粗柱）、飞船堆成实心方盒（盲审 `2.0/5`） | **不推荐**用于多角度实拍重建 |

> 其余中档与高性价比模型（如 `deepseek-v4-pro`、`Qwen4-Max`、`MiniMax-M4` 等）将按同一固定考卷陆续补测更新。

---

</details>

<details>
<summary>目录结构与开发阶段记录</summary>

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
catalog/                精选目录（216 种）、LDraw 扩展目录（合并后 4,714 种）、颜色表（41 色）
catalog/ldraw/          LDraw 官方零件库素材镜像（目录引用零件 .dat 权威几何 + manifest.json 来源/SHA-256 + verification.json 目录核对报告，CC BY 2.0）
catalog/ldraw-full/     （.gitignore）LDraw 官方零件库全量本地镜像（约 2.5 万种零件 + 基元，catalog-fetch --full 安装），识别/核对时可作二级解析源
schema/                 JSON Schema：brickbuild.schema.json、photoset.schema.json
examples/               示例模型：cottage（林间小屋，75 件）与 mecha（四翼重装侦察机甲塔，88 件实物重建样本）
out/                    示例输出：拼装图纸 PDF、渲染图
docs/                   数据格式、拍摄规范、截图、交付状态
tools/                  诊断与对账工具（convert-diagnose、structure-bands、four-view-compare、diff-bench 等）
```

---

严格验收时可使用 `validate --strict --wheel-ground-audit --fail-on-warning`，将结构或机构等审计警告纳入失败条件。

仅复核历史 Phase 16 分包交付范围时，设置环境变量 `BRICKKIT_VERIFY_PHASE16_SCOPE=1` 可额外检查当前 Git 工作区是否只包含该阶段允许的改动。

> **交付状态（2026-12-22 Phase 40–57 落地 + 全量复跑，数字真源见 [TEST_READY.md](TEST_READY.md)）**：已完成 `brickbuild 0.3` + M1–M18 确定性工具链、**39 工具** / 5 个工作流 Prompt / 3 资源的标准 MCP 服务（含工作区路径边界守卫）、UI v3 单文件工作台（[dist/viewer.html](dist/viewer.html)，10,501 KB / baked parts 120，含 assets-v1 overrides 基础覆盖层与 6157 实测五盒，已将 `src/viewer/main.js` 瘦身至 5,648 行）与 4,714 件多盒正交轮廓识别索引；全库 `catalog-verify` 4,714/4,714 核对通过（`hardErrors: []`），`31062-bird`（107 件）、`60239`（91 件）与 `lantern v10`（88 件）均达成完整结构/机构审计 0 error / 0 warning。Track B + Phase 4–57（含 Phase 57 60249 底盘 25/25 件与 6157 实测五盒、Phase 56 31099/31100/11001 官方说明书参考测试、Phase 40–54 只读复核/补拍/采集工具链）已全部合入 `main`。**全量实测（`main@92de7eec`，2026-12-22）**：`npm test` **5,927 项 / 5,919 pass / 4 fail**（13 suites，66m36s；4 项均为 3020 夹具锁的旧 `assetLock.contentHash`，已在 `92de7eec` 重钉，修复后 `assets-assembly` 49/49 + `catalog-semantics` → 58/58 通过）+ `npm run test:e2e` **143 / 143 PASS（153.9s）**；日常快速回归 `npm run test:fast` **295 / 295 PASS（26 文件，86.1s）**；`--check-fixture` 严格模式 exit 0（4/4 全复算匹配），三份冻结照片基准 `--only hash` 全 `bench-passed`，`eval-holdout.mjs` 仍诚实 **exit 4（`holdout-not-collected`，0 字节 ledger）**。**仍未完成**任意新实拍照片的自动精确复原验收与多模型同卷正式定级：SNOT `2b`/`2c`、屋顶阶梯保护、窄翼板层识别、白底白件掩膜增强与色度补偿均保持显式开启；`mecha` / `60239` 无 BOM 门禁与 BOM `conn-low` 仍有提升空间；`60239` 仍待真实实拍；缺清晰凸点/物理标定垫时 `absoluteScaleVerified` 恒为 `false`；多模型同卷分级表、多档位线上 VLM（`pending-live-llm-api`）、严格隔离 `holdout` 留出集与第三方盲拼物理签收仍待采集。完整实测与回归口径统一见 [TEST_READY.md](TEST_READY.md)。

</details>

<details>
<summary>目录覆盖范围与已知限制</summary>

## 现状与限制

**零件目录（已核对到官方 LDraw 几何）**

- 单件照片识别默认使用精选目录的 **216** 个候选；`identify --include-all` 才搜索合并目录的 **4,714** 个件号。候选数量不代表识别准确率。颜色表有 **41** 项。
- 合并件号均有按件加载的几何资产；离线单文件内嵌的是示例所需件与精选包，不包含全库。工作台默认显示其中有连接器定义且带真实几何的 **4,079** 个可添加件号，其余 **635** 个可以在「显示全部」中查看，但不等于可验证扣合；清单由 `node tools/build-editable-list.mjs` 从当前目录、几何索引与核对报告生成，重复执行不改写文件。
- 支持 6 向 SNOT 朝向（`up: "+y"|"-y"|"+z"|"-z"|"+x"|"-x"` 与 `snot` 片偏移）。
- 包含手性对称件元数据（`chiralPair`，如 `41769`<->`41770` 等），配合 `builder.mirror` 实现一键双侧手性镜像。
- 球窝关节（`ball` 与 `socket`）已进入连接器拓扑，支持球头与球窝的精确扣合、定位及静态校验。
- `catalog/ldraw/` 内置 LDraw 官方零件几何镜像（CC BY 2.0）。`node cli/brickkit.mjs catalog-verify` 会把每个手写定义与官方 `.dat` 实测尺寸、**侧凸点朝向与数量**逐件对账；**手写参数与官方几何冲突即报错**（退出码 1），不存在「标了 checked 但与官方矛盾」的条目。具体通过/失败状态以当前命令输出为准；它核对目录尺寸和已覆盖的连接字段，不等于完整实体、零件身份及机构运动已验收。
- `catalog/parts-ldraw.json` 是从官方 `.dat` 自动提取的扩展零件表（现为 4,690 种，含销孔/轴孔/夹口/侧凸点/底孔等连接字段），可直接在模型里引用；它的 `h` 由包围盒反推，非整片零件会有小数高度，这类条目不计入硬冲突（需要严格核对时用 `catalog-verify --strict-auto`）。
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

</details>

---

## 工程化交付：评测 / 排障复盘 / 压测

本仓库为 AI Agent 工具链路（MCP Server + 线上 VLM observations 管线）补充了三份可复现的工程化交付物，全部零新增依赖、默认离线、不读取线上凭证、不编造结果：

| 交付物 | 位置 | 关键结论（2026-12-23 实测） |
|---|---|---|
| 自动化评测（Eval） | [`eval/README.md`](eval/README.md) · [`eval/cases.jsonl`](eval/cases.jsonl)（95 条） · [`eval/run_eval.mjs`](eval/run_eval.mjs) | 95 条边界用例（80 条离线 + 15 条线上 `mode=live`），覆盖 9 个维度；离线确定性断言实测 **80 执行 / 61 通过 / 19 失败 / 76.25%**，15 条 live 用例在无凭证/未获预算确认时不执行且不计入分母；支持 `--limit` / `--category` / `--label` / `--compare` / 并发限制 / 可重试错误退避重试 / 可选 LLM-as-Judge（默认关闭，确定性断言失败不可翻案）与 `--self-test` 自检 |
| 脱敏真实失败 Trace 复盘 | [`docs/trace-postmortem.md`](docs/trace-postmortem.md) · [`eval/trace.mjs`](eval/trace.mjs) · [`eval/replay_trace.mjs`](eval/replay_trace.mjs) | 每条用例输出结构化 Trace（`request_id` / 分步 `latency_ms` / 模型名 / Token 用量 / 脱敏摘要 / `unfinished_steps`），落盘前经 `assertTraceSafe` 泄漏守卫；复盘 3 个真实案例：历史 50 件模型产物“均分 0.6272 但结构散架 + 10 个 confirmed 零件引用失败视角”、VLM HTTP body 卡死使 `timeoutMs` 失效（TOOL-080/081）、MCP junction 逃逸工作区根读取文件（MCP_-093）；核心业务代码未改动，附待确认修复方案与 `--compare` 复跑命令 |
| 端到端延迟与成本压测 | [`docs/benchmark.md`](docs/benchmark.md) · [`eval/bench.mjs`](eval/bench.mjs) · [`eval/pricing.example.json`](eval/pricing.example.json) | 本地确定性 MCP 工具链实测（90 个测量样本 + 3 warmup，并发 1/5/10，0 错误、0 费用）：short/medium/long 在 c=1 时 E2E P50 分别为 **7.71 / 20.73 / 32.23 ms**，吞吐约 **121.7 / 45.7 / 29.8 req/s**；单进程并发增大只放大排队延迟、不提升吞吐（CPU-bound）。**线上 LLM 的 TTFT / 延迟 / Token / 成本待实测填充**（脚本已通过本机模拟 SSE 自测：TTFT、分位数、超时、429 重试、usage 成本公式与 `--max-cost` 发请求前拦截；价格全部由 CLI 参数给出，不内置猜测值） |

### 一键复现

```bash
npm run eval -- --mode offline --label offline-baseline            # 全量离线评测（写 out/eval/<label>-<时间戳>.{json,md}）
npm run eval:selftest                                             # Eval + Bench 自检（脱敏/重试/并发/SSE/预算，不联网）
npm run eval -- --mode live --dry-run                             # 查看 15 条线上用例执行计划（零网络、零费用）
npm run eval -- --mode offline --label after-fix --compare out/eval/offline-baseline.json  # 改前/改后对比
npm run bench                                                     # 本地 MCP 工具链压测（默认并发 1,5,10，每格 10 次）
npm run bench -- --mode live --dry-run                            # 线上 LLM 压测计划（零网络、零费用）
node eval/replay_trace.mjs --model <model.brick.json> --photos <photos.json> --dir <照片目录> --out out/eval/replay-trace.json
```

> 线上用例与线上 LLM 实测需先确认预算并配置凭证（`EVAL_LLM_ENDPOINT` / `EVAL_LLM_MODEL` / `EVAL_LLM_API_KEY_ENV`）与可核验单价，完整命令与指标口径见 [`docs/benchmark.md`](docs/benchmark.md)；原始报告与未脱敏日志均写入已忽略的 `out/`，不会入库。

---

## 📄 许可证

本项目基于 [Apache-2.0](LICENSE) 发布；内置 LDraw 官方零件几何镜像遵循 CC BY 2.0 协议。
