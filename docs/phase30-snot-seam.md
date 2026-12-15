# Phase 30 · SNOT 核心跨层错缝

## 调用与边界

```sh
node tools/repair-snot-seam.mjs model.brick.json
node tools/repair-snot-seam.mjs model.brick.json --lock pillar --max-nodes 150000 --max-evaluations 32 --out new.brick.json
node --test test/general-seam.test.mjs test/seam-core-parity.test.mjs test/phase30-snot-seam.test.mjs
```

CLI 使用精选与 LDraw 合并目录，标准输出为 JSON。默认只读，`--lock` 可重复。只有找到改善方案且传入 `--out` 才以 `wx` 创建新文件，已有文件报错。退出成功表示搜索完成，仍须检查 `changes`、`truncated` 和 `validation`。API `proposeSnotSeamRepairs(model, catalog, {lockedIds, maxNodes, maxEvaluations})` 位于 `src/core/repair/snot-seam.js`，返回 `{report,best}`。`best` 为 `null` 或包含 `model`、`changes`、`validation` 的单步候选。CLI 在报告中附原始字节的 SHA-256。

从 `touchingSeamPairs` 与 `verticalThroughSeams` 的同平面实接触带取两个同色、同步、同模块的直立整格件，至少一个为侧凸点件。排除有额外字段、锁、其它声明引用、非零侧装层级或根位置不一致的零件。限定两件共 80 格片以内，最多重铺五件。枚举经核对的矩形砖板与 SNOT 朝向，要求一件实际横跨目标带，再按剩余可选数从少到多做三维精确覆盖。保留每个侧凸点的位置与方向，不允许填洞。以 builder 检查候选，实算两向外部扣合多重集。非地面替换件至少有两个本步或更早的下方扣点，单格件至少一个。比对完整 seam/motion 校验、合页兼容、连通块数与每个竖缝区间，禁止新增其它问题或把缝移到别处。按剩余总高度、重铺件数择优。预算按放置尝试与覆盖节点、完整候选分别计数。

精确覆盖指目录 `partBoxes` 占用。`99206` 的后排凸点低一片，合并目录会按实际高度算扣合。此处上方的 2×2 板靠另一排两颗凸点承托，低排不计支撑。包围盒相同不保证内部塑料形状完全相同，未做实物承重试验。搜索不处理多对联合换件、异色隐藏换件、侧装重定向或外扩，无法证明全局无解。

## 可选的三至五件联合重铺

```sh
node tools/repair-snot-seam.mjs out/orca-round3/seam/combined/model.brick.json --max-group 5 --max-nodes 14000000 --max-evaluations 2000 > out/orca-round3/seam/multi/report.json
node --test test/general-seam.test.mjs test/seam-core-parity.test.mjs test/phase30-snot-seam.test.mjs test/phase30-snot-seam-multi.test.mjs
```

`maxGroup` 或 `--max-group` 默认 2，保留原双件算法。设为 3 至 5 时，仅搜索三件至指定上限的组合。以原接缝的实际接触对为起点，经侧面或上下层面接触扩展，同色、同步、同模块、整格直立、总计不超过 80 格片。每组至多换成原组件数加三件。扩展、放置、精确覆盖共用节点预算。相同零件组合按不同起始接触对分别计数，因为跨接必须和该对的实际水平区间及高度同时相交。对其它有贴缝的平面，保守要求保留原高度带内的横跨。这个限制可能排除可行的跨层移位，离散搜索结果不能证明其它构造无解。

107 件只读基线 SHA-256 为 `81336a01d559d4292905ad943ec8652027caf8a491f7e51c1700da8cb06fc826`。`out/orca-round3/seam/multi/` 中 `trial.json` 和 `four.json` 是开发时的中间诊断，均不可用作候选。早期版本允许旁边墙段的旧跨接代替本地跨接，拆分侧墙后计数下降，实际目标接触处仍无跨接。最终 `report.json` 已要求原接触处跨接，对应回归在 `test/phase30-snot-seam-multi.test.mjs`。

最终 8,863,483 个节点，276 个完整候选，未截断。`x=-1` 和 `x=1` 各检查 103 个三件组、450 个四件组、1261 个五件组。每侧 6170 个起始跨接中，3875 个无法完成覆盖，2295 个不能保留旧跨接。`z=1` 检查 52、219、588 个三、四、五件组，完整候选中 220 个外扣变化，56 个支撑不足。没有额外改善，未写新模型。默认模式重放 96 件及 104 件的原报告逐字一致，四套测试 29 项通过。

保留 `combined/model.brick.json` 的 107 件结果。四向及顶底渲染见 `multi/view-*.png` 和 `multi/views.png`。原组合验证见 `combined/summary.json`，四组双支点各有两条到地路径，40 个独立及 10 个同步姿态通过，未证明连续全行程。总分 0.86818224，最低顶面 0.83567474，结构门禁通过。零错误、单连通，仍有 x=±2 高 10、z=±2 高 15、x=±1 与 z=1 高 7 共七条通缝。

## 第三轮复现

```sh
node tools/repair-snot-seam.mjs out/orca-round2/repair/final.brick.json --out out/orca-round3/seam/candidate.brick.json > out/orca-round3/seam/report.json
node tools/repair-snot-seam.mjs out/orca-round3/seam/candidate.brick.json > out/orca-round3/seam/second.json
node cli/brickkit.mjs validate out/orca-round3/seam/candidate.brick.json --photos out/orca-round2/repair/input-copy/six.photos.json --seam-audit --motion-audit
node cli/brickkit.mjs diff out/orca-round3/seam/candidate.brick.json --photos out/orca-round2/repair/input-copy/six.photos.json --dir out/orca-round2/repair/input-copy/photos --out-dir out/orca-round3/seam/candidate-diff
```

以上写模命令仅适用于新的输出路径。原输入 SHA-256 为 `df1f129b0dbf4ee360e7be25b26bc63338f4b0823a89f3dd060e0053ea89a8fd`。执行前后相同。基线已运行 diff、validate 双审计和 convert-diagnose，未提供 observations，未运行证据清单核验。报告均在 `out/orca-round3/seam/`。25 项测试通过，另验证只读重放逐字一致和已有文件拒写。

| 平面 | 原 y 区间（片高） | 候选 y 区间（片高） | 跨接放置 / 完整候选 | 限制 |
|---|---|---|---|---|
| x=-2 | 7..17 (10) | 7..17 (10) | 0 / 0 | 6 对含非直立等不适用几何 |
| x=2 | 7..17 (10) | 7..17 (10) | 0 / 0 | 同上 |
| z=-2 | 7..22 (15) | 7..22 (15) | 0 / 0 | 3 对含不适用几何 |
| z=2 | 7..22 (15) | 7..22 (15) | 0 / 0 | 同上 |
| x=-1 | 10..17 (7) | 10..17 (7) | 28 / 0 | 保留侧接后余格无法铺满 |
| x=1 | 10..17 (7) | 10..17 (7) | 28 / 0 | 同上 |
| z=-1 | 10..17 (7) | 已消除 | 25 / 14 | 13 个缺下方支撑，1 个采用 |
| z=1 | 10..17 (7) | 10..17 (7) | 25 / 14 | 13 个缺支撑，另 1 个与已选方案共用原中心砖 |

搜索 27,848 节点，完整候选 28 个，未截断。拒绝计数分属零件对、单件放置、覆盖分支和完整候选，不能直接相加。第 4 步把 r28、r32 分别换为 99206、11211，增加两块 3023 和一块 3022，颜色与外接位置不变。肩翼未改。第二次搜索剩余三条内缝分别有 30、30、21 个跨接放置，都无法在保留接口时铺满，无进一步候选。

96 → 99 件，通缝 8 → 7，合页兼容零问题，无 overlap，连通块仍为 5。`validate-new.json` 仍报 r89 至 r96 的一条 floating 和一条 scattered-parts，整模 `ok:false`。不可作为拼装验收通过版。

`view0..5.png` 为 0°、180°、270°、90°、顶、底渲染图。`review.png` 为实拍与渲染并列及基线对账，顶底拍摄方位与直接渲染有平面旋转差。外甲遮住改动，未见新增轮廓或配色差异。实拍与渲染仍有翼角、腿部和细节差异。首次并发 diff 导航超时，单独重跑成功。基线和候选六面分数逐一相同，按正、背、左、右、顶、底为 0.87564、0.87797、0.87560、0.88973、0.84822、0.85319。总分 0.8700590802260896，结构门禁通过，失败视角为空。详见 `baseline/report.json` 与 `candidate-diff/report.json`。
