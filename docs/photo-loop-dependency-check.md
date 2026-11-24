# 照片闭环切片依赖与文档清单核对（photo-loop-dependency-check）

- 日期：2026-11-08；分支 `fix/catalog-verify-hard-errors`（HEAD `1fa64d60`，工作区未提交改动**保留原样**）。
- 性质：**只读核对报告**。本会话仅新增本文档；未 `git add`、未提交、未批量修改、未运行测试/渲染/diff/bench/build、未启动服务、未触碰 `src/core/` 引擎判定目录与 `catalog/assets-v1` 资产锁。
- 上游依据（本会话全文实读）：`docs/development-photo-loop-plan.md`（W0–W9 工作包与依赖清单）、`docs/catalog-semantics-final-delivery.md`（目录语义迁移收口基线）、`docs/development-photo-benchmark-inventory.md`（照片来源与独立性盘点）、`docs/photo-session-api.md`、`docs/photo-revise-api.md`。
- 本文所有"实存/缺失/行号/计数"均为本会话实跑命令的输出，未沿用方案文档的旧数值（行号已随工作区漂移的逐处标注）。

---

## 1. 目录迁移后的现状基线（本会话实数）

| 项 | 命令 | 结果 |
|---|---|---|
| 工作区未提交改动总数 | `git status --porcelain=v1 \| wc -l` | **4886** 条 |
| 测试文件（磁盘） | `ls test/*.test.mjs \| wc -l` | **72** |
| 测试文件（已跟踪） | `git ls-files 'test/*.test.mjs' \| wc -l` | **51** |
| 未跟踪测试 | 两者差集（`comm`） | **24** 个（§5 全列） |
| GT 照片跟踪 | `git ls-files examples/lantern-photos-gt/` | **4/4 已跟踪** |

与迁移收口基线的关系：`docs/catalog-semantics-final-delivery.md:17,24` 记录全量基线 **70 测试文件 / 711 用例全绿**（07 号日志，generatedAt 2026-11-08T08:47Z ≈ 本地 16:47）。现盘 72 与基线差 2；mtime 最晚的 `test/session-serve.test.mjs`（17:42）与 `test/photo-revise.test.mjs`（18:00）晚于该记录，与差额数吻合，但 **mtime 只能证明修改晚于基线、不能证明基线时不存在**，归因不作定论。全量套件本会话未重跑（按任务约束由主脚本统一执行），711/711 与当前 72 文件的对应关系**未核实**。

---

## 2. 新增模块存在性（对照方案工作包 W0–W7）

### 2.1 已在磁盘、但未跟踪（`git ls-files --error-unmatch` 逐个判定）

| 模块 | 行数（`wc -l`） | 关键证据 | 被谁依赖 |
|---|---|---|---|
| `src/core/session-store.js` | 1003 | W2 会话存储层 | `tools/session-serve.mjs:28`、`src/core/session-tasks.js:26` |
| `src/core/session-tasks.js` | 537 | W2 任务层（执行器注入、幂等入队、`stale`/`interrupted` 语义）；文件头明言"下阶段由 photo-loop 通过 createSessionServer 注入执行器" | `src/core/session-server.js` |
| `src/core/session-server.js` | 602 | W2 工厂化（`createSessionServer`） | `tools/session-serve.mjs:27` |
| `tools/session-serve.mjs` | 159 | CLI 入口（`??`） | 文档 `docs/photo-session-api.md` |
| `src/core/photo-revise.js` | 957 | W7 已落盘：`photo-revise@1.0.0`、`THICKNESS_THRESHOLD = 0.18`、`RULES = ['R1','R4']`、`STRICT_FOOTPRINT_PAIRS`（`:28-33`） | `test/photo-revise.test.mjs`；接口文档 `docs/photo-revise-api.md` |
| `src/core/photo-convert.js` | 3374 | 照片转换核心（photo-init/scaffold/convert-diagnose 实现） | **被已跟踪 M 文件 `cli/brickkit.mjs:33` import** |
| `src/viewer/photo-workbench.js` | 602 | 工作台（含旧权重打分，见 §7-6） | **被已跟踪 M 文件 `src/viewer/main.js:11` import** |
| `src/viewer/session.js` | 193 | 会话客户端 | **被已跟踪 M 文件 `src/viewer/main.js:12` import** |
| `src/core/assets-v1/fixtures.js` | 179 | `DEFAULT_FIXTURES_DIR = 'catalog/assets-v1/fixtures'`（`:31`） | **被已跟踪 M 文件 `src/core/assets-v1/index.js:18` import** |
| `src/core/assets-v1/units.js` | 189 | LDU↔格换算 | **被已跟踪 M 文件 `cli/brickkit.mjs:20` import** |
| `src/core/assets-v1/collision-fixtures.js` | 124 | 盒级夹具执行器（`lduBoxesToCoreGridBoxes` 桥接之一，交付文档 §5） | 迁移工具与迁移测试 |
| `bench/lib/blob-hash.mjs` | 69 | W1 起了头：`hashAlgorithm = "sha1-git-blob-lf-v1"`（CRLF→LF 后算 git blob） | **仓内暂无引用方**（`grep -rn "blob-hash"` 仅命中自身） |

### 2.2 缺失（方案主体尚未落盘，`ls` 逐一实报 No such file）

| 缺失文件 | 所属工作包 | 说明 |
|---|---|---|
| `tools/photo-loop.mjs` | W5 | 四阶段编排器不存在；`docs/photo-session-api.md` 头部亦自述"本阶段不实现 `tools/photo-loop.mjs`" |
| `test/photo-loop.test.mjs` | W5 | 验收测试不存在 |
| `bench/run-photo-benchmark.mjs` | W1 | runner 本体不存在；`bench/` 现仅 `lib/blob-hash.mjs` 一个孤儿库（`find bench -type f` 实测 1 个文件） |
| `bench/manifests/lantern-gt.v1.json` | W1 | 五元组 manifest 不存在 |
| `docs/photo-benchmark-implementation.md` | W1 | **被 `bench/lib/blob-hash.mjs` 头注释引用**（"见 docs/photo-benchmark-implementation.md §3"），文档不存在——引用悬空 |
| `.gitignore` 的 `bench/runs/` 条目 | W1 | 未加（`grep -n "bench\|work/" .gitignore` 仅命中 `work/`，`.gitignore:28`） |

### 2.3 W1 的代码前置已完成（在已跟踪大改文件内）

- `src/core/diff.js:127-133`：`getModelGeometries` 已支持 `opts.ldrawRoots`（显式限定 `['catalog/ldraw']`，独立缓存不覆盖默认口径）；
- `src/core/diff.js:2614`（`runDiff`）+ `:2622-2624` 注释：已支持 `opts.ldrawRoots` / `opts.baked`（不改任何数值）——方案 §3.6-1 的唯一 `diff.js` 前置已满足；
- 真值常量：`src/core/diff.js:1613` `JOINT_W = { iou: 0.45, aspect: 0.10, color: 0.05, structure: 0.22, rawIou: 0.18 }`；`evaluateStructuralGate` 在 `:2563`。

---

## 3. 真实 GT 照片（在库 / 不在库边界）

| 照片集 | 状态（本会话实测） |
|---|---|
| `examples/lantern-photos-gt/` 4 张 jpg | **实存且已跟踪**（`git ls-files` = 4/4；字节数 100992 / 117281 / 104843 / 96578；mtime 2026-10-28） |
| `examples/lantern.photos.gt.json` | 已跟踪且 **M**（`git status` 实测） |
| `examples/lantern.photos.symmetric.json`（10 张索引） | 已跟踪；源文件在外部盘 `D:/bingdown/新建文件夹 (2)/`（盘点文档行 42、68） |
| 机甲照片 | 清单已跟踪（`examples/mecha.reference.photos.json` M +142；`examples/mecha.photos.json`）；**实体不在仓库**：4 张 `media_*` 在 `D:/bingdown` 前 3 层未定位，timestamp 组依赖外部盘（盘点行 45-46、69、98、160） |
| cottage 照片 | **25 张全部未定位**（仓库无、外部盘无 `ext_*.jpg`，盘点行 47、161），只能做元数据校验、无法视觉 diff |
| `work/lantern-bench/photos/` 本地副本 | 不入库（`.gitignore:28` 新增 `work/`，`git diff .gitignore` 实测仅此一条新增） |

---

## 4. 生成器与基准资产

- `scripts/` **整目录未跟踪**（`git status` = `?? scripts/`），内含：
  - `scripts/gen-lantern-v10.mjs` —— 基准五元组的 generator（方案 §3.2），**未跟踪**；
  - `scripts/gen-60239.mjs` / `gen-60239-old.mjs` / `gen-60239-stage1.mjs` / `gen-60239-stage2.mjs` 与 `scripts/modules/{60239-chassis,60239-subassemblies,60239-superstructure}.mjs`（60239 人仔切片，非本切片但同目录）。
- 基准模型与观察清单：`examples/lantern.reconstructed.v10.brick.json`、`examples/lantern.observations.v10.json` **未跟踪**；`examples/lantern.reconstructed.v9.brick.json` 已跟踪（v9 是负样本）。
- 三个缺陷夹具 **未跟踪**：`examples/fixtures/{lantern.v10.seam-defects,cottage.pin-incomplete,mecha.motion-defect}.brick.json`（W1 负样本的输入）。

---

## 5. 测试文件现状（72 / 51 / 24）

本会话未运行任何测试（全量由主脚本统一执行），以下仅存在性清单。`comm -23 <(ls test/*.test.mjs) <(git ls-files 'test/*.test.mjs')` 实测 24 个未跟踪：

- **photo-loop 切片直接相关（6 个）**：`photo-convert.test.mjs`（1567 行）、`photo-revise.test.mjs`（682 行；`docs/photo-revise-api.md` 自述 36 例）、`session-serve.test.mjs`（892 行）、`anti-anchor-benchmark.test.mjs`、`physics-audit.test.mjs`、`viewer-photo-workbench.test.mjs`。
- **其他切片（18 个）**：`p16a/p16b/p16c/p17a/p17b/p17c/p17d/p18-60239`（8 个，60239 人仔）、`catalog-migration.test.mjs`、`catalog-migration-apply.test.mjs`、`catalog-semantics.test.mjs`（目录迁移，交付文档 §6.4 明示未跟踪）、`minifig-audit-semantics.test.mjs`、`assembly-booklet.test.mjs`、`booklet-camera.test.mjs`、`harness-boost.test.mjs`、`snap-bar-offset.test.mjs`、`viewer-stepbar-mobile.test.mjs`、`viewer-xray.test.mjs`。

注意：`test/photo-loop.test.mjs` 不存在（§2.2）；上表 6 个切片测试的 pass/fail 状态本会话未运行、**不在此宣称**。

---

## 6. 待纳入版本控制文件清单（仅列出；**本会话未执行 git add**，入库决策属 W0/用户）

**A. 缺了即崩（被已跟踪 M 文件 import，干净 clone 模块解析直接失败）**：
1. `src/viewer/photo-workbench.js` ← `src/viewer/main.js:11`
2. `src/viewer/session.js` ← `src/viewer/main.js:12`
3. `src/core/assets-v1/fixtures.js` ← `src/core/assets-v1/index.js:18`
4. `src/core/assets-v1/units.js` ← `cli/brickkit.mjs:20`
5. `src/core/photo-convert.js` ← `cli/brickkit.mjs:33`
（`src/core/assets-v1/collision-fixtures.js` 属同族迁移桥，随 A/B 一并裁决。）

**B. 会话与修订层新模块 + 接口文档**：`src/core/session-store.js`、`src/core/session-tasks.js`、`src/core/session-server.js`、`tools/session-serve.mjs`、`src/core/photo-revise.js`、`docs/photo-session-api.md`、`docs/photo-revise-api.md`。

**C. 基准资产**：`examples/lantern.reconstructed.v10.brick.json`、`examples/lantern.observations.v10.json`、`scripts/gen-lantern-v10.mjs`、`examples/fixtures/` 3 个缺陷件。

**D. 切片测试**：§5 的 6 个直接相关测试（其余 18 个未跟踪测试归属其他切片，一并交 W0 裁决）。

**E. 切片文档**：`docs/development-photo-loop-plan.md`、`docs/development-photo-benchmark-inventory.md`、`docs/development-session-inventory.md`、`docs/照片还原链路.md`、`docs/catalog-semantics-delivery.md`、`docs/catalog-semantics-final-delivery.md`、`docs/catalog-migration-implementation.md`、`docs/catalog-semantics-migration-plan.md`、`docs/catalog-semantics-implementation-plan.md`（后五份为迁移交付链，已在交付文档 §6.4/§9-6 登记未跟踪风险）。

**F. W1 尚未产出、列入待补**：`bench/run-photo-benchmark.mjs`、`bench/manifests/lantern-gt.v1.json`、`.gitignore` 追加 `bench/runs/`、`docs/photo-benchmark-implementation.md`（blob-hash.mjs 注释已引用）。

**G. 另一半：已跟踪但大改的文件**。`git status --porcelain` 实测 M：`src/core/builder.js`、`src/core/diff.js`、`src/core/core.js`、`src/viewer/main.js`、`cli/brickkit.mjs`、`src/core/assets-v1/index.js`、`src/ldraw/*`、`dist/viewer.html`、`examples/lantern.photos.gt.json`、`examples/mecha.reference.photos.json`、`.gitignore`、`AGENTS.md`、`README.md`、`CLAUDE.md`、`docs/数据格式.md` 等。本会话实跑 `git show HEAD` 三项 grep 全为 **0**：
- `git show HEAD:src/core/diff.js | grep -c evaluateStructuralGate` → 0
- `git show HEAD:src/core/builder.js | grep -c "interlockedCross\|diagonalQuad"` → 0
- `git show HEAD:cli/brickkit.mjs | grep -c "scaffold\|convert-diagnose\|seam-audit"` → 0

即 **HEAD 版缺全部新功能，只提交 §6-A/B/C/D 而不提交 G，切片在任何 clone 上仍不可运行**。G 的提交涉及 4886 条工作区改动里的目录迁移产物（definitions/index/overrides/夹具/计划重冻结），其入库口径属 W0 与用户治理，本文不代决。

**关联登记**：`catalog/assets-v1/fixtures/`、`catalog/assets-v1/fixtures-collision/`（迁移产物 + `fixtures.js` 默认扫描目录，均未跟踪）与 photo-loop 的 assets 夹具路径存在依赖；`catalog/ldraw-full`（602MB 全量镜像，未跟踪、gitignore 范畴）与 `src/ldraw/loader.mjs:27` 的 `LDRAW_ROOTS` 全量优先顺序相关——基准 runner 必须显式 `opts.ldrawRoots = ['catalog/ldraw']` 规避（`diff.js:127` 已支持）。

---

## 7. 旧阈值文档具体位置（当前行号逐行复核，含漂移标注）

**实现真值**（本会话 grep 定位）：`src/core/diff.js:1613`（`JOINT_W`）+ `:2563`（`evaluateStructuralGate`）；新双门槛口径已写入 `AGENTS.md:29`、`:100`、`:102`、`:204`。

**仍写旧权重（0.35/0.15/0.20/0.20/0.10）或单门槛（仅 `score ≥ 0.6`，无 `structuralGate`）的 6 处**（方案 §2.2 清单的现势复核；行号与方案记录不同处已标注）：

| # | 位置 | 本会话实读内容 | 与方案记录的差异 |
|---|---|---|---|
| 1 | `README.md:94` | "总分 = `0.35 归一IoU + 0.15 长宽比 + 0.20 颜色直方图 + 0.20 色块结构 + 0.10 未归一IoU`……`overall.score ≥ 0.6` 退出 0"；另 `README.md:113` 流程图只写 `overall.score ≥ 0.6` | 一致（未修） |
| 2 | `cli/brickkit.mjs:89` | help 文本同上旧权重 + "`overall.score ≥ 0.6` 退出 0，低于退出 1" | **行号自 :88 漂移至 :89** |
| 3 | `docs/数据格式.md:357` | "总分口径：joint / fixed = `0.35*iou + 0.15*aspect + 0.20*color + 0.20*structure + 0.10*rawIoU`……CLI 以 `overall.score ≥ 0.6` 为达标门槛" | 一致（未修） |
| 4 | `SKILL.md:54` | "**0.6 数值门槛**：`overall.score ≥ 0.6` 才算通过" + 旧权重公式 | 一致；该文件已跟踪且**当前未修改**（不在 M 列表），即 HEAD 同文 |
| 5 | `CLAUDE.md:59` | 同 SKILL.md:54 文本 | 一致（未修） |
| 6 | `src/viewer/photo-workbench.js:550-558` | 注释"与 diff.js 保持同构的 jointScore 权重" + `0.35/0.15/0.20/0.20/0.10` 代码 | 一致；注释已**失实**——与 `diff.js:1613` 实值（0.45/0.10/0.05/0.22/0.18）不同构 |

**待裁决、不计入 6 处**（方案 §2.2 明确留文档 owner 决定，本文不改）：`docs/照片还原链路.md:148`（"辅助（只作趋势信号，不是通过条件）"）、`:152`（"`overall.score ≥ 0.6` 只是参考门槛"）、`:185`（"是否低于 0.6（标注「仅作趋势参考」）"）、`:224`（"`diff overall.score ≥ 0.6` **不是**通过条件，只作为趋势信号报告"）——与 `AGENTS.md:29` 双门槛是两条流程的口径。该文件**未跟踪**。

---

## 8. 许可与照片独立性限制（本切片的硬边界，摘自盘点文档并实地复核）

1. **LDraw 几何许可**：`catalog/ldraw/README.md:7-8` —— **CC BY 2.0**（部分文件头 CC BY 4.0，以各文件头为准），再分发需署名 LDraw.org；`manifest.json` 登记来源/许可/SHA-256。`catalog/ldraw-full` 602MB 本机镜像未跟踪，**不得作为基准口径**（须走 `opts.ldrawRoots=['catalog/ldraw']`，见 §6 关联登记）。
2. **GT 照片授权**：照片为作者自拍（清单 capture 元数据口径），**无拍摄者授权文书**（盘点文档行 151）。4 张 jpg 已在版本库中，其再分发口径需仓库 owner 确认——本文只登记事实，不代下结论。
3. **盲测独立性不成立**：GT 4 张与 symmetric 10 张**同一批拍摄**，且参与了 v9→v10 的迭代与 diff 验收（盘点文档行 157："照片未参与调参不可认定"）；任何"盲测通过"表述均不得使用。
4. **外部盘依赖**：机甲照片在 `D:/bingdown`（换机器不可复现，盘点行 98）；mecha 4 张 `media_*`、cottage 25 张未定位（盘点行 160-161）——这两个基准**只存在于本机**，不满足"可分发性"。
5. **包许可**：`package.json` license Apache-2.0（盘点文档 §1）；与照片文件许可相互独立。
6. **资产锁边界**：本文未读取/修改 `catalog/assets-v1/_locks` 与任何锁条目；迁移产物（definitions 4609 份、index、overrides、fixtures、_locks）的入库属 W0 治理，不在本文裁决范围（交付文档 §9-6 已登记"工作区未提交"风险）。

---

## 9. 干净 clone 结论：**当前不可用，不得宣称可复跑**

- HEAD 缺全部新功能（§6-G 三项 grep = 0/0/0，本会话实跑）；
- 已跟踪文件 import 未跟踪模块共 5 处（§6-A），干净 clone 模块解析即失败；
- `dist/viewer.html` 已跟踪但工作树 ≠ HEAD（`git status` = ` M`；sha256 对比见方案 §2.4(a)，本会话未复算哈希，仅复验 M 状态）；
- CRLF（`core.autocrlf=true`）使裸 sha256 跨平台失配，manifest 须用 `bench/lib/blob-hash.mjs` 的 `sha1-git-blob-lf-v1` 口径（该库已存在但尚无 runner 引用）。

以上四条在 W0 完成（未跟踪文件入库 + 大改文件提交）并跑通一次全量套件之前持续成立。

---

## 10. 本会话执行过的命令（摘要）与未做事项

**实跑（全部只读）**：`git status --porcelain`（总数 4886 与未跟踪清单）、`git ls-files --error-unmatch`（37 个文件逐个判跟踪态）、`git ls-files examples/lantern-photos-gt/`、`git check-ignore`（GT 照片与 bench 均未被忽略）、`ls/find/wc`（bench、scripts、examples/fixtures、test 计数 72/51/24、模块行数）、`grep`/`sed -n`（6 处旧阈值 + 照片还原链路 4 处 + diff.js 真值行号 + 各 import 链）、`git show HEAD` 三项 grep、`git diff .gitignore`、`comm` 测试差集。

**未做（如实登记）**：未 `git add`/commit/push；未运行任何测试（含 npm test 与单文件）、未运行 diff/render/bench/photo-loop（后者不存在）、未 `node build.mjs`、未启动会话服务与浏览器；未修改本文档之外的任何文件；未复算 `dist/viewer.html` 与照片 sha256；711/711 基线与现盘 72 文件的对应关系未核实（§1）。
