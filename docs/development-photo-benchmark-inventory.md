# 开发照片基准盘点（development-photo-benchmark-inventory）

- 日期：2026-11-08；分支：`fix/catalog-verify-hard-errors`
- 性质：**纯资料盘点**，不实现功能、不改模型。未运行 `npm test`/`diff`/`qa`（按任务口径由后续脚本统一执行），本会话只运行了只读检查与 sha256/JSON 读取。
- 本盘点涉及 package.json、CI 配置、tools/qa_run.mjs、test/、examples/ 与照片元数据。除本文件外未新增任何文件。

---

## 1. package.json 与既有工作区改动

`package.json` scripts（package.json:6-15）：`test` / `test:e2e` / `test:all` / `build` / `demo` / `validate` / `booklet` / `qa` / `assets:build`。

> 2026-11-30 更新：`test` 仍只跑 `test/*.test.mjs`；新增 `test:e2e` = `node --test --test-concurrency=1 "test/e2e/**/*.test.mjs"`；
> `test:all` 改为 `npm run test && npm run test:e2e`（此前为不带路径的 `node --test`，语义含糊且与文档不一致）。
- `engines.node >= 22.13.0`；本机实测 `node --version` = **v22.22.2（满足）**。
- 依赖：`@napi-rs/canvas`、`pdfjs-dist`、`three`；devDeps：`esbuild`、`playwright`；optionalDeps：`sharp`；license Apache-2.0。
- **工作区未提交改动（本会话 `git diff package.json` 实测）**：`test` / `test:all` 增加了 `--test-concurrency=2`。
- `.gitignore` 未提交改动：新增 `work/`（.gitignore:28，"tools/session-serve.mjs 的照片/模型/纠正落盘"）。这决定了下文所有 `work/` 照片均不入库。

工作区与照片/测试直接相关的其他改动（`git status --porcelain` 摘要，全仓 4821 条改动主要为 catalog 资产，不展开）：
- M：`test/diff.test.mjs`（+282 行）、`test/core.test.mjs`、`examples/lantern.photos.gt.json`（+48）、`examples/mecha.reference.photos.json`（+142）、`docs/实物机甲验收目标.md`（+2）
- ??（未跟踪）：`test/anti-anchor-benchmark.test.mjs`、`test/photo-convert.test.mjs`、`test/physics-audit.test.mjs`、`test/p16*~p18-60239*`、`test/viewer-*`、`examples/fixtures/`、`examples/lantern.reconstructed.v10.brick.json`、`scripts/gen-lantern-v10.mjs`
- D：`test/brickvlm-*.test.mjs`、`examples/gen-lantern-v2..v9.mjs`（历史已移至 `archive/lantern-history/`）

## 2. CI

**仓库没有任何 CI 配置**：`.github/` 目录不存在；`.circleci/`、`.gitlab-ci.yml`、`Jenkinsfile`、`azure-pipelines.yml`、`.travis.yml` 均不存在；`find . -maxdepth 2 -name "*.yml"`（排除 node_modules/catalog）无结果。

事实上的"CI"是本地命令：`npm test`（66 个 `test/*.test.mjs`，`ls test/*.test.mjs | wc -l` = 66）+ 各端到端验收命令（§6）。

## 3. tools/qa_run.mjs（查看器/图纸截图冒烟，与照片基准无关）

- 用途：Playwright 打开 `dist/viewer.html`（tools/qa_run.mjs:14），截图 16 组视图（d1~d6 桌面、m1~m4 移动端、b0~b7 图册页）到 `qa/`，捕获 pageerror/console 报错。`qa/` 已 gitignore。
- 环境条件：需先 `node build.mjs` 生成 `dist/viewer.html`；chromium 探测顺序为 `/usr/local/bin/chromium`、`/usr/bin/chromium`、`/usr/bin/chromium-browser` 或 `CHROMIUM_PATH`（tools/qa_run.mjs:6）——**都是 Linux 路径**；Windows 上探测结果为 undefined 时回落 playwright 自带浏览器，本机 `%LOCALAPPDATA%/ms-playwright/` 已装 chromium-1223（实测）。可选参数：`node tools/qa_run.mjs <名称前缀>` 过滤部分用例。
- git 状态：`tools/qa_run.mjs`、`tools/qa_book.mjs` 均已跟踪、无工作区改动。
- 同族工具 `tools/qa_book.mjs`（图册冒烟）。

## 4. 照片元数据清单（examples/ 下 7 个 photos JSON + GT 目录）

格式均为 `brickbuild-photos`（v0.2~v1.2）。判别口径：**"真实照片"指清单与文档口径中的实物拍摄**；文件本身无相机 EXIF（4 张 GT 与 4K 原图均 JFIF+ICC，见 §5），真实性以仓库内文档链为准，不做超出证据的断言。

| 清单 | file 引用数 | 内容 | 真实/合成 | 照片文件位置 | 是否存在（实测） |
|---|---|---|---|---|---|
| `examples/lantern.photos.gt.json` | 4 | 灯笼"实物真值照片集（Ground Truth）"，v10 换员重定案 | 真实（文档口径） | **仓库内** `examples/lantern-photos-gt/`（4 张，git 已跟踪） | ✅ 4/4，sha256 与清单 4/4 吻合（`sha256sum` 实测） |
| `examples/lantern.photos.symmetric.json` | 10 | 全量 10 张原始实拍索引（6 探索 + 4 张 4K 定案真值） | 真实（文档口径） | 外部 `D:/bingdown/新建文件夹 (2)/` | ✅ 10/10，sha256 与外部文件 10/10 吻合（实测） |
| `examples/lantern.photos.json` | 6 | 灯笼探索照片清单 | 真实（文档口径） | 外部（见 diffable sourceDir） | ✅ 6/6 文件在 `D:/bingdown/新建文件夹 (2)/` 与 `work/lantern-bench/photos/` 均有同名文件 |
| `examples/lantern.photos.diffable.json` | 1（lantern_a045） | 仅供 diff 对账的"直立+全景"子清单 | 真实（文档口径） | `sourceDir: "D:/bingdown/新建文件夹 (2)"`（diffable.json:10） | ✅ 存在 |
| `examples/mecha.photos.json` | 25 引用 / 去重 15 文件 | 机甲多角度 + 局部拆解（timestamp 组 + media_* 组） | 真实（文档口径） | `D:/bingdown/新建文件夹/`（timestamp 组）；media_* 组**未定位** | ✅ 11/11 timestamp 存在；❌ 4 张 `media_1792834111028_9576cd6d.jpg` 等在仓库与 `D:/bingdown` 前 3 层均未找到 |
| `examples/mecha.reference.photos.json` | 17（全部带 sha256） | 机甲参考照片，"未经过相机标定，角度为人工估计" | 真实（文档口径） | `D:/bingdown/新建文件夹/`（file 带 `新建文件夹/` 前缀，`--dir` 基准 = `D:/bingdown`） | ✅ 17/17 sha256 吻合（Node crypto 脚本实测） |
| `examples/cottage.photos.json` | 25 | iPhone 15 主摄、方格纸基准、转台、门/屋顶机关 | 真实（文档口径） | 仓库无、`D:/bingdown` 无 `ext_*.jpg` | ❌ **25 张照片文件均未定位**（out/ 下只有同名渲染 PNG） |

其他：`examples/60239/` **无照片**，是官方乐高套装 60239-1 的指令复拼（§6.3）。

## 5. 真实照片样本明细（照片文件本体）

### 5.1 仓库内唯一真实照片集：`examples/lantern-photos-gt/`（4 张，git 已跟踪）

| 文件 | 仓库 sha256（实测匹配） | 分辨率（JPEG SOF 实测） |
|---|---|---|
| `lantern_gt_base_ortho.jpg` | d29906d1…f9048（清单 4/4 匹配） | 1024×768 |
| `lantern_gt_side_flat_1.jpg` | 5a44dc34…8425a | 1024×768 |
| `lantern_gt_side_flat_2.jpg` | 3169dd27…b1feb4b | 1024×768 |
| `lantern_gt_top_ortho.jpg` | 4fc17d6a…c2503d2 | 768×1024 |

- JPEG 头实测：`ffd8ffe0…4a464946…ffe2…"ICC_PROFILE"`——**JFIF + ICC 配置文件，无相机 EXIF**（经过重编码，无法从文件自证拍摄设备）。
- 与 4K 原图的关系：`lantern.photos.symmetric.json` 记载源集为 `D:/bingdown/新建文件夹 (2)` 的 10 张 4096×3072 原图（sha 与外部文件 10/10 吻合）。GT 4 张与其中 4 张 4K"定案真值"（`1793197983018`/`1793197982886`/`1793197982836`/`1793197982983`）**分辨率、方向、命名角色一致但 sha 不同**（降采样重编码所致）。逐张对应关系是按分辨率/方向/角色的推断，未做像素级核对——按推断记录，不当定论。
- 工作区改动：`examples/lantern.photos.gt.json` 为 M（+48 行，重定案注释）。

### 5.2 外部真实照片集（不在仓库）

- `D:/bingdown/新建文件夹 (2)/`：灯笼 10 张 4K 原图（sha 10/10 吻合 symmetric 清单）。
- `D:/bingdown/新建文件夹/`：机甲照片 ≥17 张（reference 清单 17/17 sha 吻合），目录实测共 30 个文件（含清单外照片，未逐一核对）。
- `work/lantern-bench/photos/`：灯笼 10 张（与 `D:/bingdown/新建文件夹 (2)` 同名同号），另有 `photos-r90/`、`photos-r270/` 旋转派生副本。**`work/` 整体被未提交的 .gitignore 条目排除（.gitignore:28），仅本地存在。**

### 5.3 合成/非照片素材（明确区别于真实照片）

- `test/diff.test.mjs:31-50` 自建"合成图片工具"（`blank`/`fillRect` 生成 RGBA 原始图），单元测试大量使用合成图，与真实照片无关。
- `work/lantern-bench/` 下的 `coarse-*.png`、`m1/m2-*.png`、`fourview-*.png` 与 `out/` 下 `lantern_gt_*.png` 均为渲染产物。
- `examples/fixtures/` 三个是模型 JSON 缺陷件，不是照片（§7）。

## 6. 全量与端到端验收命令（含环境条件）

### 6.1 全量测试

```bash
npm test        # node --test --test-concurrency=2 test/*.test.mjs（66 个文件）
npm run test:all
```
- 环境条件：Node ≥22.13.0（满足）；部分用例需要 Chrome/Edge 渲染掩膜，缺失时按 `test/anti-anchor-benchmark.test.mjs` 的 `chromiumAvailable()`（Windows 探测 `C:/Program Files*/Google/Chrome/...`、Edge）**自动 skip 并注明原因**。
- 本会话未运行（按任务口径留给后续脚本）。

### 6.2 模型级验收（validate/diff/diagnose，AGENTS.md 口径）

```bash
node cli/brickkit.mjs validate <model.brick.json> --photos <photos.json> --seam-audit --motion-audit --pretty
node cli/brickkit.mjs diff <model.brick.json> --photos <photos.json> --dir <照片目录> --out-dir out/<x> --pretty
node cli/brickkit.mjs convert-diagnose <model.brick.json> --photos <photos.json> --dir <照片目录> --pretty
node cli/brickkit.mjs check-observations <observations.json> --model <model.brick.json> --diff-report out/<x>/report.json
```
- diff 的 `--dir` 是照片目录（cli/brickkit.mjs:87）。渲染掩膜需要 Chrome/Edge 或 `CHROMIUM_PATH`。
- **机甲 diff 依赖外部盘**：照片在 `D:/bingdown`（reference 清单 file 前缀 `新建文件夹/`）；换机器不可复现。

### 6.3 端到端基准（P0）

- `test/anti-anchor-benchmark.test.mjs:16-21` 头注钉死的 P0 验收命令 #4：
  ```bash
  node cli/brickkit.mjs diff examples/lantern.reconstructed.v10.brick.json \
    --photos examples/lantern.photos.gt.json --dir examples/lantern-photos-gt \
    --out-dir out/p0-diff-lantern-gt-v10
  ```
  断言 `overall.score >= 0.90 且 structuralGate.passed === true`（头注实测 0.9225238）。
- **历史实测证据（本会话读取 `out/base-diff-v10/report.json`）**：4 张 GT 全部参与打分（0.9254/0.9018/0.9378/0.9250），`overall.score = 0.9225`，顶层 `structuralGate = {passed:true, minPhotoScore:0.9018, failedViews:[]}`。注意该报告的 gate 字段在报告顶层 `structuralGate`，而 `overall` 内字段名是 `structuralGatePassed`——两个口径都存在，读取时勿只取一处。
- 60239 复拼的冻结验收标准：`examples/60239/60239.acceptance.json`（91 件权威分配、`minProductScore: 0.6`、`minStepScore: 0.7`、strictZeroErrors/Warnings）。
- 当前未达标项：**机甲 diff `overall.score = 0.547 < 0.6`**（docs/实物机甲验收目标.md:3；`audit/photo-mask-and-diff-20261104/REPORT.md` 记载 10 张可对账照片全部走真实轮廓 `degraded = 0`）。

### 6.4 构建/交付与查看器冒烟

```bash
node build.mjs          # 先于 qa/viewer
npm run qa              # tools/qa_run.mjs；需 dist/viewer.html；Windows 下依赖 playwright 自带 chromium（已装）
npm run validate        # cottage validate 快捷键（但 cottage 照片文件缺失，photos-only 校验仍可跑）
npm run booklet / viewer / export-ldraw（cli/brickkit.mjs）
```

## 7. 基准与负样本

### 7.1 正向基准

- **P0 防锚定基准** `test/anti-anchor-benchmark.test.mjs`（未跟踪）：A1 用真实污染样本 v9（`examples/lantern.reconstructed.v9.brick.json`，层厚/以板代砖）、A2 测试内构造的合成负样本（4×4 平台单臂风车偏置）、A3 合成 diff 报告 + 合成 observations（`obs-poisoned-evidence` 路径）、A4 v10 黄金基线快断言（文件 <90 秒，不做 4 图 diff）。A1 的【层厚过满告警】需渲染掩膜，无 Chrome/Edge 时 skip。
- **灯笼 v10 黄金基线**：`examples/lantern.reconstructed.v10.brick.json` + `scripts/gen-lantern-v10.mjs`（均未跟踪）+ GT 照片（§6.3）。
- **60239 冻结标准**（§6.3）。

### 7.2 负样本（缺陷件/登记表）

- `examples/fixtures/`（未跟踪目录）：
  - `cottage.pin-incomplete.brick.json`（销孔残缺）
  - `lantern.v10.seam-defects.brick.json`（P7 修复前的 81 件接缝缺陷版；meta 注明 `photoSet: lantern.photos.gt.json`）
  - `mecha.motion-defect.brick.json`（机关缺陷）
  - 消费方：`test/physics-audit.test.mjs:67/163/504/511`（负向冻结：缺陷消失即测试失败）、`test/photo-convert.test.mjs:1121`、`test/viewer-xray.test.mjs:55`；`docs/乐高拼插与防穿模规范.md:133` 称其为"真实反例（已冻结为负样本）"。
- `test/known-defects.mjs`：已知未解决缺陷登记表，粒度 =「错误码 + 受影响零件集合 + 数量」多重集，`test/defect-gates.test.mjs` 做门禁（多出/减少/重复都会失败）。
- `docs/prd-v2/implementation-A/contracts/fixtures/`：8 个 `negative-*.assembly.brick.json`（double-placement、inventory-double-consume、missing-asset、missing-reference、placement-cycle、recursive-template、unknown-connector）+ 1 positive + `make-fixtures.mjs` + `fixtures-report.json`（工作区 M）。

### 7.3 基准分数现状汇总

| 基准 | 阈值 | 最近实测 | 证据 |
|---|---|---|---|
| 灯笼 v10 × GT 4 张 | score ≥0.90 + gate | 0.9225，gate passed | `out/base-diff-v10/report.json`（本会话读取）+ 测试头注 |
| 机甲 × 实拍 | score ≥0.6 + gate | 0.547，未达标 | docs/实物机甲验收目标.md:3、audit/photo-mask-and-diff-20261104/REPORT.md |
| 60239 复拼 | product ≥0.6 / step ≥0.7 | 历史多轮 `out/60239-diff-*` 目录 | acceptance.json；本轮未复跑 |

## 8. 许可与来源已知程度

- 仓库整体 license：Apache-2.0（package.json + LICENSE）。**4 张 GT 照片无单独许可声明**，随仓库以 Apache-2.0 发布（口径：仓库文件，未找到针对照片的独立授权文件）。
- 照片来源：清单 capture 元数据记载为作者自拍（智能手机、麦当劳餐垫/桌面参照）；外部源目录 `D:/bingdown/...` 由清单内 `sourceDir`/file 前缀记载。除此之外无拍摄者授权文书。
- `assets/instructions-lego/`（gitignore）：官方乐高说明 PDF，.gitignore 注释明确"版权归 The LEGO Group…不得再分发"；60239 复拼的原始依据，不入库。
- `catalog/ldraw/`：LDraw 官方零件库镜像，CC BY 2.0（AGENTS.md 口径）。

## 9. 不可凭空认定的事项（如实记录）

1. **"照片未参与调参"不可认定**。灯笼 GT 4 张与 symmetric 10 张为**同一批拍摄**（symmetric.json note："6 张多角度探索照片与 4 张 4K 超高清正交/平视定案真值照片"）；v9→v10 的迭代与 GT diff 验收（out/base-diff-v10）都建立在这批照片上。GT 参与过验收与迭代是事实；"盲测独立性"只有 `work/lantern-bench/REPORT.md` 的文档口径（2026-11-04 盲测记录，且盲测用的 10 张与 GT 源同为一批照片）。
2. **"实物复拼"仅文档口径**。REPORT.md/audit 报告描述了实体模型与拍摄过程，但本会话无实物可核；不能据此断言模型-实物一致性超过已跑 diff 的证据范围。
3. **GT 4 张是重编码副本**（1024×768，无 EXIF，sha 与 4K 原图不同）；逐张与 4K 源的对应为推断。
4. **机甲 4 张 media_* 照片未定位**（`media_1792834111028_9576cd6d.jpg` 等，mecha.photos.json 引用；仓库与 `D:/bingdown` 前 3 层均无）——涉及这些照片的 diff 会缺输入。
5. **cottage 25 张照片文件未定位**（仓库无、`D:/bingdown` 无 `ext_*.jpg`）；`cottage.photos.json` 只能做元数据校验（check-photos），无法做视觉 diff。
6. `work/`（lantern-bench 会话目录、10 张照片、REPORT.md）仅存于本机，被未提交的 .gitignore 条目排除——**换机器即消失**；若作为基准依据需先决定是否入库。
7. 机甲参考照片"角度为人工估计、未经过相机标定"（mecha.reference.photos.json capture 口径），azimuth/elevation 误差按 ±15° 量级估计（lantern diffable poseUncertainty 同口径）。

## 10. 本会话执行过的检查清单（证据）

- `git diff package.json` / `git diff .gitignore`：test 脚本并发改动、work/ 忽略条目（§1）。
- `git ls-files examples/lantern-photos-gt/`：4 张 GT 已跟踪；`git status --porcelain`：M/?? 状态清单（§1、§8 前置核对）。
- `sha256sum examples/lantern-photos-gt/*.jpg`：4/4 与 gt.json 吻合。
- `sha256sum "D:/bingdown/新建文件夹 (2)"/*.jpg`：10/10 与 symmetric.json 吻合。
- Node crypto 批量核对：mecha 两份清单 17 个带 sha 的文件 17/17 吻合 `D:/bingdown/新建文件夹/`（第一次脚本因路径前缀拼接错误报 17 missing，修正基准目录后重跑得 17/17，已修正）。
- JPEG 头/SOF 解析（node -e 脚本）：GT 4 张 1024×768/768×1024、灯笼 4K 原图 4096×3072、全部 JFIF+ICC 无 EXIF。
- `node --version`：v22.22.2；`ls %LOCALAPPDATA%/ms-playwright`：chromium-1148/1223 已装。
- 读取：tools/qa_run.mjs 全文、test/anti-anchor-benchmark.test.mjs 头注、test/diff.test.mjs 头部、test/known-defects.mjs 头注、work/lantern-bench/REPORT.md + NOTES.md 头部、audit/photo-mask-and-diff-20261104/REPORT.md 头部、docs/实物机甲验收目标.md（门槛/推进次序/实物验收段）、docs/照片还原链路.md 头部、examples/60239/60239.acceptance.json、out/base-diff-v10/report.json。
- 未运行（留给后续脚本统一执行）：`npm test`、任何 `diff`/`validate`/`qa`/`build`。
