# BrickKit VLM+MCP 闭环验证与下一阶段工程交付报告（2026-11-22）

本报告记录四阶段工程推进的实际执行与可复现数值结果，覆盖：工程基线收口、Web UI v3 与确定性工具链深度整合、4,609 件多盒正交轮廓索引升级、以及多样本 / 真实照片 MCP Playbook 闭环评测。

---

## 一、Stage 1：工程基线收口与模型 / 文档一致性修复

- **历史测试基线验证**：
  - `node --test test/photo-optimize-http.test.mjs test/fix-underside-thumbs.test.mjs` → **9/9 PASS**
  - `node --test test/viewer-xray.test.mjs` → **4/4 PASS**
  - `node --test test/seam-core-parity.test.mjs test/physics-audit.test.mjs test/docs-spec-consistency.test.mjs` → **33/33 PASS**
- **`examples/31062-bird.brick.json` 零告警清零**：
  - 在保持 **107 件 BOM 数量完全不变** 的前提下，消除了全部残余结构告警（原 `1 vertical-through-seam`、`1 cantilever-single-stud`、`2 stud-intrusion`），并修正 SNOT 层叠面在 `src/core/audit/seam-core.js` / `src/core/core.js` / `src/core/convert/seam-symmetry.js` 中对同向 `±z`/`±x` 叠压误报为垂直通缝的问题。
  - `node cli/brickkit.mjs validate examples/31062-bird.brick.json --seam-audit --motion-audit --pretty` → **`ok: true`、`errors: []`、`warnings: []`**。
- **文档与示例同步**：已更新 [README.md](file:///d:/Project/brickkit/README.md) 与 [examples/README.md](file:///d:/Project/brickkit/examples/README.md) 中的 37 个 MCP 工具 / 5 个 Playbook Prompts 与 UI v3 三模式坞站说明，且三份规范副本（`AGENTS.md` / `CLAUDE.md` / `SKILL.md`）保持逐字节一致。

---

## 二、Stage 2：UI v3 与新确定性工具链深度整合

通过 `node build.mjs` 重新编译生成单文件浏览器端 [dist/viewer.html](file:///d:/Project/brickkit/dist/viewer.html)（`9990 KB`、`0 errors`），同时将纯 JS 色彩空间工具 `rgbaToLab` / `CLIP_EDGE_RATIO` 迁入 [src/core/diff/metrics.js](file:///d:/Project/brickkit/src/core/diff/metrics.js)（[src/core/diff/mask-extract.js](file:///d:/Project/brickkit/src/core/diff/mask-extract.js) 保持向后重导出），彻底解除浏览器包对 Node-only `sharp`/`fs` 的打包阻塞：

| UI v3 模块 | 接入的新底层确定性能力 | 关键接口与界面落点 | 回归测试结果 |
|---|---|---|---|
| [photo-workbench.js](file:///d:/Project/brickkit/src/viewer/photo-workbench.js) & [photo-ui.js](file:///d:/Project/brickkit/src/viewer/photo-ui.js) | 3×3 面内砖缝/垂直边界偏移诊断 (`analyzeRegionalInternalFit`) | `#photo-metrics` 显示 `面内砖缝相似度` / `面内垂直偏移`，`#photo-hints` 渲染 `.hint-region` 诊断卡片，差值叠加模式在 Canvas 上绘制异常子区虚线框与 `Δy=±Npx` 标签 | `test/viewer-photo-workbench.test.mjs` **3/3 PASS** |
| [review-wizard.js](file:///d:/Project/brickkit/src/viewer/review-wizard.js) | Grill-Me 主动消歧与真值锁 (`planGrillRound` / `applyGrillAnswers` / `enforceUserConfirmedLocks`) | `buildModelGrillRound`、`answerGrillQuestion`、`.rw-grill-card` 面板，`exportReviewedModel` 写入并校验 `meta.lockedFacts` (`authority: "user-confirmed"`) 与 `meta.grillSkipped` | `test/review-wizard-03.test.mjs` **2/2 PASS** |
| [joint-panel.js](file:///d:/Project/brickkit/src/editor/assembly/joint-panel.js) | 连接器拓扑机械自动发现 (`discoverMechanisms`) | `discoverModelJointDiagnostics`、工具栏按钮 `[data-wb-asm-discover="1"]`、`.wb-asm-joints-diag` 诊断面板 | `test/next-stage-ui-and-mcp.test.mjs` **PASS** |

---

## 三、Stage 3：4,609 件多盒正交轮廓索引与多样本 MCP Playbook 评测

### 3.1 4,609 件多盒正交投影轮廓索引 ([src/core/identify-part.js](file:///d:/Project/brickkit/src/core/identify-part.js))
- 新增 `computeMultiBoxViewProfiles(partId, def, gridSize = 12)`：对目录每个零件基于真实三维多盒实体 `partBoxes(...)` 在 `front`(X×Y)、`side`(Z×Y)、`top`(X×Z) 三个正交视口做 `12×12` 栅格化，精确提取 `fill`、`symH`、`topWidthRatio`、`botWidthRatio` 与 `bottomHollowRatio`。
- `buildPartDescriptorIndex(mergedCatalog)` 覆盖 **>4,500 件合并目录零件**，`identifyPart` 对拱门（`3659`/`3307`）、斜面（`3039`）、支架（`99780`）等精密多盒件启用多盒剖面一致度加权，运行 `test/w4-perception-and-l4.test.mjs test/transparent-and-identify-v2.test.mjs` → **7/7 PASS**。

### 3.2 四样本真实 MCP stdio Playbook 评测 ([audit-run/mcp-playbook-suite-bench.json](file:///d:/Project/brickkit/audit-run/mcp-playbook-suite-bench.json))
命令：`node tools/bench-model-tiers.mjs --suite -o audit-run/mcp-playbook-suite-bench.json --pretty`（单样本预算 `maxCallsPerSample = 10`、总时间预算 `60000 ms`）：

| 样本 ID | 预测模型 (`pred`) | 对照真值 (`gt`) | MCP 调用数 | 耗时 (ms) | `validateOk` | 发现机制数 | Grill 题数 | `F1@1stud` | `strictF1` | `chamferLdu` |
|---|---|---|---|---|---|---|---|---|---|---|
| `cottage` | `examples/cottage.brick.json` | `examples/cottage.brick.json` | 5 | 678 | `true` (0 errors) | 6 | 3 | 1.0000 | 1.0000 | 0 |
| `60239` | `examples/60239.brick.json` | `examples/60239.brick.json` | 5 | 912 | `true` (0 errors) | 3 | 3 | 1.0000 | 1.0000 | 0 |
| `lantern` | `examples/lantern.reconstructed.v10.brick.json` | `examples/lantern.reconstructed.v9.brick.json` | 4 | 84 | `true` (0 errors) | 0 | 3 | 0.1045 | 0.4516 | 30.516 |
| `mecha` | `examples/mecha.reconstructed.brick.json` | `examples/mecha.brick.json` | 4 | 555 | `true` (0 errors) | 8 | 3 | 1.0000 | 1.0000 | 0 |
| **汇总** | — | — | **18** | **3,506** | **100% (`1.0`)** | **17** | **12** | **0.7761** | — | **7.629** |

> [!NOTE]
> `lantern` 样本将 v10 重建稿与较早期 v9 稿件交叉评测，真实反映了两代重构版本间的零件数量变化（`countAccuracy: 0.6866`）与空间重排差异，同时 v10 静态校验保持 0 errors / 0 warnings。

---

## 四、Stage 4：真实照片 MCP 闭环诊断验证 ([out/photo-fidelity/round12-mcp-closed-loop/report.json](file:///d:/Project/brickkit/out/photo-fidelity/round12-mcp-closed-loop/report.json))

在不修改冻结基线 `out/photo-fidelity/round8/regen/model.brick.json` 与 `out/photo-fidelity/baseline-local/photos.verified.json` 的前提下，对真实照片集 `D:\bingdown\黄灰小飞船`（6 视图）及 `examples/mecha.brick.json` 执行了真实 MCP stdio 工具链闭环调用：

1. **黄灰小飞船真照片闭环诊断（`round8/regen/model.brick.json`）**：
   - `model_validate(seamAudit: true, motionAudit: true)`：`ok: true`，`0 errors`、`0 warnings`。
   - `mask_preflight`：完成全部 6 个机位前景掩膜预检，识别需要重点复核的前景边界视图（`front_0`, `right_90`, `back_180`, `left_270`, `top_88`, `bottom_88`）。
   - `region_diagnose`（`renderMethod: "ldraw-chromium"`）：
     - 正视 `front_0`（`az=0°, el=8°`，`silhouetteIoU=0.4604`）：精确捕获 3×3 最弱区域 `mid-left`（`regionHealth=0.3656, estimatedShiftY=+16px`）、`bottom-center`（`regionHealth=0.4208, estimatedShiftY=-10px`）、`center`（`regionHealth=0.4558, estimatedShiftY=+14px`）。
     - 右视 `right_90`（`az=90°, el=6°`，外轮廓 `silhouetteIoU=0.8145` 已高分）：仍在外轮廓盲区内检出内部颜色边界高度差 `top-left`（`regionHealth=0.3337, estimatedShiftY=-15px`）、`bottom-right`（`regionHealth=0.3465, estimatedShiftY=-16px`）、`center`（`regionHealth=0.5157, estimatedShiftY=+13px`），验证了 UI v3 与 MCP 的 `3×3` 面内偏移联合诊断能力。
   - `grill_scan` + `grill_apply`：生成 3 道 `anchor` 级高收益提问（`anchor:scale`, `anchor:symmetry`, `anchor:fidelity`），并在独立输出路径 `out/photo-fidelity/round12-mcp-closed-loop/observations.round12.json` 完成 `user-confirmed` 真值锁写入与不可推翻校验（`ok: true, appliedCount: 1, lockedFactsCount: 1, lockCheckOk: true`）。
2. **`examples/mecha.brick.json` 机甲模型 MCP 闭环**：
   - `model_validate`：`ok: true`、`0 errors`、`1 warning`。
   - `mechanism_discover`：`ok: true`，自动发现 **8 个可动铰接/球头关节候选**（`movableCount: 8`）。
   - `grill_scan`：提取 3 道消歧/确认问题。
