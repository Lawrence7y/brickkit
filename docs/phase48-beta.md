# Phase 48C · Beta 候选版本与使用边界

**候选版本：`0.3.0-beta.1`；尚未对外发布。** 本页说明本地候选的定位、离线包打开方式、从完整源码检出的构建与验收命令，以及用户可依赖的范围。包版本只标识候选源码快照；`brickbuild` 数据格式、MCP 接口、装配格式和模型格式版本均未随包版本改变。

定位是「AI 辅助积木逆向建模、结构校验与拼装图纸生成工具」：从已有初稿出发，核对存疑零件、检查结构与装配顺序，导出单文件 3D 网页、A4 拼装 PDF 和 LDraw/MPD。它不是陌生实物照片的零干预精确复原服务。历史复测和发布缺口见 [照片还原能力与发布评估](照片还原能力与发布评估-20261218.md)。

## 打开离线包

取得 `out/beta/` 目录后，双击 `index.html`，或在浏览器打开 `file:///…/out/beta/index.html`。包内资源均为相对路径，无需本地服务器或联网。首页保留三套示例模型、图纸预览、A4 PDF、可编辑模型、灯笼初稿对照和六面拍摄引导入口；模型页加 `#view=book` 可直接看图纸。

`photos.html` 只在浏览器内检查六张原图并下载 `brickbuild-photos` 清单：照片不上传、不写本地存储，刷新即清空；它不会把照片自动变成模型。Photo 清单和后续 CLI 步骤见 [照片闭环使用指南](photo-loop-user-guide.md)。

## 两种 ZIP 与哈希核对

- **源码 ZIP**：完整的同版源码检出（源码、`beta/` 页面、示例、`catalog/ldraw/` 几何子集与构建输入）。用于 `npm ci`、`npm run build`、`node tools/build-beta.mjs` 以及严格模式复验；解压后从项目根目录运行命令。
- **离线 ZIP**：构建完成的 `out/beta/` 静态包。解压后根目录应直接有 `index.html`，双击即可离线查看示例与图纸；它不含源码、CLI 或构建输入，不能重跑严格来源核验，也不承担构建/建模功能。

随候选包提供的 `SHA256SUMS` 按相对路径记录哈希：在清单所在目录用 `sha256sum -c SHA256SUMS`（Linux/macOS/Git Bash）；Windows PowerShell 可用 `Get-Content SHA256SUMS` 查看清单，再用 `Get-FileHash -Algorithm SHA256 <文件名>` 逐项比对。哈希一致只说明文件与清单匹配，不是签名或外部真实性证明。

## 从完整源码检出构建与验收

在包含全部源码、示例、`beta/` 页面和 `catalog/ldraw/` 几何子集的检出根目录执行：

```bash
npm ci
npm run build
node tools/build-beta.mjs --out out/beta
node tools/check-beta.mjs --dir out/beta
node tools/check-beta.mjs --dir out/beta --browser
node tools/check-beta.mjs --dir out/beta --json
node tools/check-beta.mjs --dir out/beta --verify-sources --browser --json
```

[build-beta.mjs](../tools/build-beta.mjs) 只读白名单输入并把产物写入 `out/beta/`。[check-beta.mjs](../tools/check-beta.mjs) 的默认模式 `node tools/check-beta.mjs --dir out/beta` 是离线包只读黑盒检查：只读取发布包，不读当前源码、不重建、不核对来源；`--browser` 追加 `file://` 页面加载、入口可见、无网络请求、图片解码和 `#view=book` 检查，`--json` 只改变报告格式。浏览器缺失时 `--browser` 记失败，不能按跳过处理。

带 `--verify-sources` 的严格检查必须在完整同版源码检出中、刚用 `npm run build` 构建 viewer 并生成 `out/beta/` 后运行。它按当前源码和构建输入重算清单来源指纹、交付文件 sha256、候选版本与页面一致性，校验的是自洽性；不重建、不改包，也不是签名或外部真实性证明。当前 HEAD 已包含该接入，可在本源码检出内直接复跑严格核验；对外发布时仍须随候选包提供同版源码 ZIP，便于第三方独立复现。

完整顶层回归需在**该次** `npm test` 上命令级设置 `BRICKKIT_SLOW_TESTS=1`，不要导出或持久化到后续命令；E2E 单独运行，不继承该变量。

```bash
# macOS / Linux / Git Bash
BRICKKIT_SLOW_TESTS=1 npm test
npm run test:e2e
```

```bat
:: Windows CMD（变量只在子 shell 的这次 npm test 中生效）
cmd /v /c "set BRICKKIT_SLOW_TESTS=1&& npm test"
npm run test:e2e
```

```powershell
# Windows PowerShell（子进程执行，不改当前会话环境，也不覆盖 npm 退出码）
cmd /d /c "set BRICKKIT_SLOW_TESTS=1&& npm test"
npm run test:e2e
```

验收结果以随候选包提供的独立验收记录为准；本页不写通过成绩，也不表示候选包已对外发布。核对记录应写清候选版本、源码指纹、命令与原始报告路径。

## 依赖与浏览器

需要 Node.js 22.13+ 和按 `package-lock.json` 安装的依赖。`npm ci` 安装 Three.js、pdfjs-dist 和 Playwright；`sharp` 在 npm 中列为 `optionalDependencies`，但 `tools/build-beta.mjs` 的构建前检查要求它存在，缺了会失败。若安装时用了 `--omit=optional`，需补装 `sharp` 后再构建。构建脚本还会读取 `npm run build` 生成的 `dist/viewer.html`。透明 PNG 和 PDF 生成需要本机 Chrome/Edge，或运行 `npx playwright install chromium`；也可用 `CHROMIUM_PATH` 指定浏览器，构建脚本还支持 `BRICKKIT_BETA_CHANNEL`。`--browser` 按 `CHROMIUM_PATH` → 系统 Chrome/Edge → Playwright 自带浏览器的顺序查找。

## 桌面 CLI 与静态包

桌面 CLI 是开发者工具链：在有源码和 `node_modules` 的检出里处理自己的照片、生成脚手架、执行 `validate` / `render` / `booklet` / `export-ldraw` 并迭代模型。静态包是预生成产物：面向最终用户离线查看三套示例、初稿对照和图纸，并在浏览器内整理照片清单；它不含自动建模步骤，也不替代桌面 CLI 的校验与导出能力。

## 使用边界

- **检查覆盖范围**：默认检查覆盖发布包结构、包内资源解析、媒体文件和首页入口；`--browser` 覆盖 `file://` 下的页面行为；`--verify-sources` 只增加同版源码与构建输入的自洽性校验。四个开发样本的历史自动拟合结果见评估文档，其中三个使用合成渲染图、一个使用开发照片，不是独立实物盲测；候选包成绩以随包独立验收记录为准。
- **人工确认**：照片里标为 `inferred` / `uncertain` 的零件、连接、可动机构和装配顺序都需要用户按拆解照、清单或实物核对。结构校验只能排除已知不可行方案，不能证明某个可行方案就是原作。
- **隐蔽结构**：外观相近的搭法可能有完全不同的内部零件和连接；全遮挡时单靠外观照片无法唯一确定原结构。遇到歧义应补拍、提供尺寸参照与分层拆解照，或保留未确定状态，不要臆造交点。
- **独立真值**：目前没有独立逐件 BOM、实物连接真值、第三方复拼记录或隔离留出集，因此不能报告陌生实物的逐件还原率或实物复拼成功率；视觉相似度也不能换算成逐件命中率。
- **许可**：项目代码为 [Apache-2.0](../LICENSE)。随包 LDraw 几何按 [CC BY 2.0（个别文件头为 CC BY 4.0）](../catalog/ldraw/README.md) 再分发，需按来源许可署名并保留声明；项目许可不覆盖这些素材，也不构成 LEGO 商标授权。源码包不含用户照片、认证信息或未入库的 LDraw 整库。

候选版尚未对外发布；[交付状态](交付状态.md) 保留历史记录，[README](../README.md) 保留在线首页入口。
