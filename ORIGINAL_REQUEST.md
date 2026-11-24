# Original User Request

## Initial Request — 2026-11-13T09:59:47Z

全面优化与打通 brickkit 仓库的 P0 至 P3 全部规划项，消除原型与主链路断接、打分口径分裂、受限沙箱启动阻塞、掩膜编辑器接线脱节、物理碰撞与连接器豁免过宽，以及巨型单文件高耦合问题，达到生产级硬化与模块化重构标准。

Working directory: d:\Project\brickkit
Integrity mode: development

## Requirements

### R1. P0 主链路打通：Visual Hull 脚手架、CPU 预筛对齐与掩膜编辑器接线
- 在 `generateScaffoldCode` 中增加 Visual Hull 策略分支（多视图正交一致模型优先输出体素反雕脚手架，保留对称分层模板作为降级）；`fitHullToParts` 消费 `grid.getColor(...)` 投票结果映射到最近邻 LDraw 主色并抑制单噪点换色；扩充四向 1×2、2×2 及弧面斜坡匹配，在铺砖后内置跨缝压接校验与连通性修补，杜绝 `seam-disconnected` 与浮空件。
- 在 `cpu-raster.js` 中补齐 `silhouetteIoURaw` 与轻量化 `structureSim`（16×16 网格、`peripheralIoU` 与 4 轴对称性），使其排序与 `diff.js` 的 `JOINT_W` 口径单调一致；将 `calibratePhoto` 的 120+ 机位与 roll 搜索前移到 CPU 预筛完成，Playwright 仅复核 Top-K；支持纯 CPU / `--no-browser` / 受限沙箱降级评估通道（标明 `cpu-approx` provenance），解决 Windows `spawn EPERM` 阻塞问题。
- 在 `selectPhoto` 与会话重载中打通 `/masks/` PNG 解码回水（rehydrate `maskData` 与 `maskReviewed`）并联动重绘 `#photo-mask-canvas` 与审核徽章；为 `initMaskEditor` 增加撤销栈、多边形套索/魔棒与离屏缩略缓存；引入更稳健的多背景聚类或分割方案，允许按需引入轻量外部 npm 依赖。

### R2. P1 自动改模扩展与 photo-loop 交付收口
- 基于 `candidates.js` 与 `builder.js` 原语支持悬臂/立柱微调（`1×N <-> 1×(N±1)` 联动校验接头错缝）、根据 `diff` 输出的零件归因自动补齐对称缺件与颜色纠偏；支持按子模块隔离修订（允许纯 `+y` 壳体/底座局部修订，不因局部 SNOT 或机关而整机拒改）。
- 在 `tools/photo-loop-executors.mjs` 中接入默认 `calibrate` 执行器；将 `check-observations`（防毒化证据校验 `obs-poisoned-evidence`）纳入门禁流程；在 CLI 暴露 `photo-tiers` 分级（`ortho-minimal` / `set-bom`）并打通 `filterCatalogByBom`；补充非对称/带机关真机照片集测试基准。

### R3. P2 物理引擎真值化与 C2 资产运行时打通
- 在零件目录加载阶段建立 `assets-v1/overrides` 运行时合并层，使 `core.js`、`builder.js`、`candidates.js` 在建模、`validate` 与 `snapPart` 时真正读取实测多盒代理与连接器真值。
- 收紧 `partsCollide` 中嵌套连接器的整件豁免为“局部连接器包络豁免”；校核销/轴深度与夹爪开口方向阻挡；优先补齐高频异形件多盒解析与正反例夹具，提供严格门禁模式。

### R4. P3 架构解耦、资产按需分发与分支基线锁定
- 将突破数千行的核心文件（`core.js`, `main.js`, `photo-convert.js`, `diff.js`, `builder.js`, `tools/photo-loop.mjs`）按单一职责拆分为独立子模块。
- 支持 `brickkit export` 导出时按模型 BOM 精确打包依赖的真实零件网格，保证离线单文件 HTML 在 `file://` 下不退回方块。
- 分拆提交当前累积改动，跑通全量测试并锁定质量基线。

## Acceptance Criteria

### P0 功能与回归验收
- [ ] `node --test test/cpu-raster-visual-hull.test.mjs test/mask-review-loop.test.mjs` 全部通过，且 Visual Hull 生成的脚手架通过 `validate --seam-audit`（0 errors，0 seam/motion 审计告警）。
- [ ] `cpu-raster.js` 在无浏览器权限（`--no-browser` 或沙箱模拟环境）下可独立执行并完成 120+ 机位与 roll 预筛，其预筛排序与 `diff.js`（`JOINT_W` 口径）保持单调一致。
- [ ] 掩膜工作台切换照片与重新加载会话时，掩膜状态（`maskData` / `maskReviewed`）能从 `/masks/` 正常回填恢复并正确渲染。

### P1 自动改模与 photo-loop 验收
- [ ] `photo-revise.js` 支持对纯堆叠子模块进行局部修订，支持悬臂微调与对称补件，不再因整机含 SNOT/机关而一票拒改。
- [ ] `photo-loop` 自动化流程中包含默认 `calibrate` 执行器与 `check-observations` 防锚定毒化门禁校验。
- [ ] `cli/brickkit.mjs check-photos` 支持 `--preset` 参数且能通过 BOM 过滤目录搜索空间。

### P2 物理引擎与 C2 资产验收
- [ ] `core.js`、`builder.js` 和 `candidates.js` 在运行时正确加载并消费 `catalog/assets-v1/overrides/` 中的多盒与连接器数据。
- [ ] 嵌套连接器的碰撞检测不再整件豁免，非连通部位发生穿模时 `validate` 报出碰撞错误。

### P3 架构与全量测试基线
- [ ] `core.js`、`photo-convert.js`、`main.js` 等巨型文件被合理拆分为具备清晰单一职责的子模块，现有公共 API 与 CLI 行为保持向后兼容。
- [ ] 导出产物支持按 BOM 打包真实网格，`file://` 本地离线查看包含真实几何。
- [ ] 全量已有单测（`npm test`）及新增的回归测试全部通过，且在受限沙箱下纯 CPU 降级路径测试全部通过。
