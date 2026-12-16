# Phase 33 目录集成验收（E）

本文件只陈述已由已跟踪文件或只读探针实际核对的事实。未运行全局 build、未联网；目录数据、连接器定义和资产内容未在本次验收中修改。

- 机器可读证据：[`out/phase33-hy4/acceptance/integration-results.json`](../out/phase33-hy4/acceptance/integration-results.json)；探针 [`verify-integration.mjs`](../out/phase33-hy4/acceptance/verify-integration.mjs)。
- 冻结回归：[`test/phase33-catalog-integrity.test.mjs`](../test/phase33-catalog-integrity.test.mjs)，只读取当前目录与资产，不读取 `out/`、`catalog/ldraw-full/`。
- 目录证据源：`catalog/parts.json`、`catalog/parts-ldraw.json`、`catalog/phase33-inputs.json`、`catalog/phase33-ingestion.json`、`catalog/ldraw/{manifest.json,verification.json}`、`catalog/geom/index.json`、`catalog/assets-v1/index.json`。

## 1. 当前计数与口径

| 层 | 当前值 | 证据 |
|---|---:|---|
| 精选 `catalog/parts.json` | 216 | 文件读取 |
| 扩展 `catalog/parts-ldraw.json` | 4,690 | 文件读取；其中 105 件带 `phase33: true` |
| 精选∩扩展（同名优先精选） | 192 | 实际 ID 集相交 |
| 合并目录（唯一 `mergeCatalogParts`） | **4,714** | 216 + 4,690 − 192，与 `loadRepoCatalog()` 一致 |
| Phase 33 前基线 | 4,609 | `git show HEAD:catalog/{parts.json,parts-ldraw.json}` |
| `catalog/ldraw/verification.json` | total / verified / results = 4,714 / 4,714 / 4,714；missing 0；hardErrors 0 | 逐行 ID 集等于合并目录 |
| `catalog/geom/index.json` 与磁盘 `.bin.gz` | 4,714 | ID 集等于合并目录；新增 105 件 `bytes`/`gzBytes`/SHA-256 与文件实测一致 |
| `catalog/assets-v1/index.json` | 4,714 | ID 集等于合并目录；105 个新增 ID 均有索引条目与 definitions 文件 |
| `catalog/editable-parts.json` | 4,714 = kept 4,079 + dropped 635 | 可添加清单；4,079 件逐件通过真实几何与 `verification.json` 核对 |
| 颜色表 | 40 | `catalog/colors.json` |

基线未丢失不是只比较数量：冻结测试把 105 个已知新增 ID 从当前合并集合中剔除，要求剩下 4,609 个 ID 的排序 SHA-256 等于 `7350b51d370d2232e46dfb9629c238b212ee4363a7acd4449f213d4b3ae245bc`。探针另核实：相对 HEAD，扩展层新增正好 105 件、删除 0 件、既有记录改写 0 件；精选层改写 0 件。

## 2. 新增 / 既有验证 / 未解决

### 2.1 实际新增（105 件）

`catalog/parts-ldraw.json` 中 `phase33: true` 的 ID 与 `catalog/phase33-ingestion.json` 的 105 条 `included` 完全一致。每件均已核对：进入真实合并目录、`verification.json` 中 `ok:true`、几何索引与磁盘文件（压缩大小、解压大小、SHA-256）匹配、LDraw manifest `parts`/`files` 与磁盘 `.dat` 字节数/SHA-256 匹配、记录 `source` 回指同一 `.dat` 摘要、默认 CLI 精确件号查询命中。完整逐件结果见 acceptance JSON 的 `perId`。

代表件：`30031`/`98397`（高频把手，已核实各有一条 `bar` 接口记录并进入可添加列表；接口记录不等于物理扣合验收）、`30166`/`5414`/`5415`/`85975`（common 高置信缺口）、`4368`/`4369`/`7101`/`69633`（Technic 高置信缺口，配对件分别收录）、`46490`+`46490c01`/`46490c02` 与 `69633`+`69633c01`（装配/子件成对收录）、`15500`/`24504`/`30340`/`87747`（BOM 真缺口）。`phase33Role:"subpart"` 只说明子件关系，不改变 ID 集合。

### 2.2 已存在、只验证未新增

- tracked 清单的 58 条 `skipped-already-present` 全部在 HEAD 基线和当前合并目录中；既有定义未改写。6 条 `mapped-to-canonical-present` 的审计 ID 本身未建条，其规范目标 `40918-f1/f2`、`43903-f1`、`77834-f1/f2`、`73389`、`73398`、`1872` 均在合并目录且有几何资产。
- 外部 common 报告 27 行 `strong_alias_target_present` 的强别名目标，按当前合并目录逐行存在；这些是 ID 映射，不是几何/模具等价证明。
- 高频连接器修复 32 件与任务点名的 `32123a` 共 33 件，在当前目录中均为连接器正值；剩余 19 件仍为 0，未用猜测补接口。
- `out/catalog-hy4-3132/summary.md` 的 16 个 active ext-only 高证据件本来就在合并目录，属于“可达性”范畴，不是本次新增；`3660a` 按映射替代处理，未建条。

### 2.3 未收录 / 未解决

- tracked 清单：35 条 `unresolved-no-source`、5 条 `skipped-review`（`2682`、`4498`、`15391`、`15392`、`21459`）、6 条审计 ID 走规范件映射，均未按近似件建条。`4498/15391/15392/21459` 是武器类排除；`2682` 是语义冲突，保留既有 `2682a`。
- 上一份目录审计列出的 15 个在线 BOM 真缺口中，11 件已新增；仍未收录的是 `15391`、`15392`、`21459`、`4498`。8 个 `bk1215*` 是交付模型自定义件，不混入官方统计。
- common 报告 50 行核心高置信缺口中，48 行已在本次新增；仍缺席的是 `2682`（语义冲突）与 `40918`（无同名 `.dat`，走规范件映射）。其它 `mapped_variant_unresolved` 行没有被当作等价新增。
- 连接器为零的 635 件可直接分解：651 个旧零接口件减去 35 件已补接口（32 高频件、`32123a`，以及经核实 bar-clip 配对后收录的 `30031`/`98397`）= 618 个旧 ID，再加 17 个本次导入的无接口件 = 635。逐件集合核对结果为旧零接口 618、新增零接口 17；当前合并目录零接口总数 635。`65630` 与 `61409` 均保持无接口、不可添加；该算术由 HEAD 基线回放与当前目录直接计算。

## 3. CLI / 检索 / 推荐 / 编辑器覆盖

- `catalog <精确件号>`：105/105 命中 `exact` 行；`catalog --all` 返回 ID 集合覆盖全部 4,714 件。测试走 CLI 同一实现 `searchCatalogParts`，避免 105 次进程启动。
- `--scope recommended` 是**高频静态推荐层**，当前含 24 个新增件：`22667,30031,30166,33051,33085,33172,33183,4079,4368,4369,4472,46490,5058,5414,5415,55236,5741,5742,61409,69633,69858,7101,85975,98397`。其余 81 个新增件可通过精确 ID 或 `--all` 找到；推荐层刻意不纳入低使用频率件，这不是缺失。
- `catalog/editable-parts.json` 由 `tools/build-editable-list.mjs` 生成：kept 4,079、dropped 635、dropAlias 0，其中新增件 88/105 可添加、17/105 无接口。所有 kept 都有 `catalog/geom/index.json` 条目、`.bin.gz` 字节数/SHA-256/解压字节数匹配、`verification.json` 中 `ok:true`。导入的 105 件中有 69 件标注为 Parts Tracker；rebuilt JSON 的 `geometry.trackerLabeled` 为 68，表示通过几何与 `verification.json` 门禁后保留的 Tracker 件数（唯一未进入 kept 的 Tracker 新件是 `65630`），不是把 Tracker 统一标成 official。生成器重复执行时 `changed:false` 且文件（含 `generatedAt`）逐字节不变。
- 相对上一次清单，kept 只新增 `30031` 与 `98397`，kept 删除 0、dropped 新增 0；两个把手件由 dropped 移出，文件 SHA-256 从 `59aefb93e138bec7e661e4f49ade2444acf9b1c89f67b2ddb745fb988cac2f40` 变为当前值。逐件证据见 `out/phase33-hy4/acceptance/editable-delta-{before,after}.json`。
- `4519`、`32123a`、`30031`、`98397` 与代表新增件 `30166`、`5414`、`4368`、`1900`、`87747` 在 kept 集合；`61409`、`65630` 仍在 dropped 集合且理由为 `no-connector`。
- 骨架步骤口径：`partAccurate` 拟合已带权威装配顺序的步骤（含 local/structure 搜索零采纳与选定假设）时原样保留；默认非 `partAccurate` 的新构建在 3 件以上仍走 `guide` 重排，1–2 件保留原脚本。详见 [`docs/通用拼装与动作复盘.md`](通用拼装与动作复盘.md)。

## 4. 可复现命令

```bash
cd D:/Project/brickkit

node tools/build-editable-list.mjs
node tools/build-editable-list.mjs   # 第二次输出 changed:false，文件哈希不变

node out/phase33-hy4/acceptance/verify-integration.mjs
node --test test/phase33-catalog-integrity.test.mjs \
  test/phase33-ingest.test.mjs test/docs-spec-consistency.test.mjs \
  test/catalog-merge.test.mjs test/phase26-geometry.test.mjs \
  test/assets-assembly.test.mjs \
  test/e2e/tier1-feature-coverage/08-modular-and-export.test.mjs

node cli/brickkit.mjs catalog 30166
node cli/brickkit.mjs catalog 46490c01
node cli/brickkit.mjs catalog --all 1900
node cli/brickkit.mjs catalog --scope recommended
node cli/brickkit.mjs catalog-verify
```

## 5. 风险与边界

- 几何 SHA/大小核对与 `catalog-verify` 的 `ok:true` 不等于视觉、物理扣合或模具等价验收。
- 新增件来自本地官方/Tracker `.dat` 自动提取；官方/Tracker 状态与逐文件许可由 `test/phase33-ingest.test.mjs` 核对，未联网复核远端最新状态。
- 编辑器 dropped 635 件仍可在“显示全部”中查看；零接口只表示当前连接器模型没有记录，不代表物理上永不可用。`30031`/`98397` 的 `bar` 接口记录来自已核实的 bar-clip 配对，不自动外推到其它把手或任意角度。
- 历史文档（如 `docs/phase26-geometry.md` 的 4,609 件基线）保留原口径；README 顶部 Phase 16 历史数字保留并指向本文件的现行口径。
