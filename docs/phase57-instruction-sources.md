# Phase 57A — 官方图纸测试集第一批：可复用离线核验清单与真实采集

> 目标：从 LEGO 官方公开 Building Instructions 页面取得至少 3 个新的、彼此不同、仓库未用过的
> 中小套装说明书，建立一份小型、可复用的**离线核验清单**，记录每条来源的官方页面、从页面
> **实际链接**取得的 PDF URL、文号、摘要、字节、实测页数、封面与完成图判读、引用页与可转录
> 步骤区间。本阶段只做**开发参考**，不把这些资料用于真实盲测或复拼；**取得 PDF 不等于完成模型重建**。

## 1. 交付物与边界

| 文件 | 作用 |
|---|---|
| `tools/instruction-sources.mjs` | 离线核验工具（CLI + 纯函数导出）：清单格式校验、重复文号/错摘要/错误文件检测、指定缓存目录核对 SHA/页数/封面、缓存缺失明确报告。**不联网、不下载、不访问任意用户 URL**。 |
| `bench/fixtures/instruction-sources.v1.json` | 清单本体（`brickkit-instruction-sources/1`），纯元数据，不含任何 PDF/图片字节。 |
| `test/phase57-instruction-sources.test.mjs` | 18 项离线测试：格式、重复文号、错摘要、错误文件、非官方 URL、内嵌字节、步骤页越界、页码与步骤号分离（字号证据）、cache-miss、CLI 离线/缓存核对。 |
| `out/phase57/sources/cache-verification.json` | 实跑报告（不含原图）：本地缓存存在时对 3 份 PDF 的摘要/字节/页数/封面/文号核对结果。 |
| `out/phase57/sources/cache-miss-demo.json` | 缓存缺失演示报告：明确报告 3 条 `cache-miss`，不静默跳过。 |

**资料处置**：官方 PDF 与渲染图只缓存到 `.tmp/p57-official/<文号>.pdf`（按文号命名），
不入库、不分发；仓库内只保留摘要、页数、判读文字等元数据。

## 2. 采集方法（不信任文件名/标题）

1. 对每个套装，读取官方 HTTPS 页面 `https://www.lego.com/en-us/service/building-instructions/<set>`；
2. 从页面内嵌官方 JSON 的 `buildingInstructions[]` 取 `pdf.pdfUrl`、`sequence`、`isAdditionalInfoBooklet`、
   `coverImage.alt` —— PDF URL 来自**页面实际链接**，不是拼接/推断；
3. 把 PDF 下载到 `.tmp/p57-official/<docNumber>.pdf`（文号 = pdfUrl 路径最后一段）；
4. 用 `pdfjs-dist` legacy 实测页数与文本层；用 `@napi-rs/canvas` 300 dpi 渲染封面与结构判读页做目视判读；
   **步骤号取页面大字 numeral（字号约 26），页码取页角小字 numeral（字号约 10），两者必须分开**；
5. 多造型套装必须逐册核实：本批只选官方页面明确列出 `sequence 1/1`、`isAdditionalInfoBooklet=false`
   的单册套装，避免跨造型误用。

**页面类型区分（修正）**：comic 四格 introductions、app 介绍（Instructions PLUS）、袋号预览、
人仔/配件拼装、主模型编号步骤、完成展示页（无步骤号）、宣传页、零件清单、反馈页。
**页码不是步骤号**：例如 60249 的 p5 是步骤 1、p16 是步骤 9、p43 是步骤 34，而 p44 只有页码、无步骤号。

排除了仓库已有样本：31099、11001、31100、31062、60239。

## 3. 清单格式（`brickkit-instruction-sources/1`）

每条 `sources[]` 记录：

| 字段 | 含义 |
|---|---|
| `id` | 稳定 id（`<set>-<docNumber>`） |
| `set` | 套装号、名称、主题、类别、造型变体 id（防跨造型误用） |
| `officialPage` | 官方公开说明书页面（HTTPS，lego.com） |
| `pdfUrl` | 从页面实际链接取得的 PDF 地址（HTTPS，assets.prod.dbix.i.lego.com） |
| `docNumber` | 文号（PDF 文件名中的编号，末页文本层亦可检出） |
| `booklet` | 册序号/总数/是否附加册；单册为 `1/1` |
| `sha256` / `bytes` / `pageCount` | 摘要、字节、pdfjs 实测页数 |
| `coverReading` | 封面判读：PDF 页、文本层、官方 alt、目视描述、判读方法 |
| `completedReading` | ~~旧字段名~~，已改为 `completionDisplay`（见下） |
| `completionDisplay` | 完成展示页判读：PDF 页、文本层、`stepNumber: null`（无编号步骤号）、目视描述、判读方法 |
| `docNumberEvidence` | 文号在 PDF 中的出现位置说明 |
| `referencePage` | 引用页（零件清单页码，仅作件号参考，不是拼装步骤） |
| `pageStructure` | 页面类型结构：封面/comic/app/袋号预览/配件/主模型编号步骤（`mainModelNumberedSteps` 含页码范围与步骤号范围及字号证据）/完成展示/宣传/零件清单/反馈 |
| `independentSteps` | 可转录独立步骤区间（PDF 页码范围 + 结构说明；与 pageStructure 一致） |
| `constraints` | 单册/多造型/已逐册核实标记 |

`recommended` 记录下一阶段首选样本、实测页码、依据与限制。

## 4. 工具用法

```bash
# 仅离线格式校验（无缓存也不报错，日常测试用）
node tools/instruction-sources.mjs --fixture bench/fixtures/instruction-sources.v1.json

# 指定缓存目录核对 SHA/页数/封面/文号
node tools/instruction-sources.mjs --fixture bench/fixtures/instruction-sources.v1.json \
     --cache .tmp/p57-official --out out/phase57/sources/cache-verification.json --pretty

# 缓存缺失演示（明确报告 cache-miss）
node tools/instruction-sources.mjs --cache .tmp/p57-empty-cache \
     --out out/phase57/sources/cache-miss-demo.json --pretty
```

- `--cache` 缺省只做格式校验；给定时逐个在 `<cache>/<docNumber>.pdf` 核对；
- 缓存缺失 → `cache-miss`（info），明确报告，不静默跳过；
- 摘要/字节/页数不符或文件头非 `%PDF-` → error，退出码 1；
- 用法错误 → 退出码 2；工具**不接受网络 URL 参数**，不下载任何内容。

测试：`node --test test/phase57-instruction-sources.test.mjs`（18 项，全离线；仅本地缓存存在时做可选 smoke）。

## 5. 本批采集结果（3 套，均为单册、单造型）

| 套装 | 名称 | 文号 | 页数字节 | 封面文本 | 完成展示页(无步骤号) | 主模型编号步骤(页/步) | 引用页 |
|---|---|---|---|---|---|---|---|
| 60177 | Airshow Jet（喷气机） | 6222318 | 56 页 / 5,437,125 B | `60177` | PDF p54 | p4–p53 / 步骤 1–44 | p55（零件清单） |
| 60249 | Street Sweeper（清扫车） | 6305219 | 48 页 / 6,574,149 B | `60249` | PDF p44 | p5–p43 / 步骤 1–34 | p46–47（零件清单） |
| 60179 | Ambulance Helicopter（救护直升机） | 6222282 | 84 页 / 12,229,327 B | `60179` | PDF p77 | p6–p76 / 步骤 1–73 | p78–81、p83（零件清单） |

三套均来自 LEGO City 系列，官方页面各只列一本说明书（1/1），造型唯一，便于后续逐件核对。
封面目视判读：60177 为红/白/深蓝喷气机带飞行员；60249 为白/绿清扫车带旋转刷与车厢；
60179 为黄/红救援直升机，侧板标 "AMBULANCE"。

**页面结构（修正后）**：

- 60177：p1 封面、p2 comic、p3 人仔拼装（配件）、p4–p53 主模型编号步骤 1–44、p54 完成展示页、p55 零件清单、p56 反馈。
- 60249：p1 封面、p2 comic、p3 app 介绍（Instructions PLUS）、p4 人仔+绿桶配件、p5–p43 主模型编号步骤 1–34、p44 完成展示页（打开车顶/车顶装配）、p45 宣传、p46–47 零件清单、p48 反馈。
- 60179：p1 封面、p2 comic、p3 袋号预览（袋1→子件、袋2→直升机）、p4–p5 人仔/雪板配件、p6–p76 主模型编号步骤 1–73、p77 完成展示页、p78–81+p83 零件清单、p82 宣传、p84 反馈。

主模型步骤号由页面**大字 numeral** 判定（如 60249 p5=1、p6=2、p16=9、p43=34；60177 p4=1、p53=44；
60179 p6=1、p76=73），完成展示页只有**页角小字页码**而无步骤号。

采集时另查过 31070/31067/31105/31108/31051 等 Creator 3-in-1 套装：其官方 PDF 为 184–276 页的
多造型合订本，存在造型歧义，按"优先无歧义单册"规则未纳入；31040 Desert Racers 封面列多个套装号
（31040/31043/31045），有歧义，亦未纳入。

## 6. 下一阶段首选样本

**首选：60249 Street Sweeper（文号 6305219）**

- **实测页码**：共 48 页；p1 封面、p2 comic、p3 app 介绍、p4 人仔+绿桶配件、**主模型编号步骤 1–34 在 p5–p43**、p44 完成展示页（打开车顶）、p45 宣传、p46–47 零件清单、p48 反馈。其中底盘步骤 1–9 在 p5–p16（第 2 步跨 p6–7、第 5 步跨 p10–12）。
- **依据**：三套中页数最少（48），官方页面单册（1/1）无造型歧义；为单造型清扫车，主模型步骤区间清晰（步骤 1–34 / 页 p5–p43，步骤号由大字 numeral 判定），封面与完成展示目视判读一致，摘要/字节/页数已在本地缓存核对通过。
- **限制**：
  1. 封面文本层只有套装号 `60249`；文号 6305219 来自官方 pdfUrl 与末页文本，非封面图案；
  2. 页码（页角小字）不是步骤号（步骤框大字）：p5=步骤1、p44 无步骤号（完成展示页）；
  3. 目视判读是描述性结论（模型类别、配色），不是零件级真值；57A 阶段未转录或统计任何零件（底盘步骤 1–9 的逐件转录见 `bench/fixtures/instructions/60249-chassis-6305219.json`）。

## 7. 实跑命令与报告

```bash
# 缓存核对（本地缓存存在时）
node tools/instruction-sources.mjs --fixture bench/fixtures/instruction-sources.v1.json \
  --cache .tmp/p57-official --out out/phase57/sources/cache-verification.json --pretty
# → summary: sources=3, errors=0, warnings=0, cachedOk=3, cacheMiss=0

# 缓存缺失演示
node tools/instruction-sources.mjs --fixture bench/fixtures/instruction-sources.v1.json \
  --cache .tmp/p57-empty-cache --out out/phase57/sources/cache-miss-demo.json --pretty
# → 3 条 cache-miss，退出 0

# 测试
node --test test/phase57-instruction-sources.test.mjs   # 18 pass, 0 fail
```

报告仅含元数据，不含任何 PDF 或渲染图；原始资料仅在本地 `.tmp/p57-official/`。
