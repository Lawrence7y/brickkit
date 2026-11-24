# examples/ 模型清单与状态

本目录同时放了成品、过程稿、负样本夹具和历史版本。**文件名不代表状态**，用前先查这张表。
校验口径：`node cli/brickkit.mjs validate <file> --seam-audit --motion-audit`（`ok: true` 才算通过）。

| 文件 | 件数 | validate | 定位 |
|---|---:|---|---|
| `60239.brick.json` | 91 | ✅ ok（0 error / 0 warning） | **成品**：60239 警用巡逻车 v3，查看器默认示例之一 |
| `lantern.reconstructed.v10.brick.json` | 88 | ✅ ok | **成品**：粉紫灯笼 v10（当前最高版本） |
| `lantern.reconstructed.brick.json` | 88 | ✅ ok | ⚠️ 与 `...v10` **字节完全相同**的副本；保留只因多个测试/工具引用了这个名字 |
| `mecha.brick.json` | 87 | ✅ ok | **候选（未验收）**：`meta.candidateStatus: uncertain`，`p03b` 是未经照片证明的跨缝候选 |
| `mecha.reconstructed.brick.json` | 87 | ✅ ok（0 error / 0 warning） | 历史重建版；本轮把 `p10`/`p12` 两颗 `60470` 夹爪按现行版重钉（原为竖装 `up:'±z'`，撞进 y=8 的板共 6 处） |
| `cottage.brick.json` | 77 | ✅ ok（1 note） | **成品**：林间小屋；`collision-incomplete` 是残余空腔 0.05 格的保守提示，非穿模 |
| `trex.reconstructed.brick.json` | 41 | ✅ ok | **成品**：霸王龙 |
| `31062-bird.brick.json` | 107 | ✅ ok（0 error / 0 warning） | **成品**：31062 机器小鸟；已修复 SNOT 叠层通缝误判、左翼手性对齐与双足凸点侵入，完整审计全绿 |
| `lantern.reconstructed.v9.brick.json` | 67 | ✅ ok | 历史版本 v9 |
| `lantern.reconstructed.symmetric.brick.json` | 69 | ✅ ok | 历史版本（对称版） |
| `60239.sub-front-bumper.brick.json` | 13 | ✅ ok（1 warning） | 子组件：前保险杠（脱离主体单独看有单凸点悬臂，属正常） |
| `demo-ext-part.brick.json` | 3 | ✅ ok | 零件示意：3 件平铺，无步骤/模块，不追求连通 |
| `60239.stage1.brick.json` | 15 | ❌ overlap×6、floating×1 | **过程稿**：某次构建的中间快照，不可用 |
| `60239.stage2.brick.json` | 48 | ❌ overlap×17、floating×1 | **过程稿**：同上 |
| `60239.fixed.brick.json` | 91 | ❌ overlap×19、floating×1 | **负样本夹具**：被测试用来断言"缺陷必须被检出"，**不得**进示例菜单/深链 |

## 未收口的模型缺陷

1. **`31062-bird.brick.json` 已于 2026-11-22 清零告警**：
   - 修复左翼 `41769` 朝向手性镜像（消除 `cantilever-single-stud`）；
   - 将双足 `4032a` 移至 `z=2` 并互换 `p048`/`p049` 与 `p042` 叠放次序（消除 2 处 `stud-intrusion` 且重心保持在支撑凸包内）；
   - `seam-core.js` 将 SNOT 轴向一致的凸点↔底孔叠层扣合面排除出侧向 `vertical-through-seam` 误报。
2. **`60239.stage1/stage2` 是坏的过程稿**：未清理也未标注在文件名里，只在本表登记。
   它们被 `scripts/gen-60239-*.mjs`、`tools/60239-*-evaluate.mjs` 等生成/评估脚本按路径引用，
   所以没有直接移走；**新代码不要把它们当可用模型**。

## 与测试的关系

- `60239.fixed.brick.json` 被 `test/60239-*.test.mjs` 用来验证缺陷检出能力，删改会让负样本门禁失效。
- `lantern.reconstructed.v10.brick.json` 被 `anti-anchor-benchmark` / `assembly-booklet` / `builder` /
  `diff` / `photo-benchmark` / `physics-audit` / `viewer-xray` 等 8 个测试文件引用；
  `lantern.reconstructed.brick.json` 被 `cpu-raster-visual-hull` 测试与 `tools/conn-audit.mjs`、
  `tools/perf-cp02.mjs` 引用。两个名字都动不得，改动前先跑全量。
