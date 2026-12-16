# 目录检索、精确件号与别名/变体检索

入口：`node cli/brickkit.mjs catalog ...` 与 MCP `catalog_search`。两者共用 `src/core/catalog/search-catalog.mjs`；静态证据在 `src/core/catalog/search-metadata.mjs`。`searchByDimensions()` 的签名与既有过滤语义保持不变。

## 1. 检索范围

| 用法 | 范围 | `source` |
|---|---|---|
| `catalog`（无关键词） | 精选目录 | `curated` |
| `catalog brick` / `catalog 2x4` | 精选 + 高频推荐 + 已核实别名目标 | `curated+recommended-high-use+verified-aliases` |
| `catalog 35480` | 当前合并目录中的精确件号，无需 `--all` | 同上或显式范围 |
| `catalog --scope recommended` | 精选 + 高频推荐 + 别名目标（无关键词也生效） | `curated+recommended-high-use+verified-aliases` |
| `catalog --scope curated` | 只查精选；精确件号也不越界 | `curated` |
| `catalog --all` / `--scope all` | 全部合并目录；精确件号保留旧版前缀/文本命中，精确件排第一 | `curated+ldraw-auto` |

英文关键词（`brick`、`snot`、`hinge`、`bracket`、`plate`、`axle`）、中文别名、尺寸表达式（`2x4`、`h=3`）都按文本/尺寸匹配；只有含数字且不是尺寸的单个标记（如 `35480`、`u9158`、`103671-f1`）才被当作精确件号。`constructor`、`unknown-id-xyz` 等不会触发原型链或伪命中。

```bash
node cli/brickkit.mjs catalog                       # 精选清单
node cli/brickkit.mjs catalog 2356                  # 默认精确命中合并目录
node cli/brickkit.mjs catalog 30031                 # 新收录高频件
node cli/brickkit.mjs catalog 人仔车把              # 中文提示检索
node cli/brickkit.mjs catalog brick --all           # 英文关键词 + 全目录
node cli/brickkit.mjs catalog --all 3001            # 旧版前缀语义：3001/30014/30016/3001b，3001 第一
node cli/brickkit.mjs catalog 35480 --scope curated # 显式精选排除
```

## 2. 高频推荐与来源

静态推荐表目前 815 项，来源码：

- `u`：外部 Rebrickable 2021–2025 公共快照中的 `common` / `high_use` 行，以及已按该证据收录的新增件（如 `30031`、`5414`、`5415`、`4368`、`4369`）。
- `a`：active examples 中的 16 个 ext-only 件；`ua`：两处都有证据。
- 返回行带 `recommended=true`、`recommendationSets`、`recommendationSources`。`u` 只标外部来源，`a` 只标 active examples，`ua` 两者都标。
- 中文提示来自人工核对的非官方别名或本地 LDraw 英文标题派生词；`zhAliasSource` 明确标明来源，不伪造官方中文名。

示例：`30031` 可用“人仔车把”，`5414` 可用“右缺口弧形斜砖”，`4368` 可用“科技曲柄盘”。

## 3. 别名：ID 映射，不声称几何等价

`ALIAS_LINKS` 来自本地 `catalog/ldraw-full/*.dat` 的 `Part Alias` / `~Moved to` 头部与引用目标，以及 `src/ldraw/ldraw.js` 的 `OFFICIAL_ALIASES`。目标必须在当前合并目录存在，否则不返回。

- `99563` → `96910`（`ldraw-alias`），`3709` → `3709b`（`ldraw-moved-to`），`6575` → `6575a`（`ldraw-moved-to`）。
- 反向查询在真实件行的 `aliases` / `notes` 中列出来源；不存在的别名源不会生成伪零件。
- 两端都在目录时各自返回真实 `partId`，例如 `4589b` 与 `59900`；`exactCount` / `aliasCount` 区分精确与映射命中。
- 所有别名行标注 `equivalence=unverified-id-mapping`，只做 ID 映射，不代表几何或模具相同。

## 4. 变体、名称碰撞与总成说明

`VARIANT_NOTES` 与 `SEARCH_NOTES` 只提供有证据的说明和候选，不静默替代：

- `matchType=variant-alternative`、`equivalence=unverified`、附 `relation`、`evidence`、`source` 与“不得静默替代”警告。
- `61409` / `63965` 的旧编号可列出同名非 Obsolete 候选 `61409b` / `63965a`，不声称模具等同。
- `30237b` 不返回 `30237`：Open O Clip 与 Thick U-Clip 是不同模具。
- `4079b` 可列出已收录的 `4079` 作为 M 关系候选，但中心浇口标记未核实；`4079` 自身不再被描述为“未收录”。
- `2682`：Rebrickable 的 Plant Fern 与本地 LDraw `2682.dat`（单轨道岔）名称碰撞；`2682a` 只作“可能候选”列出。查询 `2682a` 会明确说明它带有 Rebrickable 2682 蕨类叶关键词，关键词与文件名来源不同，不声明模具等同。
- `46490` 是行星减速机构背板子件，`46490c01` 未收录；`69633` 是 18L 减震器主体，`67498-f1/-f2` 是完整总成候选，均非强制别名。
- `40145` 是圆形旋转茎板，不描述为完整转盘总成。

## 5. 同号/关键词相关 ID（来源清单）

来自 `out/phase33-hy4/sources/manifest.json` 的 `resolved[id].files` 静态核对结果，运行时只返回**当前合并目录中真实存在**的规范目标，不读取审计文件：

| 查询件号 | 相关目标（仅存在者） | 类型 |
|---|---|---|
| `40918` | `40918-f1`, `40918-f2` | LDraw 组件集：收缩/伸出两种姿态 |
| `43903` | `43903-f1` | LDraw 组件集 |
| `77834` | `77834-f1`, `77834-f2` | LDraw 组件集：伸出/压缩两种姿态 |
| `80280` | `73389` | LDraw 关键词交叉编号 |
| `80281` | `73398` | LDraw 关键词交叉编号 |
| `100729` | `1872` | LDraw 关键词交叉编号 |

这些行标记为 `matchType=related-alternative`、`equivalence=unverified-same-name-related`，附 `related.evidence` 与“不是精确命中、不得静默替代”警告；多姿态文件只作相关替代，不是一个精确件的别名。

## 6. 过滤、MCP 与兼容性

- `--has-connectors` / MCP `hasConnectors:true` 共用 `partConnectors()` 过滤；只表示引擎当前能生成接口记录，不代表某次扣合已通过。
- `--has-clips`、`--has-bars`、`--has-side-studs`、`--has-pins`、`--has-holes`、`--has-balls`、`--has-sockets` 继续由 `searchByDimensions()` 处理。
- MCP `catalog_search` 支持 `scope`、`hasConnectors`、`all`，返回 `source`、`scope`、`exactCount`、`aliasCount`、`alternativeCount`、`relatedCount`、`notes`、`recommendation`、`provenance`；`limit`、颜色可买性过滤、预览图版参数保持不变。
- `searchByDimensions(catalogOrList, query, options)` 仍是共享底层 helper；显式传 `curated` 时保持旧行为。

## 7. 验证

```bash
node --test --test-name-pattern A12 test/fix-diff-assets-cli.test.mjs
node --test test/phase33-search.test.mjs \
            test/phase33-mcp-search.test.mjs \
            test/catalog-merge.test.mjs \
            test/edit-and-mcp.test.mjs \
            test/mcp-part-picking-and-mechanisms.test.mjs
```

静态表与来源映射基于 2026-12-16 快照；精确件号始终查当前合并目录并保留 `--all` 旧版前缀语义，后续新增件号无需改表即可按编号命中。别名、变体和相关 ID 只是检索提示，尺寸、接口和可扣合性仍以目录几何、`snapPart()` 与 `validate()` 为准。
